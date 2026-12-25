import test from 'node:test';
import assert from 'node:assert/strict';
import {createProviders} from '../lib/providers.mjs';
const mock=(results,calls)=>async(url,opts)=>{calls.push({url,...opts});const r=results.shift();assert.ok(r,'Unexpected request');return new Response(r.body===undefined?null:JSON.stringify(r.body),{status:r.status||200,headers:r.headers||{}})};
const cfg={allowLive:true,mediaOrigins:['https://relay.example.test'],sleep:async()=>{}};
const image={mime:'image/jpeg',name:'test.jpg',kind:'image',publicUrl:'https://relay.example.test/photo.jpg',bytes:Buffer.from([255,216,255,217])},video={mime:'video/mp4',kind:'video',name:'test.mp4',bytes:Buffer.from('video bytes')};
test('LinkedIn member image uploads and posts without unauthorized versioned image GET',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock([{body:{value:{uploadUrl:'https://www.linkedin.com/dms-upload',image:'urn:li:image:1'}}},{},{status:201,headers:{'x-restli-id':'urn:li:share:1'}}],calls)});
 const r=await p.linkedin({token:'token',author:'urn:li:person:1',version:'202610',imageRead:false},{kind:'image',asset:image,commentary:'Photo'});
 assert.equal(r.status,'accepted');assert.equal(calls.length,3);assert.deepEqual(calls[1].body,image.bytes);assert.equal(JSON.parse(calls[2].body).content.media.id,'urn:li:image:1');
});
test('Instagram JPEG container publishes only after ready',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock([{body:{id:'container'}},{body:{status_code:'IN_PROGRESS'}},{body:{status_code:'FINISHED'}},{body:{id:'media-id'}}],calls)});
 const r=await p.instagram({id:'1',token:'token',graphVersion:'v24.0'},{kind:'image',asset:image,caption:'Caption'});assert.equal(r.externalId,'media-id');assert.equal(new URLSearchParams(calls[0].body).get('image_url'),image.publicUrl);assert.equal(new URLSearchParams(calls[3].body).get('creation_id'),'container');
});
test('Facebook binary photo and video upload preserve asset and caption',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock([{body:{post_id:'post-id'}},{body:{id:'video-id'}}],calls)}),account={id:'page',graphVersion:'v24.0',token:'token'};
 assert.equal((await p.facebook(account,{kind:'image',asset:image,message:'Photo caption'})).externalId,'post-id');
 assert.equal((await p.facebook(account,{kind:'video',asset:video,message:'Video caption'})).status,'processing');
 assert.equal(calls[0].body.get('caption'),'Photo caption');assert.deepEqual(Buffer.from(await calls[0].body.get('source').arrayBuffer()),image.bytes);
 assert.equal(calls[1].body.get('description'),'Video caption');assert.deepEqual(Buffer.from(await calls[1].body.get('source').arrayBuffer()),video.bytes);
});
test('TikTok Direct Post photo preserves disclosure, no auto music, status receipt',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock([{body:{data:{creator_username:'test',privacy_level_options:['SELF_ONLY']},error:{code:'ok'}}},{body:{data:{publish_id:'pid'},error:{code:'ok'}}},{body:{data:{status:'PUBLISH_COMPLETE'},error:{code:'ok'}}}],calls)});
 const a={token:'token'},r=await p.tiktok(a,{kind:'image',asset:image,caption:'Photo caption',confirmedCreator:'test',privacy:'SELF_ONLY',consent:true,disclosure:{own:true,ai:true}});
 const body=JSON.parse(calls[1].body);assert.equal(body.media_type,'PHOTO');assert.equal(body.post_info.description,'Photo caption');assert.equal(body.post_info.auto_add_music,false);assert.equal(body.post_info.brand_organic_toggle,true);assert.equal(body.is_aigc,true);assert.deepEqual(body.source_info.photo_images,[image.publicUrl]);assert.equal(r.status,'processing');assert.equal((await p.tiktokStatus(a,r.externalId)).status,'PUBLISH_COMPLETE');
});
test('TikTok direct local MP4 upload transfers exact binary bytes to provider upload session with no bearer forwarded',async()=>{
 // TikTok may return a literal JSON null in a successful video PUT response.
 const calls=[],p=createProviders({...cfg,mediaOrigins:[],fetcher:mock([{body:{data:{creator_username:'test',privacy_level_options:['SELF_ONLY'],max_video_post_duration_sec:600},error:{code:'ok'}}},{body:{data:{publish_id:'pid',upload_url:'https://open-upload.tiktokapis.com/video/upload?test=session'},error:{code:'ok'}}},{status:201,body:null}],calls)});
 const r=await p.tiktok({token:'token'},{kind:'video',asset:{...video,duration:4},caption:'Video caption',confirmedCreator:'test',privacy:'SELF_ONLY',consent:true,disclosure:{own:false,ai:false}});
 const body=JSON.parse(calls[1].body);assert.equal(body.source_info.source,'FILE_UPLOAD');assert.equal(body.source_info.video_size,video.bytes.length);assert.deepEqual(calls[2].body,video.bytes);assert.equal(calls[2].method,'PUT');assert.equal(calls[2].headers['Content-Range'],'bytes 0-'+(video.bytes.length-1)+'/'+video.bytes.length);assert.equal(calls[2].headers.Authorization,undefined);assert.equal(r.externalId,'pid');assert.equal(r.status,'processing');
});
test('TikTok diagnostics expose only recognized error codes, never raw provider text',async()=>{
 for(const code of ['unaudited_client_can_only_post_to_private_accounts','private-secret-code']){
  const p=createProviders({...cfg,fetcher:mock([{status:403,body:{error:{code,message:'private-secret-message'}}}],[])});
  await assert.rejects(p.creatorInfo({token:'token'}),e=>{assert.match(e.message,/HTTP 403/);assert.doesNotMatch(e.message,/private-secret/);assert.equal(e.message.includes('unaudited_client_can_only_post_to_private_accounts'),code.startsWith('unaudited'));return true;});
 }
});
test('YouTube status reports actual processing state and privacy',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock([{body:{items:[{status:{uploadStatus:'processed',privacyStatus:'private'},processingDetails:{processingStatus:'succeeded'}}]}}],calls)});
 const r=await p.youtubeStatus({token:'token'},'video1');assert.equal(r.status,'processed');assert.match(r.detail,/private/);
});
test('YouTube resumable upload maps every advanced video setting; thumbnail targets receipt',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock([{headers:{location:'https://www.googleapis.com/upload/session'}},{body:{id:'video1'}},{body:{items:[{default:{url:'https://example.test/thumb'}}]}}],calls)});
 const a={token:'token'};
 const r=await p.youtube(a,{kind:'video',asset:video,title:'Title',description:'Description',privacy:'private',madeForKids:false,synthetic:true,category:'27',tags:['learning','business growth'],language:'en-CA',license:'creativeCommon',paidPromotion:true,embeddable:false,notifySubscribers:false});
 const u=new URL(calls[0].url),body=JSON.parse(calls[0].body);
 assert.equal(u.searchParams.get('notifySubscribers'),'false');assert.ok(u.searchParams.get('part').includes('paidProductPlacementDetails'));
 assert.deepEqual(body.snippet,{title:'Title',description:'Description',categoryId:'27',tags:['learning','business growth'],defaultLanguage:'en-CA'});
 assert.deepEqual(body.status,{privacyStatus:'private',selfDeclaredMadeForKids:false,containsSyntheticMedia:true,license:'creativeCommon',embeddable:false});
 assert.equal(body.paidProductPlacementDetails.hasPaidProductPlacement,true);
 assert.deepEqual(r,{status:'processing',externalId:'video1'});assert.equal(calls[1].method,'PUT');assert.deepEqual(calls[1].body,video.bytes);
 await p.youtubeThumbnail(a,r.externalId,image);assert.equal(new URL(calls[2].url).searchParams.get('videoId'),'video1');assert.equal(calls[2].method,'POST');assert.equal(calls[2].headers['Content-Type'],'image/jpeg');assert.deepEqual(calls[2].body,image.bytes);
 await assert.rejects(p.youtubeThumbnail(a,r.externalId,video),/Thumbnail/);assert.equal(calls.length,3);
});
test('unexpected provider upload hosts blocked before forwarding media or token',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock([{body:{value:{uploadUrl:'https://untrusted.example.test/upload',image:'urn:li:image:1'}}}],calls)});
 await assert.rejects(p.linkedin({token:'token',author:'urn:li:person:1',version:'202610',imageRead:false},{kind:'image',asset:image,commentary:'Photo'}),/unexpected upload host/);assert.equal(calls.length,1);
});

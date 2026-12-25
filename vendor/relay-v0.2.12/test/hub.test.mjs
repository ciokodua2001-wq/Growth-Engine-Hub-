import test from 'node:test';
import assert from 'node:assert/strict';
import {Hub} from '../lib/hub.mjs';
import {validate,route} from '../public/model.mjs';
import {createProviders} from '../lib/providers.mjs';
const image={id:'i',kind:'image',mime:'image/jpeg',name:'sample.jpg'};
const video={id:'v',kind:'video',mime:'video/mp4',name:'sample.mp4'};
const draft={caption:'Shared post',asset:video,variants:{linkedin:{caption:'Professional caption'},youtube:{title:'Launch video',privacy:'private'},tiktok:{privacy:'SELF_ONLY',disclosure:{confirmed:true}}}};
test('text destinations accept text; media destinations reject it',()=>{
  for(const id of ['linkedin','facebook'])assert.deepEqual(validate({caption:'Hello'},id),[]);
  for(const id of ['instagram','tiktok','youtube'])assert.ok(validate({caption:'Hello'},id).some(x=>x.includes('Media is required')));
});
test('image validation and channel overrides',()=>{
  assert.deepEqual(validate({...draft,asset:image},'instagram'),[]);
  assert.ok(validate({...draft,asset:image},'youtube').length);
  assert.equal(route(draft,'linkedin').commentary,'Professional caption');
  assert.equal(route(draft,'instagram').caption,'Shared post');
  assert.equal(route(draft,'instagram').mediaType,'REELS');
  assert.equal(route(draft,'youtube').title,'Launch video');
  assert.equal(route(draft,'youtube').description,'Shared post');
  assert.equal(route(draft,'facebook').message,'Shared post');
  assert.equal(route(draft,'tiktok').privacy,'SELF_ONLY');
});
test('LinkedIn video title is optional and independent of the upload filename and caption',()=>{
 const videoDraft={...draft,asset:{...video,name:'202612242033-fcea62c1-946c-4552-9339-272b1630a742.mp4'}};
 assert.equal(route(videoDraft,'linkedin').title,undefined);
 const titled={...videoDraft,variants:{...draft.variants,linkedin:{...draft.variants.linkedin,title:'  Holiday greetings  '}}};
 assert.equal(route(titled,'linkedin').title,'Holiday greetings');assert.equal(route(titled,'linkedin').commentary,draft.variants.linkedin.caption);
 assert.equal(route({...titled,asset:image},'linkedin').title,undefined);
 assert.ok(validate({...titled,variants:{linkedin:{title:'x'.repeat(101)}}},'linkedin').some(e=>e.includes('title')));
});
test('YouTube advanced metadata validates and stays isolated from other destinations',()=>{
 const thumbnail={...image,size:1500},youtube={title:'Launch',privacy:'private',tags:'marketing, business growth, marketing',category:'27',language:'en-CA',license:'creativeCommon',paidPromotion:true,embeddable:false,notifySubscribers:false,thumbnail};
 const d={...draft,variants:{...draft.variants,youtube}};
 assert.deepEqual(validate(d,'youtube'),[]);
 const payload=route(d,'youtube');assert.deepEqual(payload.tags,['marketing','business growth']);assert.equal(payload.category,'27');assert.equal(payload.language,'en-CA');assert.equal(payload.license,'creativeCommon');assert.equal(payload.paidPromotion,true);assert.equal(payload.embeddable,false);assert.equal(payload.notifySubscribers,false);assert.deepEqual(payload.thumbnail,thumbnail);assert.equal(route(d,'linkedin').thumbnail,undefined);
 for(const bad of [{tags:'x'.repeat(101)},{tags:Array.from({length:7},(_,i)=>String(i).repeat(80)).join(',')},{category:'bad'},{language:'bad'},{license:'bad'},{embeddable:'false'},{thumbnail:{...thumbnail,size:2*1024*1024+1}},{thumbnail:{...thumbnail,mime:'video/mp4'}}])assert.ok(validate({...d,variants:{youtube:{...youtube,...bad}}},'youtube').length);
});
test('requires consent, connection, and valid content; rejects duplicates',()=>{
  const h=new Hub({accounts:{},batches:[]});
  assert.throws(()=>h.submit(draft,['linkedin'],{key:'a'}),/Confirm/);
  assert.throws(()=>h.submit(draft,['linkedin'],{key:'a',confirmed:true}),/Connect/);
  h.connect('linkedin');
  assert.throws(()=>h.submit(draft,['linkedin','linkedin'],{key:'a',confirmed:true}),/distinct/);
  const b=h.submit(draft,['linkedin'],{key:'a',confirmed:true});
  assert.equal(h.submit(draft,['linkedin'],{key:'a',confirmed:true}).id,b.id);
  assert.throws(()=>h.submit({...draft,caption:'different'},['linkedin'],{key:'a',confirmed:true}),/different content/);
});
test('every platform clears the submitted draft atomically while retaining queued content',()=>{
  for(const id of ['linkedin','instagram','tiktok','facebook','youtube']){
    const s={accounts:{},batches:[],draft:structuredClone(draft),draftRevision:4};let disk;
    const h=new Hub(s,()=>{disk=structuredClone(s)});h.connect(id);
    const b=h.submit(draft,[id],{key:'test-'+id,confirmed:true,draftRevision:4});
    assert.equal(s.draft,null);assert.equal(disk.draft,null);assert.equal(disk.draftRevision,5);assert.equal(disk.batches[0].jobs[0].channel,id);assert.deepEqual(disk.batches[0].jobs[0].payload,route(draft,id));assert.equal(b.draftCleared,true);
  }
});
test('rejected submissions, storage errors, and submissions from stale tabs preserve unsent drafts',()=>{
  const original=structuredClone(draft),s={accounts:{},batches:[],draft:original,draftRevision:7};let fail=false;
  const h=new Hub(s,()=>{if(fail)throw Error('storage failure')});h.connect('linkedin');
  assert.throws(()=>h.submit(draft,['linkedin'],{key:'rejected',confirmed:false,draftRevision:7}),/Confirm/);assert.equal(s.draft,original);
  fail=true;assert.throws(()=>h.submit(draft,['linkedin'],{key:'storage',confirmed:true,draftRevision:7}),/storage failure/);assert.equal(s.draft,original);assert.equal(s.draftRevision,7);assert.equal(s.batches.length,0);
  fail=false;const b=h.submit(draft,['linkedin'],{key:'stale',confirmed:true,draftRevision:6});assert.equal(b.draftCleared,false);assert.equal(s.draft,original);
});
test('all five video destinations are independent; scheduled simulation, cancel, disconnect failure, retry',()=>{
  let now=10000; const h=new Hub({accounts:{},batches:[]},()=>{},()=>now);
  const ids=['linkedin','instagram','tiktok','facebook','youtube'];ids.forEach(id=>h.connect(id));
  const b=h.submit(draft,ids,{key:'b',confirmed:true,at:new Date(12000).toISOString()});
  assert.equal(b.jobs.length,5);h.tick();assert.equal(b.jobs[0].status,'scheduled');
  h.cancel(b.jobs[4].id);now=12000;h.tick();assert.equal(b.jobs[0].status,'processing');h.disconnect('instagram');
  now+=1000;h.tick();assert.equal(b.jobs[0].status,'simulated');assert.equal(b.jobs[1].status,'failed');assert.equal(b.jobs[4].status,'canceled');
  h.connect('instagram');h.retry(b.jobs[1].id);h.tick();now+=1000;h.tick();assert.equal(b.jobs[1].status,'simulated');assert.equal(b.jobs[1].attempts,2);
  assert.equal(b.jobs[0].externalId,'demo:'+b.jobs[0].id);
});
test('TikTok requires explicit disclosure and private partnership is blocked',()=>{
  assert.ok(validate({...draft,variants:{tiktok:{privacy:'SELF_ONLY',disclosure:{}}}},'tiktok').length);
  assert.ok(validate({...draft,variants:{tiktok:{privacy:'SELF_ONLY',disclosure:{confirmed:true,paid:true}}}},'tiktok').length);
});
const mock=(calls,results)=>async(url,opts)=>{calls.push({url,...opts});const next=results.shift();assert.ok(next,'Unexpected provider request');return new Response(next.body===undefined?null:JSON.stringify(next.body),{status:next.status||200,headers:next.headers||{}})};
const trusted={...video,publicUrl:'https://assets.example.test/launch.mp4',bytes:Buffer.from('video bytes'),duration:10};
const cfg={allowLive:true,mediaOrigins:['https://assets.example.test'],sleep:async()=>{}};
test('live network disabled by default',async()=>assert.rejects(createProviders().linkedin({token:'x',author:'urn:li:person:1',version:'202610'},{kind:'text',commentary:'a'}),/disabled/));
test('LinkedIn text maps into commentary and uses author',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock(calls,[{status:201,headers:{'x-restli-id':'urn:li:share:1'}}])});
 const r=await p.linkedin({token:'x',author:'urn:li:organization:1',version:'202610'},{kind:'text',commentary:'Launch'});
 assert.equal(r.externalId,'urn:li:share:1');assert.equal(JSON.parse(calls[0].body).commentary,'Launch');assert.equal(JSON.parse(calls[0].body).author,'urn:li:organization:1');
});
test('LinkedIn video initialize/upload/finalize/status/post',async()=>{
 for(const title of [undefined,'Holiday greetings']){
  const calls=[],p=createProviders({...cfg,fetcher:mock(calls,[{body:{value:{video:'urn:li:video:1',uploadToken:'up',uploadInstructions:[{uploadUrl:'https://www.linkedin.com/upload',firstByte:0,lastByte:10}]}}},{headers:{etag:'"part1"'}},{},{body:{status:'AVAILABLE'}},{status:201,headers:{'x-restli-id':'urn:li:share:1'}}])});
  await p.linkedin({token:'x',author:'urn:li:person:1',version:'202610'},{kind:'video',asset:{...trusted,name:'random-uuid.mp4'},commentary:'Launch',title});
  assert.deepEqual(JSON.parse(calls[2].body).finalizeUploadRequest.uploadedPartIds,['part1']);const body=JSON.parse(calls[4].body);assert.equal(body.content.media.id,'urn:li:video:1');assert.equal(body.content.media.title,title);assert.equal(body.commentary,'Launch');assert.doesNotMatch(calls[4].body,/random-uuid\.mp4/);
 }
});
test('Instagram media container, readiness, publishing',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock(calls,[{body:{id:'container'}},{body:{status_code:'FINISHED'}},{body:{id:'post'}}])});
 await p.instagram({id:'ig',token:'x',graphVersion:'v27.0'},{kind:'video',asset:trusted,caption:'Caption'});
 const form=new URLSearchParams(calls[0].body);assert.equal(form.get('caption'),'Caption');assert.equal(form.get('media_type'),'REELS');assert.equal(form.get('video_url'),trusted.publicUrl);assert.equal(new URLSearchParams(calls[2].body).get('creation_id'),'container');
});
test('Facebook Page text and photo map correctly',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock(calls,[{body:{id:'post'}},{body:{post_id:'photo'}}])});
 const a={id:'page',token:'x',graphVersion:'v27.0'};
 await p.facebook(a,{kind:'text',message:'Text'});await p.facebook(a,{kind:'image',asset:{...trusted,kind:'image'},message:'Photo'});
 assert.match(calls[0].url,/\/feed$/);assert.equal(new URLSearchParams(calls[0].body).get('message'),'Text');assert.equal(new URLSearchParams(calls[1].body).get('caption'),'Photo');
});
test('TikTok queries creator and maps caption and explicit visibility, stays processing',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock(calls,[{body:{data:{creator_username:'creator',privacy_level_options:['SELF_ONLY'],max_video_post_duration_sec:60},error:{code:'ok'}}},{body:{data:{publish_id:'job'},error:{code:'ok'}}}])});
 const result=await p.tiktok({token:'x'},{kind:'video',asset:trusted,caption:'TikTok caption',privacy:'SELF_ONLY',consent:true,confirmedCreator:'creator',disclosure:{ai:true},allowComment:false});
 const body=JSON.parse(calls[1].body);assert.equal(body.post_info.title,'TikTok caption');assert.equal(body.post_info.privacy_level,'SELF_ONLY');assert.equal(body.source_info.video_url,trusted.publicUrl);assert.equal(result.status,'processing');
});
test('YouTube sends title, description, privacy then exact bytes',async()=>{
 const calls=[],p=createProviders({...cfg,fetcher:mock(calls,[{headers:{location:'https://www.googleapis.com/upload/session'}},{body:{id:'video'}}])});
 const result=await p.youtube({token:'x'},{kind:'video',asset:trusted,title:'Title',description:'Description',privacy:'private'});
 const b=JSON.parse(calls[0].body);assert.equal(b.snippet.title,'Title');assert.equal(b.snippet.description,'Description');assert.equal(b.status.privacyStatus,'private');assert.deepEqual(calls[1].body,trusted.bytes);assert.equal(result.status,'processing');
});
test('reject unapproved media origin before provider request',async()=>{
 const p=createProviders({...cfg,fetcher:()=>{throw Error('should not fetch')}});
 await assert.rejects(p.instagram({id:'ig',token:'x',graphVersion:'v27.0'},{kind:'image',asset:{publicUrl:'https://unapproved.test/image.jpg'},caption:'caption'}),/allowlisted/);
});


import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Vault,publicAccount} from '../lib/vault.mjs';
import {OAuth,configFromEnv,oauthDiagnostic} from '../lib/oauth.mjs';
import {LiveHub} from '../lib/live-hub.mjs';
import {mediaBridge,mp4Duration} from '../lib/media.mjs';
const KEY='a'.repeat(64);
const config=configFromEnv({HUB_CALLBACK_ORIGIN:'https://relay.example.test',HUB_MEDIA_ORIGIN:'https://media.example.test',HUB_LIVE_PUBLISH:'1',LINKEDIN_CLIENT_ID:'li-client',LINKEDIN_CLIENT_SECRET:'li-secret',INSTAGRAM_CLIENT_ID:'ig-client',INSTAGRAM_CLIENT_SECRET:'ig-secret',TIKTOK_CLIENT_ID:'tt-client',TIKTOK_CLIENT_SECRET:'tt-secret',FACEBOOK_CLIENT_ID:'fb-client',FACEBOOK_CLIENT_SECRET:'fb-secret',YOUTUBE_CLIENT_ID:'yt-client',YOUTUBE_CLIENT_SECRET:'yt-secret'});
function fakeVault(){const records={};return {get:id=>records[id]?structuredClone(records[id]):null,set:(id,r)=>records[id]=structuredClone(r),delete:id=>delete records[id],public:()=>Object.fromEntries(Object.entries(records).map(([id,r])=>[id,publicAccount(r)]))}}
function mock(responses,calls=[]){return async(url,opts)=>{calls.push({url:String(url),...opts});const item=responses.shift();assert.ok(item,'Unplanned network request');return Response.json(item.body,{status:item.status||200});}}
function codeFrom(url){const u=new URL(url);return new URLSearchParams({code:'mock-code',state:u.searchParams.get('state')});}
const profiles={
 linkedin:{tokens:[{body:{access_token:'li-test-token',expires_in:3600,scope:'openid profile w_member_social'}},{body:{sub:'member1',name:'Test Member'}}],id:'member1',name:'Test Member'},
 instagram:{tokens:[{body:{access_token:'ig-short',user_id:123}},{body:{access_token:'ig-long',expires_in:3600}},{body:{user_id:'123',username:'test_business'}}],id:'123',name:'@test_business'},
 facebook:{tokens:[{body:{access_token:'fb-short'}},{body:{access_token:'fb-long',expires_in:3600}},{body:{data:['pages_show_list','pages_read_engagement','pages_manage_posts'].map(permission=>({permission,status:'granted'}))}},{body:{data:[{id:'page1',name:'Page One',access_token:'page-test-token',tasks:['CREATE_CONTENT']},{id:'page2',name:'Page Two',access_token:'page-two-token',tasks:['MANAGE']},{id:'read',name:'Read only',access_token:'not-authorized',tasks:['ANALYZE']}]}}],id:'page2',name:'Page Two'},
 tiktok:{tokens:[{body:{access_token:'tt-test-token',refresh_token:'tt-refresh',expires_in:3600,scope:'user.info.basic,video.publish',open_id:'tt-1'}},{body:{data:{user:{open_id:'tt-1',display_name:'Test Creator'}},error:{code:'ok'}}}],id:'tt-1',name:'Test Creator'},
 youtube:{tokens:[{body:{access_token:'yt-test-token',refresh_token:'yt-refresh',expires_in:3600,scope:'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly'}},{body:{items:[{id:'channel1',snippet:{title:'Test Channel'}}]}}],id:'channel1',name:'Test Channel'}
};
for(const [id,fixture] of Object.entries(profiles)){
 test(id+' OAuth authorization, identity, isolated account selection, no token leakage',async()=>{
  const calls=[],vault=fakeVault(),o=new OAuth(config,vault,{fetcher:mock(structuredClone(fixture.tokens),calls)});
  const url=o.begin(id,'session-1'),params=codeFrom(url);
  assert.ok(new URL(url).searchParams.get('state').length>=40);
  assert.equal(new URL(url).searchParams.get('redirect_uri'),config.providers[id].redirect);
  assert.ok(!url.includes('secret'));
  if(id==='youtube')assert.equal(new URL(url).searchParams.get('code_challenge_method'),'S256');
  await assert.rejects(o.callback(id,params,'wrong-session'),/Invalid/);
  assert.equal(calls.length,0);
  const choices=await o.callback(id,params,null);
  assert.ok(choices.some(c=>c.id===fixture.id));assert.equal(o.choices('another-session')[id],undefined);
  assert.ok(!JSON.stringify(choices).includes('token'));
  assert.throws(()=>o.choose(id,fixture.id,'wrong-session'),/expired/);
  assert.equal(vault.get(id),null);
  const a=o.choose(id,fixture.id,'session-1');assert.equal(a.name,fixture.name);assert.ok(vault.get(id).token);
  assert.ok(!JSON.stringify(a).includes('token'));
  await assert.rejects(o.callback(id,params,null),/Invalid/);
  if(id==='facebook')assert.equal(choices.length,2);
  if(id==='youtube')assert.ok(new URLSearchParams(calls[0].body).get('code_verifier'));
 });
}
test('expired state and denied authorization cannot exchange codes',async()=>{
 let now=1000;const o=new OAuth(config,fakeVault(),{clock:()=>now,fetcher:()=>{throw Error('network must not run')}});
 let p=codeFrom(o.begin('linkedin','x'));now+=601000;await assert.rejects(o.callback('linkedin',p,'x'),/expired/);
 p=codeFrom(o.begin('linkedin','x'));p.set('error','access_denied');await assert.rejects(o.callback('linkedin',p,'x'),/denied/);await assert.rejects(o.callback('linkedin',p,'x'),/Invalid/);
});
test('LinkedIn consent diagnostics distinguish missing scopes from other errors without exposing descriptions',async()=>{
 const o=new OAuth(config,fakeVault(),{fetcher:()=>{throw Error('network must not run')}});
 for(const [error,reason] of [['unauthorized_scope_error','linkedin-scopes'],['invalid_scope','linkedin-scopes'],['redirect_uri_mismatch','linkedin-redirect'],['invalid_client','linkedin-client'],['access_denied','linkedin-denied'],['server_error','linkedin-temporary'],['unknown-secret-code','linkedin-unknown']]){
  const p=codeFrom(o.begin('linkedin','x'));p.set('error',error);p.set('error_description','private-secret-value');
  await assert.rejects(o.callback('linkedin',p,'x'),e=>{assert.deepEqual(oauthDiagnostic(e),{stage:'consent',reason});assert.doesNotMatch(JSON.stringify(oauthDiagnostic(e)),/private-secret|unknown-secret-code/);return true;});
 }
});
test('configuration disables missing secrets and missing HTTPS callback',()=>{
 const c=configFromEnv({TIKTOK_CLIENT_ID:'id',TIKTOK_CLIENT_SECRET:'secret'});assert.equal(c.providers.tiktok.configured,false);assert.match(c.providers.tiktok.reason,/HTTPS/);assert.equal(c.providers.linkedin.configured,false);assert.equal(c.livePublish,false);
});
test('isolated local Facebook developer token discovers real eligible Pages, never exposes credentials, limits validity',async()=>{
 const c=configFromEnv({HUB_LOCAL_TEST:'1',HUB_LIVE_PUBLISH:'1'}),calls=[],v=fakeVault(),o=new OAuth(c,v,{fetcher:mock(structuredClone(profiles.facebook.tokens.slice(2)),calls)});
 assert.equal(c.providers.facebook.configured,false);assert.equal(o.publicConfig().facebook.developerToken,true);
 const choices=await o.facebookDeveloperToken('dev-user-token','local-session');assert.equal(choices.length,2);assert.equal(calls.length,2);assert.equal(calls[0].headers.Authorization,'Bearer dev-user-token');assert.ok(!JSON.stringify(choices).includes('page-test-token'));assert.equal(o.choices('other').facebook,undefined);
 const a=o.choose('facebook','page2','local-session');assert.equal(a.credentialSource,'developer-token');assert.equal(v.get('facebook').token,'page-two-token');assert.ok(a.expiresAt>Date.now());
 await assert.rejects(new OAuth(config,fakeVault(),{fetcher:()=>{throw Error('blocked')}}).facebookDeveloperToken('x','session'),/local test/);
 assert.throws(()=>configFromEnv({HUB_LOCAL_TEST:'1',HUB_CALLBACK_ORIGIN:'https://relay.example.test'}),/must not expose/);
});
test('TikTok local desktop uses hex SHA256 PKCE and local callback, verifies account through provider',async()=>{
 const c=configFromEnv({HUB_LOCAL_TEST:'1',TIKTOK_CLIENT_ID:'tt-client',TIKTOK_CLIENT_SECRET:'tt-secret'}),calls=[],o=new OAuth(c,fakeVault(),{fetcher:mock(structuredClone(profiles.tiktok.tokens),calls)});
 const u=new URL(o.begin('tiktok','session'));
 assert.equal(u.searchParams.get('redirect_uri'),'http://127.0.0.1:4317/oauth/callback/tiktok');assert.match(u.searchParams.get('code_challenge'),/^[a-f0-9]{64}$/);assert.equal(u.searchParams.get('code_challenge_method'),'S256');
 await o.callback('tiktok',codeFrom(u),'session');const verifier=new URLSearchParams(calls[0].body).get('code_verifier');assert.match(verifier,/^[A-Za-z0-9_-]{43,128}$/);
 const {createHash}=await import('node:crypto');assert.equal(createHash('sha256').update(verifier).digest('hex'),u.searchParams.get('code_challenge'));
});
test('vault encrypts and authenticates records; wrong key fails; disconnect removes record',async()=>{
 const d=await mkdtemp(join(tmpdir(),'relay-vault-')),path=join(d,'vault.json');
 try{const v=new Vault(path,KEY);v.set('linkedin',{id:'1',name:'Test',token:'very-private-token',refreshToken:'very-private-refresh'});
  const raw=await readFile(path,'utf8');assert.ok(!raw.includes('very-private'));assert.equal(new Vault(path,KEY).get('linkedin').token,'very-private-token');assert.throws(()=>new Vault(path,'b'.repeat(64)));assert.ok(!JSON.stringify(v.public()).includes('very-private'));v.delete('linkedin');assert.equal(new Vault(path,KEY).get('linkedin'),null);
 }finally{await rm(d,{recursive:true,force:true})}
});
test('rotated refresh token persisted and simultaneous refresh coalesces',async()=>{
 const v=fakeVault();v.set('tiktok',{id:'tt',name:'Creator',token:'old',refreshToken:'old-refresh',expiresAt:Date.now()-1000,scopes:['user.info.basic','video.publish']});
 const calls=[],o=new OAuth(config,v,{fetcher:mock([{body:{access_token:'new',refresh_token:'new-refresh',expires_in:3600}}],calls)});
 const [a,b]=await Promise.all([o.credential('tiktok','tt'),o.credential('tiktok','tt')]);assert.equal(a.token,'new');assert.equal(b.token,'new');assert.equal(v.get('tiktok').refreshToken,'new-refresh');assert.equal(calls.length,1);assert.equal(new URLSearchParams(calls[0].body).get('refresh_token'),'old-refresh');await assert.rejects(o.credential('tiktok','wrong'),/changed/);
});
test('signed public media rejects tampering, mismatched extension and expiration',()=>{
 let now=Date.now();const b=mediaBridge('https://media.example.test',KEY,()=>now),a={id:'12345678-1234-1234-1234-123456789abc',mime:'image/jpeg'},assets={[a.id]:a};
 const path=new URL(b.url(a)).pathname;assert.deepEqual(b.resolve(path,assets),a);assert.equal(b.resolve(path.replace('.jpg','.png'),assets),null);assert.equal(b.resolve(path.replace(a.id,'22345678-1234-1234-1234-123456789abc'),assets),null);now+=5*3600000;assert.equal(b.resolve(path,assets),null);
});
function box(type,body){const h=Buffer.alloc(8);h.writeUInt32BE(body.length+8);h.write(type,4);return Buffer.concat([h,body]);}
test('MP4 duration extracted from mvhd; malformed input not trusted',()=>{
 const mvhd=Buffer.alloc(20);mvhd.writeUInt32BE(1000,12);mvhd.writeUInt32BE(13500,16);
 const file=Buffer.concat([box('ftyp',Buffer.from('isom')),box('moov',box('mvhd',mvhd))]);
 assert.equal(mp4Duration(file),13.5);assert.equal(mp4Duration(Buffer.from('not mp4')),null);
});
function liveFixture(providerFactory,extra={}){
 const vault=fakeVault();vault.set('linkedin',{id:'member1',name:'Test Member',kind:'Member',token:'secret',author:'urn:li:person:member1'});vault.set('facebook',{id:'page1',name:'Test Page',kind:'Page',token:'secret'});
 const oauth={vault,credential:async(id,account)=>{const r=vault.get(id);if(!r||r.id!==account)throw Error('Account disconnected');return r;},disconnect:id=>vault.delete(id)};
 const state={accounts:vault.public(),batches:[]};let writes=0;const h=new LiveHub(state,()=>writes++,oauth,{config,bridge:null,loadAsset:()=>Buffer.from('media'),providerFactory,...extra});
 return {h,state,vault,get writes(){return writes}};
}
test('live queue enforces exact account and explicit live confirmation, dispatches once, does not leak tokens',async()=>{
 const calls=[];const {h}=liveFixture(()=>({linkedin:async(a,p)=>{calls.push({a,p});return {status:'accepted',externalId:'provider-id'}}}));
 const draft={caption:'Hello'},opts={confirmed:true,confirmLive:true,accountIds:{linkedin:'member1'},key:'a'};
 h.state.draft=structuredClone(draft);
 assert.throws(()=>h.submit(draft,['linkedin'],{...opts,confirmLive:false}),/confirmation/);
 assert.throws(()=>h.submit(draft,['linkedin'],{...opts,accountIds:{linkedin:'wrong'}}),/account changed/);
 const batch=h.submit(draft,['linkedin'],opts);assert.equal(batch.mode,'live');assert.equal(h.state.draft,null);await h.tick();await h.tick();assert.equal(calls.length,1);assert.equal(batch.jobs[0].status,'accepted');assert.equal(batch.jobs[0].externalId,'provider-id');assert.ok(!JSON.stringify(batch).includes('secret'));assert.equal(h.submit(draft,['linkedin'],opts).id,batch.id);
});
test('ambiguous live request is never retried; disconnect before dispatch is a safe preflight failure',async()=>{
 const {h,vault}=liveFixture(()=>({linkedin:async()=>{throw Error('timeout')}}));
 const draft={caption:'Hello'},opts={confirmed:true,confirmLive:true,accountIds:{linkedin:'member1'},key:'a'};
 const b=h.submit(draft,['linkedin'],opts);await h.tick();assert.equal(b.jobs[0].status,'unknown');assert.throws(()=>h.retry(b.jobs[0].id),/preflight/);
 const second=h.submit(draft,['linkedin'],{...opts,key:'b'});vault.delete('linkedin');await h.tick();assert.equal(second.jobs[0].status,'failed');assert.equal(second.jobs[0].attempts,1);
});
test('processing receipt checked by provider and not re-submitted',async()=>{
 let clock=Date.now(),sends=0,checks=0;const {h}=liveFixture(()=>({facebook:async()=>{sends++;return {status:'processing',externalId:'video1'}},facebookStatus:async()=>{checks++;return {status:'processed',detail:'ready'}}}),{clock:()=>clock});
 const b=h.submit({caption:'Caption',asset:{id:'asset',kind:'video',mime:'video/mp4'}},['facebook'],{key:'c',confirmed:true,confirmLive:true,accountIds:{facebook:'page1'}});await h.tick();assert.equal(b.jobs[0].status,'processing');clock+=31000;await h.tick();assert.equal(b.jobs[0].status,'processed');assert.equal(sends,1);assert.equal(checks,1);
});
test('recover only a recorded TikTok allocation and query its status without a new upload',async()=>{
 const recovered={id:'allocated',channel:'tiktok',account:{id:'tt'},status:'unknown',assetProviderId:'pid',events:[{message:'TikTok video upload allocated'}]};
 const rejected={id:'rejected',channel:'tiktok',account:{id:'tt'},status:'unknown',events:[{message:'Submitting TikTok Direct Post'}]};
 const state={accounts:{},batches:[{jobs:[recovered,rejected]}]};let checks=0,sends=0;
 const h=new LiveHub(state,()=>{},{credential:async()=>({id:'tt'})},{config,loadAsset:()=>{throw Error('No upload needed')},providerFactory:()=>({tiktok:async()=>{sends++;throw Error('Unexpected resend')},tiktokStatus:async(a,id)=>{checks++;assert.equal(id,'pid');return {status:'PUBLISH_COMPLETE'}}})});
 assert.equal(recovered.status,'processing');assert.equal(recovered.externalId,'pid');assert.equal(rejected.status,'unknown');
 await h.tick();await h.tick();assert.equal(recovered.status,'processed');assert.equal(checks,1);assert.equal(sends,0);assert.equal(rejected.status,'unknown');
});
test('TikTok upload transport failure after allocation checks the receipt, not another upload',async()=>{
 const j={id:'allocated-during-send',channel:'tiktok',account:{id:'tt'},payload:{kind:'video'},status:'queued',attempts:0,events:[],dueAt:new Date(0).toISOString()};let sends=0,checks=0;
 const h=new LiveHub({accounts:{},batches:[{jobs:[j]}]},()=>{},{credential:async()=>({id:'tt'})},{config,loadAsset:()=>Buffer.from('media'),providerFactory:({checkpoint})=>({tiktok:async()=>{sends++;checkpoint('TikTok video upload allocated','pid');throw Error('Transport interrupted')},tiktokStatus:async(a,id)=>{checks++;assert.equal(id,'pid');return {status:'PUBLISH_COMPLETE'}}})});
 await h.tick();assert.equal(j.status,'processing');assert.equal(j.externalId,'pid');await h.tick();assert.equal(j.status,'processed');assert.equal(sends,1);assert.equal(checks,1);
});
test('YouTube thumbnail processing preserves the upload receipt even on thumbnail failure',async()=>{
 for(const reject of [false,true]){
  let clock=Date.now(),sent=0,thumbnails=0;const {h,vault}=liveFixture(()=>({youtube:async()=>{sent++;return {status:'processing',externalId:'video1'}},youtubeStatus:async()=>({status:'processed',detail:'ready'}),youtubeThumbnail:async(a,id,asset)=>{thumbnails++;assert.equal(id,'video1');assert.ok(Buffer.isBuffer(asset.bytes));if(reject)throw Error('Thumbnail disabled');}}),{clock:()=>clock});
  vault.set('youtube',{id:'channel1',name:'Test Channel',kind:'Channel',token:'secret'});h.sync();
  const d={caption:'Caption',asset:{id:'asset',kind:'video',mime:'video/mp4'},variants:{youtube:{title:'Test',privacy:'private',madeForKids:false,thumbnail:{id:'thumb',kind:'image',mime:'image/jpeg',size:5}}}};
  const b=h.submit(d,['youtube'],{key:'yt',confirmed:true,confirmLive:true,accountIds:{youtube:'channel1'}}),j=b.jobs[0];
  await h.tick();assert.equal(j.status,'processing');assert.equal(thumbnails,0);
  clock+=31000;await h.tick();assert.equal(j.status,'processed');assert.equal(j.externalId,'video1');assert.equal(j.thumbnailStatus,reject?'needs_attention':'applied');assert.equal(!!j.error,reject);
  clock+=31000;await h.tick();assert.equal(sent,1);assert.equal(thumbnails,1);assert.throws(()=>h.retry(j.id),/preflight/);
 }
});

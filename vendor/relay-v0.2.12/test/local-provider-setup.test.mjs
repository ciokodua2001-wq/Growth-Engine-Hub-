import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseEnv} from 'node:util';
import {localProviderSettings,saveLocalProvider} from '../lib/local-provider-setup.mjs';
import {OAuth,configFromEnv} from '../lib/oauth.mjs';
import {createProviders} from '../lib/providers.mjs';

const privateEnv={HUB_MODE:'live',HUB_LOCAL_TEST:'1',HUB_LOCAL_ORIGIN:'http://localhost:4317',HUB_VAULT_KEY:'vault-key',FACEBOOK_CLIENT_ID:'123456789',FACEBOOK_CLIENT_SECRET:'0123456789abcdef0123456789fedcba',FACEBOOK_CONFIG_ID:'456789123',FACEBOOK_LOCAL_OAUTH:'1',FACEBOOK_OAUTH_VERSION:'v27.0'};
const client={clientId:'new-client-id',secret:'private-key-123456789',confirmed:true};

test('local developer setup enables each provider while rejecting production and Facebook changes',()=>{
 for(const id of ['linkedin','youtube','tiktok']){
  const r=localProviderSettings({id,...client},privateEnv);assert.equal(r.provider.configured,true);assert.equal(r.provider.redirect,'http://localhost:4317/oauth/callback/'+id);assert.equal(r.values.FACEBOOK_CLIENT_SECRET,undefined);
 }
 assert.throws(()=>localProviderSettings({id:'facebook',...client},privateEnv),/Facebook settings/);
 assert.throws(()=>localProviderSettings({id:'linkedin',...client},{...privateEnv,HUB_LOCAL_TEST:'0'}),/private local live test/);
 assert.throws(()=>localProviderSettings({id:'linkedin',...client,confirmed:false},privateEnv),/Confirm/);
 assert.throws(()=>localProviderSettings({id:'linkedin',...client,secret:client.secret+client.secret},privateEnv),/pasted twice/);
 const r=localProviderSettings({id:'instagram',confirmed:true,reuseFacebook:true,configurationId:'567890123'},privateEnv);assert.equal(r.provider.configured,true);assert.equal(r.provider.viaFacebook,true);assert.equal(r.provider.businessConfigId,'567890123');assert.equal(r.provider.redirect,'http://localhost:4317/oauth/callback/instagram');assert.equal(r.values.INSTAGRAM_CLIENT_SECRET,privateEnv.FACEBOOK_CLIENT_SECRET);
 assert.throws(()=>localProviderSettings({id:'instagram',confirmed:true,reuseFacebook:true,configurationId:privateEnv.FACEBOOK_CONFIG_ID},privateEnv),/separate/);
});

test('credential setup preserves the working Facebook app and vault; customer state never exposes callbacks or secrets',()=>{
 const temp=mkdtempSync(join(tmpdir(),'relay-setup-')),file=join(temp,'.env');
 try{writeFileSync(file,Object.entries(privateEnv).map(([k,v])=>`${k}=${v}`).join('\n'));
  saveLocalProvider(file,{id:'linkedin',...client},privateEnv);const parsed=parseEnv(readFileSync(file,'utf8'));for(const [k,v] of Object.entries(privateEnv))assert.equal(parsed[k],v);assert.equal(parsed.LINKEDIN_CLIENT_ID,client.clientId);
  const config=configFromEnv({...parsed,HUB_LOCAL_TEST:'0',HUB_CALLBACK_ORIGIN:'https://relay.example.com'});const publicState=new OAuth(config,{}).publicConfig();assert.equal(publicState.linkedin.configured,true);assert.equal(publicState.linkedin.redirect,undefined);assert.doesNotMatch(JSON.stringify(publicState),/relay\.example\.com|private-key|FACEBOOK_CLIENT_SECRET|callback/);
 }finally{rmSync(temp,{recursive:true,force:true});}
});

test('LinkedIn setup accepts punctuation in secrets, round-trips them, and identifies invalid fields',()=>{
 const temp=mkdtempSync(join(tmpdir(),'relay-credential-')),file=join(temp,'.env');
 try{
  writeFileSync(file,Object.entries(privateEnv).map(([k,v])=>`${k}=${v}`).join('\n'));
  for(const secret of ['Demo+Abc/123=','Demo#Abc$123!','Demo"Abc#123','Demo\'Abc#123']){
   const r=saveLocalProvider(file,{id:'linkedin',...client,secret},privateEnv);
   const parsed=parseEnv(readFileSync(file,'utf8'));
   assert.equal(parsed.LINKEDIN_CLIENT_SECRET,secret);assert.equal(r.provider.secret,secret);
   for(const [k,v] of Object.entries(privateEnv))assert.equal(parsed[k],v);
  }
  assert.throws(()=>localProviderSettings({id:'linkedin',...client,clientId:''},privateEnv),/client ID is missing/);
  for(const secret of ['', '********', '••••••••••••••••', 'abc\ndefghijkl'])assert.throws(()=>localProviderSettings({id:'linkedin',...client,secret},privateEnv),/client secret is missing/);
 }finally{rmSync(temp,{recursive:true,force:true});}
});

test('Instagram through Facebook Login discovers only a professional account linked to an authorized Page',async()=>{
 const setup=localProviderSettings({id:'instagram',confirmed:true,reuseFacebook:true,configurationId:'567890123'},privateEnv),config=configFromEnv({...privateEnv,...setup.values});
 const scopes=config.providers.instagram.scopes,fixtures=[{access_token:'short'},{access_token:'long'},{data:scopes.map(permission=>({permission,status:'granted'}))},{data:[{id:'page1',name:'Allowed Page',access_token:'page-token',tasks:['CREATE_CONTENT'],instagram_business_account:{id:'instagram1',username:'relaytest'}},{id:'page2',access_token:'other-token',tasks:['ADVERTISE'],instagram_business_account:{id:'notallowed',username:'notallowed'}}]}];
 const calls=[],vault={set(){},get(){return null}},o=new OAuth(config,vault,{fetcher:async(url)=>{calls.push(new URL(url));return Response.json(fixtures.shift());}});
 const u=new URL(o.begin('instagram','session'));assert.equal(u.hostname,'www.facebook.com');assert.equal(u.searchParams.get('config_id'),'567890123');assert.equal(u.searchParams.get('redirect_uri'),'http://localhost:4317/oauth/callback/instagram');assert.equal(u.searchParams.has('client_secret'),false);
 const list=await o.callback('instagram',new URLSearchParams({state:u.searchParams.get('state'),code:'auth-code'}),'session');assert.equal(list.length,1);assert.equal(list[0].name,'@relaytest');assert.equal(list[0].loginMode,'facebook');assert.doesNotMatch(JSON.stringify(list),/page-token|long/);assert.equal(calls[3].hostname,'graph.facebook.com');assert.match(calls[3].searchParams.get('fields'),/instagram_business_account/);
});

test('Facebook-linked Instagram Reel uploads exact local bytes and publishes after processing',async()=>{
 const bytes=Buffer.from('test video'),calls=[],responses=[{id:'container'},{success:true},{status_code:'FINISHED'},{id:'posted'}];
 const p=createProviders({allowLive:true,fetcher:async(url,opts)=>{calls.push({url:new URL(url),...opts});return Response.json(responses.shift());},sleep:async()=>{}});
 const r=await p.instagram({id:'ig',token:'page-token',loginMode:'facebook',graphVersion:'v27.0'},{kind:'video',caption:'Test Reel',asset:{bytes,mime:'video/mp4'}});
 assert.equal(r.externalId,'posted');assert.equal(calls[0].url.hostname,'graph.facebook.com');assert.equal(new URLSearchParams(calls[0].body).get('upload_type'),'resumable');assert.equal(new URLSearchParams(calls[0].body).has('video_url'),false);assert.equal(calls[1].url.hostname,'rupload.facebook.com');assert.equal(calls[1].headers.Authorization,'OAuth page-token');assert.deepEqual(calls[1].body,bytes);assert.equal(calls[3].url.pathname,'/v27.0/ig/media_publish');
});

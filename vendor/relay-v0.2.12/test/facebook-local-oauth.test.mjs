import test from 'node:test';
import assert from 'node:assert/strict';
import {parseEnv} from 'node:util';
import {configureFacebookOAuth} from '../configure-facebook-oauth.mjs';
import {configFromEnv,OAuth,oauthDiagnostic} from '../lib/oauth.mjs';

test('unpublished Facebook local OAuth requires explicit confirmation and localhost host; production remains HTTPS-only',()=>{
 const args={appId:'123456789',secret:'a'.repeat(32),configurationId:'987654321',accepted:true};
 assert.throws(()=>configureFacebookOAuth('',{...args,accepted:false}),/Confirm/);
 assert.throws(()=>configureFacebookOAuth('',{...args,secret:args.secret+args.secret}),/pasted twice/);
 const src='HUB_VAULT_KEY='+'b'.repeat(64)+'\nYOUTUBE_CLIENT_SECRET=keep-me\n';
 const settings=parseEnv(configureFacebookOAuth(src,args));
 assert.equal(settings.HUB_VAULT_KEY,'b'.repeat(64));assert.equal(settings.YOUTUBE_CLIENT_SECRET,'keep-me');assert.equal(settings.HUB_LOCAL_ORIGIN,'http://localhost:4317');assert.equal(settings.HUB_LOCAL_TEST,'1');
 const c=configFromEnv(settings);assert.equal(c.providers.facebook.configured,true);assert.equal(c.providers.facebook.redirect,'http://localhost:4317/oauth/callback/facebook');assert.equal(c.mediaOrigin,null);
 assert.equal(configFromEnv({...settings,HUB_LOCAL_TEST:'0'}).providers.facebook.configured,false);
 assert.equal(configFromEnv({...settings,HUB_LOCAL_ORIGIN:'http://127.0.0.1:4317'}).providers.facebook.configured,false);
 assert.equal(configFromEnv({...settings,FACEBOOK_LOCAL_OAUTH:'0'}).providers.facebook.configured,false);
});

test('Facebook Login for Business OAuth dialog uses user-token configuration and keeps secret server-only',async()=>{
 const env=parseEnv(configureFacebookOAuth('',{appId:'123456789',secret:'privateAppSecret1234567890',configurationId:'987654321',accepted:true}));
 const c=configFromEnv(env),calls=[],vault={set(){},get(){return null}};
 const fixtures=[{access_token:'short'},{access_token:'long'},{data:c.providers.facebook.scopes.map(permission=>({permission,status:'granted'}))},{data:[{id:'p',name:'Test Page',access_token:'page-token',tasks:['CREATE_CONTENT']}]}];
 const o=new OAuth(c,vault,{fetcher:async(url,opts)=>{calls.push({url:String(url),...opts});return Response.json(fixtures.shift());}});
 const u=new URL(o.begin('facebook','session'));
 assert.equal(u.searchParams.get('config_id'),'987654321');assert.equal(u.searchParams.get('response_type'),'code');assert.equal(u.searchParams.get('override_default_response_type'),'true');assert.equal(u.searchParams.has('scope'),false);assert.equal(u.searchParams.has('client_secret'),false);assert.equal(u.searchParams.get('redirect_uri'),c.providers.facebook.redirect);
 const p=new URLSearchParams({state:u.searchParams.get('state'),code:'auth-code'});const choices=await o.callback('facebook',p,'session');assert.equal(choices[0].id,'p');assert.ok(!JSON.stringify(choices).includes('page-token'));assert.equal(calls.length,4);
 assert.equal(o.publicConfig().facebook.developerToken,false);assert.equal(o.publicConfig().facebook.configured,true);
});

test('OAuth diagnostics identify the failed Meta request without leaking a token or provider description',async()=>{
 const env=parseEnv(configureFacebookOAuth('',{appId:'123456789',secret:'privateAppSecret1234567890',configurationId:'987654321',accepted:true})),c=configFromEnv(env);
 const v={set(){assert.fail('failed OAuth cannot overwrite existing account');},get(){return null}};
 const fail=Response.json({error:{code:190,error_subcode:460,message:'private access token and authorization code must not appear'}},{status:400});
 const o=new OAuth(c,v,{fetcher:async()=>fail});
 const u=new URL(o.begin('facebook','session'));
 const p=new URLSearchParams({state:u.searchParams.get('state'),code:'secret-auth-code'});
 await assert.rejects(o.callback('facebook',p,'session'),e=>{assert.deepEqual(oauthDiagnostic(e),{stage:'meta-code',status:'400',code:'190',subcode:'460',reason:'auth-code'});assert.doesNotMatch(e.message,/secret-auth-code|private access token/);return true;});
 const consent=new URLSearchParams({state:new URL(o.begin('facebook','session')).searchParams.get('state'),error:'access_denied',error_code:'200',error_description:'private secret',error_subcode:'not-a-number'});
 await assert.rejects(o.callback('facebook',consent,'session'),e=>{assert.deepEqual(oauthDiagnostic(e),{stage:'consent',code:'200'});return true;});
 assert.deepEqual(oauthDiagnostic(Error('sensitive content')),{stage:'identity'});
});

test('local test verifies app credentials server-side and isolates OAuth version from Page publishing version',async()=>{
 const env=parseEnv(configureFacebookOAuth('',{appId:'123456789',secret:'privateAppSecret1234567890',configurationId:'987654321',accepted:true}));
 const c=configFromEnv({...env,FACEBOOK_OAUTH_VERSION:'v27.0',META_GRAPH_VERSION:'v24.0'}),calls=[];
 const o=new OAuth(c,{get(){return null}},{fetcher:async(url)=>{calls.push(new URL(url));return Response.json({access_token:'private-app-token'});}});
 assert.equal(await o.verifyFacebookApp(),undefined);assert.equal(calls.length,1);assert.equal(calls[0].pathname,'/v27.0/oauth/access_token');assert.equal(calls[0].searchParams.get('grant_type'),'client_credentials');
 const u=new URL(o.begin('facebook','session'));assert.equal(u.pathname,'/v27.0/dialog/oauth');assert.equal(c.providers.facebook.graphVersion,'v24.0');assert.equal(u.searchParams.has('client_secret'),false);assert.doesNotMatch(JSON.stringify(o.publicConfig()),/private-app-token|privateAppSecret/);
 const bad=new OAuth(c,{get(){return null}},{fetcher:async()=>Response.json({error:{code:1,message:'An unknown error occurred',fbtrace_id:'MetaTrace123'}},{status:400})});
 await assert.rejects(bad.verifyFacebookApp(),e=>{assert.deepEqual(oauthDiagnostic(e),{stage:'meta-app-check',status:'400',code:'1',reason:'temporary',trace:'MetaTrace123'});return true;});
});

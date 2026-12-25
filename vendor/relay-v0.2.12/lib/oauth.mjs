import {randomBytes,createHash} from 'node:crypto';
import {publicAccount} from './vault.mjs';
const channels=['linkedin','instagram','tiktok','facebook','youtube'];
const YT_UPLOAD='https://www.googleapis.com/auth/youtube.upload', YT_READ='https://www.googleapis.com/auth/youtube.readonly';
const reqScopes={
 linkedin:['openid','profile','w_member_social'],
 instagram:['instagram_business_basic','instagram_business_content_publish'],
 tiktok:['user.info.basic','video.publish'],
 facebook:['pages_show_list','pages_read_engagement','pages_manage_posts'],
 youtube:[YT_UPLOAD,YT_READ]
};
const igFacebookScopes=['instagram_basic','instagram_content_publish','pages_show_list','pages_read_engagement'];
const endpoints={
 linkedin:['https://www.linkedin.com/oauth/v2/authorization','https://www.linkedin.com/oauth/v2/accessToken'],
 instagram:['https://www.instagram.com/oauth/authorize','https://api.instagram.com/oauth/access_token'],
 tiktok:['https://www.tiktok.com/v2/auth/authorize/','https://open.tiktokapis.com/v2/oauth/token/'],
 facebook:['https://www.facebook.com','https://graph.facebook.com'],
 youtube:['https://accounts.google.com/o/oauth2/v2/auth','https://oauth2.googleapis.com/token']
};
function required(v,label){if(typeof v!=='string'||!v.trim())throw Error(label+' missing.');return v;}
function origin(value,local=false){
 const u=new URL(value);if(u.pathname!=='/'||u.search||u.hash||u.username||u.password||!(u.protocol==='https:'||(local&&u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname))))throw Error('Use an origin without a path, query or fragment (HTTPS for public routes).');return u.origin;
}
export function configFromEnv(env=process.env){
 const localTest=env.HUB_LOCAL_TEST==='1';
 const localOrigin=origin(env.HUB_LOCAL_ORIGIN||'http://127.0.0.1:'+(env.PORT||4317),true);
 if(!['localhost','127.0.0.1'].includes(new URL(localOrigin).hostname))throw Error('Local UI must stay on loopback.');
 const callbackOrigin=env.HUB_CALLBACK_ORIGIN?origin(env.HUB_CALLBACK_ORIGIN):localOrigin;
 const mediaOrigin=env.HUB_MEDIA_ORIGIN?origin(env.HUB_MEDIA_ORIGIN):null;
 if(localTest&&(callbackOrigin!==localOrigin||mediaOrigin||env.HUB_GATEWAY_PORT))throw Error('Local test mode must not expose a public gateway or media origin.');
 const graphVersion=env.META_GRAPH_VERSION||'v24.0',facebookOAuthVersion=env.FACEBOOK_OAUTH_VERSION||graphVersion,linkedinVersion=env.LINKEDIN_VERSION||'202610';
 if(!/^v\d+\.\d+$/.test(graphVersion)||!/^v\d+\.\d+$/.test(facebookOAuthVersion)||!/^\d{6}$/.test(linkedinVersion))throw Error('Invalid provider API version.');
 const providers={};
 for(const channel of channels){
  const key=channel.toUpperCase(),clientId=env[key+'_CLIENT_ID'],secret=env[key+'_CLIENT_SECRET'];
  const redirect=callbackOrigin+'/oauth/callback/'+channel;
  const instagramLogin=channel==='instagram'?(env.INSTAGRAM_LOGIN_MODE||'instagram'):null;
  if(instagramLogin&&!['instagram','facebook'].includes(instagramLogin))throw Error('Invalid Instagram login mode.');
  const viaFacebook=channel==='facebook'||instagramLogin==='facebook';
  const scopes=[...(instagramLogin==='facebook'?igFacebookScopes:reqScopes[channel])];
  if(channel==='linkedin'&&env.LINKEDIN_ORGANIZATIONS==='1')scopes.push('w_organization_social','rw_organization_admin');
  const desktop=channel==='tiktok'&&localTest;
  // An explicit, test-only localhost exception is used only after the app
  // owner confirms the unpublished Meta developer app allows this URI.
  const metaLocal=viaFacebook&&localTest&&env[channel==='facebook'?'FACEBOOK_LOCAL_OAUTH':'INSTAGRAM_LOCAL_OAUTH']==='1'&&new URL(localOrigin).protocol==='http:'&&new URL(localOrigin).hostname==='localhost';
  const businessConfigId=channel==='facebook'?env.FACEBOOK_CONFIG_ID||null:instagramLogin==='facebook'?env.INSTAGRAM_FACEBOOK_CONFIG_ID||null:null;
  if(businessConfigId&&!/^\d{3,30}$/.test(businessConfigId))throw Error('Facebook Login for Business configuration ID must be numeric.');
  const configured=!!(clientId&&secret&&(instagramLogin!=='facebook'||businessConfigId)), needsHttps=['tiktok','instagram','facebook'].includes(channel)&&!redirect.startsWith('https:')&&!desktop&&!metaLocal;
  providers[channel]={channel,clientId,secret,redirect,scopes,desktop,metaLocal,businessConfigId,viaFacebook,instagramLogin,developerToken:localTest&&channel==='facebook',configured:configured&&!needsHttps,reason:!configured?'Configure the developer app credentials.':needsHttps?'Configure an HTTPS OAuth callback origin.':null,graphVersion,facebookOAuthVersion,linkedinVersion,orgs:channel==='linkedin'&&env.LINKEDIN_ORGANIZATIONS==='1'};
 }
 return {localOrigin,callbackOrigin,mediaOrigin,providers,localTest,livePublish:env.HUB_LIVE_PUBLISH==='1',graphVersion,linkedinVersion};
}
const split=s=>String(s||'').split(/[, ]+/).filter(Boolean);
const tokenFields=(t,old={})=>({token:required(t.access_token,'Access token'),refreshToken:t.refresh_token||old.refreshToken||null,expiresAt: Number(t.expires_in)>0?Date.now()+Number(t.expires_in)*1000:null,scopes:t.scope?split(t.scope):old.scopes||[]});
function granted(token,scopes){if(token.scopes.length&&scopes.some(s=>!token.scopes.includes(s)))throw Error('Provider did not grant all requested publishing scopes. Reconnect and review permissions.');}
const numeric=v=>/^\d{1,9}$/.test(String(v??''))?String(v):null;
const failureStages=new Set(['state','consent','code','exchange','meta-app-check','meta-code','meta-long-token','meta-permissions','meta-pages','meta-missing-scopes','no-destinations','identity']);
const traceId=v=>/^[A-Za-z0-9_-]{8,64}$/.test(String(v??''))?String(v):null;
function metaReason(message){
 const s=typeof message==='string'?message:'';
 if(/(?:invalid|incorrect|wrong|mismatch).{0,32}(?:app|client)[ _-]?secret|(?:app|client)[ _-]?secret.{0,32}(?:invalid|incorrect|wrong|mismatch|not match)/i.test(s))return 'secret';
 if(/redirect[ _-]?uri|redirect url/i.test(s))return 'redirect';
 if(/code.{0,50}(?:already been used|previously used|expired)/i.test(s))return 'used-code';
 if(/invalid (?:app|client)[ _-]?id|application id/i.test(s))return 'app-id';
 if(/verification code|authorization code/i.test(s))return 'auth-code';
 if(/system user|user access token|token type/i.test(s))return 'token-type';
 if(/temporar|unknown error|unexpected error|try again later/i.test(s))return 'temporary';
 if(/permission|not authorized|not allowed/i.test(s))return 'permission';
 return null;
}
// LinkedIn returns symbolic OAuth errors before a token exchange takes place.
// Categorize them rather than exposing untrusted error_description text.
function linkedinConsentReason(query){
 const code=query.get('error')||query.get('error_code')||'';
 const desc=query.get('error_description')||'';
 if(['unauthorized_scope_error','invalid_scope','unauthorized_scope','insufficient_scope'].includes(code)||/scope.{0,120}(not authorized|unauthorized|not permitted|invalid|not available)|(?:unauthorized|invalid|missing) scope/i.test(desc))return 'linkedin-scopes';
 if(['redirect_uri_mismatch','invalid_redirect_uri'].includes(code)||/redirect[ _-]?uri|redirect url/i.test(desc))return 'linkedin-redirect';
 if(['invalid_client','unauthorized_client','invalid_client_id'].includes(code)||/invalid (?:client|application)[ _-]?id/i.test(desc))return 'linkedin-client';
 if(['user_cancelled_login','user_cancelled_authorize','access_denied'].includes(code))return 'linkedin-denied';
 if(['server_error','temporarily_unavailable'].includes(code))return 'linkedin-temporary';
 if(code==='invalid_request')return 'linkedin-request';
 return 'linkedin-unknown';
}
class OAuthFailure extends Error{
 constructor(stage,{status,code,subcode,reason,trace}={}){super(({state:'Invalid or expired OAuth state. Start a new connection.',consent:'Authorization denied or canceled.','meta-missing-scopes':'Facebook publishing permissions were not fully granted.','no-destinations':'No eligible destination accounts found.'})[stage]||'Authorization failed at '+stage+'.');this.stage=stage;this.status=numeric(status);this.code=numeric(code);this.subcode=numeric(subcode);this.reason=reason;this.trace=traceId(trace);}
}
class ProviderFailure extends Error{
 constructor(status,error){super('Provider authorization or identity request failed (HTTP '+status+'). Check permissions or reconnect.');this.status=numeric(status);this.code=numeric(error?.code);this.subcode=numeric(error?.error_subcode);this.reason=metaReason(error?.message);this.trace=traceId(error?.fbtrace_id);}
}
async function atStage(stage,fn){try{return await fn()}catch(e){if(e instanceof OAuthFailure)throw e;throw new OAuthFailure(stage,e instanceof ProviderFailure?e:{});}}
// No raw provider messages, URLs, codes from the OAuth redirect, or credentials.
export function oauthDiagnostic(e){return {stage:e instanceof OAuthFailure&&failureStages.has(e.stage)?e.stage:'identity',...(e instanceof OAuthFailure&&e.status?{status:e.status}:{}),...(e instanceof OAuthFailure&&e.code?{code:e.code}:{}),...(e instanceof OAuthFailure&&e.subcode?{subcode:e.subcode}:{}),...(e instanceof OAuthFailure&&e.reason?{reason:e.reason}:{}),...(e instanceof OAuthFailure&&e.trace?{trace:e.trace}:{})};}
export class OAuth {
 constructor(config,vault,{fetcher=fetch,clock=()=>Date.now()}={}){this.config=config;this.vault=vault;this.fetcher=fetcher;this.clock=clock;this.pending=new Map();this.candidates=new Map();this.refreshing=new Map();}
 provider(id){const c=this.config.providers[id];if(!c?.configured)throw Error(c?.reason||'Unknown provider.');return c;}
 publicConfig(){return Object.fromEntries(channels.map(id=>{const c=this.config.providers[id];if(!this.config.localTest)return [id,{configured:c.configured,reason:c.configured?null:'Connection unavailable.'}];return [id,{configured:c.configured,reason:c.developerToken&&!c.configured?'Developer test token only.':c.reason,redirect:c.developerToken&&!c.configured?null:c.redirect,scopes:c.scopes,desktop:c.desktop,developerToken:c.developerToken&&!c.configured}]}))}
 prune(){const now=this.clock();for(const [k,v] of this.pending)if(v.expires<=now)this.pending.delete(k);for(const [k,v] of this.candidates)if(v.expires<=now)this.candidates.delete(k);}
 begin(id,session){
  const c=this.provider(id);this.prune();for(const [k,v] of this.pending)if(v.id===id&&v.session===session)this.pending.delete(k);
  if(this.pending.size>=30)throw Error('Too many pending authorizations.');
  const state=randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url');
  this.pending.set(state,{id,session,verifier,expires:this.clock()+10*60*1000});
  const u=new URL(c.viaFacebook?endpoints.facebook[0]+'/'+c.facebookOAuthVersion+'/dialog/oauth':endpoints[id][0]);
  const params={response_type:'code',redirect_uri:c.redirect,state,scope:c.scopes.join(['instagram','tiktok','facebook'].includes(id)?',':' '),[id==='tiktok'?'client_key':'client_id']:c.clientId};
  if(c.businessConfigId){delete params.scope;params.config_id=c.businessConfigId;params.override_default_response_type='true';}
  if(id==='youtube')Object.assign(params,{access_type:'offline',prompt:'consent',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
  if(c.desktop)Object.assign(params,{code_challenge:createHash('sha256').update(verifier).digest('hex'),code_challenge_method:'S256'});
  if(id==='instagram'&&!c.viaFacebook)Object.assign(params,{enable_fb_login:'0',force_authentication:'1'});
  for(const [k,v] of Object.entries(params))u.searchParams.set(k,v);
  return u.href;
 }
 async getJson(url,opts={}){
  const r=await this.fetcher(url,{...opts,redirect:'error',signal:AbortSignal.timeout(25000)});
  let data;try{data=await r.json()}catch{throw Error('Invalid OAuth provider response.');}
  if(!r.ok||(data.error&&(typeof data.error!=='object'||data.error.code!=='ok')))throw new ProviderFailure(r.status,data.error);
  return data;
 }
 form(url,params){return this.getJson(url,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(params).toString()});}
 bearer(url,token,extra={}){return this.getJson(url,{headers:{Authorization:'Bearer '+token,...extra}});}
 graph(c,resource,params={},version=c.graphVersion){const u=new URL('https://graph.facebook.com/'+version+'/'+resource);for(const [k,v] of Object.entries(params))u.searchParams.set(k,v);return u.href;}
 async verifyFacebookApp(id='facebook'){
  const c=this.provider(id);
  if(!c.metaLocal)return;
  // This is a test-only server-side credential check. The returned app token is discarded, never stored or shown.
  return atStage('meta-app-check',async()=>{const t=await this.getJson(this.graph(c,'oauth/access_token',{client_id:c.clientId,client_secret:c.secret,grant_type:'client_credentials'},c.facebookOAuthVersion));required(t.access_token,'App token');});
 }
 async exchange(c,code,verifier){
  if(c.viaFacebook){
    const short=await atStage('meta-code',()=>this.getJson(this.graph(c,'oauth/access_token',{client_id:c.clientId,client_secret:c.secret,redirect_uri:c.redirect,code},c.facebookOAuthVersion)));
    return atStage('meta-long-token',()=>this.getJson(this.graph(c,'oauth/access_token',{grant_type:'fb_exchange_token',client_id:c.clientId,client_secret:c.secret,fb_exchange_token:required(short.access_token,'Short token')},c.facebookOAuthVersion)));
  }
  const params={grant_type:'authorization_code',code,redirect_uri:c.redirect,[c.channel==='tiktok'?'client_key':'client_id']:c.clientId,client_secret:c.secret};
  if(c.channel==='youtube'||c.desktop)params.code_verifier=verifier;
  const t=c.channel==='instagram'?await this.getJson(endpoints.instagram[1],{method:'POST',body:Object.entries(params).reduce((f,[k,v])=>(f.set(k,v),f),new FormData())}):await this.form(endpoints[c.channel][1],params);
  if(c.channel==='instagram'){
    const u=new URL('https://graph.instagram.com/access_token');u.search=new URLSearchParams({grant_type:'ig_exchange_token',client_secret:c.secret,access_token:required(t.access_token,'Short token')});
    const long=await this.getJson(u.href);return {...long,user_id:t.user_id,scope:t.permissions?.join?.(',')||t.scope};
  }
  return t;
 }
 async discover(c,t){
  const token=tokenFields(t), candidates=[];
  if(c.channel==='linkedin'){
    granted(token,c.scopes);
    const p=await this.bearer('https://api.linkedin.com/v2/userinfo',token.token);
    const sub=required(p.sub,'LinkedIn member ID');
    candidates.push({...token,id:sub,name:required(p.name||p.given_name,'LinkedIn name'),kind:'Member',author:'urn:li:person:'+sub,version:c.linkedinVersion,imageRead:false});
    if(c.orgs){
      const h={'Linkedin-Version':c.linkedinVersion,'X-Restli-Protocol-Version':'2.0.0'};
      const roles=await this.bearer('https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=100',token.token,h);
      for(const acl of roles.elements||[]){
        const urn=acl.organization;
        if(acl.state!=='APPROVED'||!['ADMINISTRATOR','CONTENT_ADMIN'].includes(acl.role)||!/^urn:li:organization:\d+$/.test(urn||'')||candidates.some(a=>a.author===urn))continue;
        const id=urn.split(':').at(-1),org=await this.bearer('https://api.linkedin.com/rest/organizations/'+id,token.token,h);
        candidates.push({...token,id:urn,name:required(org.localizedName,'LinkedIn organization name'),kind:'Company Page',author:urn,version:c.linkedinVersion,imageRead:true});
      }
    }
  }else if(c.channel==='facebook'){
    const permissions=await atStage('meta-permissions',()=>this.bearer(this.graph(c,'me/permissions'),token.token));
    const scopes=(permissions.data||[]).filter(p=>p.status==='granted').map(p=>p.permission);
    if(c.scopes.some(s=>!scopes.includes(s)))throw new OAuthFailure('meta-missing-scopes');
    const pages=await atStage('meta-pages',()=>this.bearer(this.graph(c,'me/accounts',{fields:'id,name,access_token,tasks',limit:'100'}),token.token));
    for(const page of pages.data||[]){
      if(!page.access_token||!page.tasks?.some(s=>['CREATE_CONTENT','MANAGE','PROFILE_PLUS_CREATE_CONTENT','PROFILE_PLUS_FULL_CONTROL'].includes(s)))continue;
      candidates.push({id:required(page.id,'Page ID'),name:required(page.name,'Page name'),kind:'Business Page',token:page.access_token,refreshToken:null,expiresAt:null,scopes,graphVersion:c.graphVersion});
    }
  }else if(c.channel==='instagram'&&c.viaFacebook){
    const permissions=await atStage('meta-permissions',()=>this.bearer(this.graph(c,'me/permissions'),token.token));
    const scopes=(permissions.data||[]).filter(p=>p.status==='granted').map(p=>p.permission);
    if(c.scopes.some(s=>!scopes.includes(s)))throw new OAuthFailure('meta-missing-scopes');
    const pages=await atStage('meta-pages',()=>this.bearer(this.graph(c,'me/accounts',{fields:'id,name,access_token,tasks,instagram_business_account{id,username}',limit:'100'}),token.token));
    for(const page of pages.data||[]){
      const ig=page.instagram_business_account;
      if(!ig?.id||!page.access_token||!page.tasks?.some(s=>['CREATE_CONTENT','MANAGE','PROFILE_PLUS_CREATE_CONTENT','PROFILE_PLUS_FULL_CONTROL'].includes(s))||candidates.some(a=>a.id===String(ig.id)))continue;
      const profile=ig.username?ig:await this.bearer(this.graph(c,encodeURIComponent(String(ig.id)),{fields:'id,username'}),page.access_token);
      candidates.push({id:String(ig.id),name:'@'+required(profile.username,'Instagram username'),kind:'Professional account',token:page.access_token,refreshToken:null,expiresAt:null,scopes,graphVersion:c.graphVersion,loginMode:'facebook'});
    }
  }else if(c.channel==='instagram'){
    granted(token,c.scopes);
    const u='https://graph.instagram.com/'+c.graphVersion+'/me?fields=user_id,username';
    const p=await this.bearer(u,token.token);
    const id=String(p.user_id||p.id||t.user_id||'');required(id,'Instagram professional ID');
    candidates.push({...token,id,name:'@'+required(p.username,'Instagram username'),kind:'Professional account',graphVersion:c.graphVersion});
  }else if(c.channel==='tiktok'){
    granted(token,c.scopes);
    const r=await this.bearer('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name',token.token),p=r.data?.user;
    const id=required(p?.open_id,'TikTok open ID');if(t.open_id&&t.open_id!==id)throw Error('Token identity mismatch.');
    candidates.push({...token,id,name:required(p.display_name,'TikTok display name'),kind:'Creator profile'});
  }else if(c.channel==='youtube'){
    granted(token,c.scopes);
    const r=await this.bearer('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true&maxResults=50',token.token);
    // A token must unambiguously resolve one upload destination; do not offer a fake channel selector.
    if(r.items?.length!==1)throw Error('Select exactly one YouTube channel during Google authorization and reconnect.');
    const p=r.items[0];candidates.push({...token,id:required(p.id,'Channel ID'),name:required(p.snippet?.title,'YouTube channel title'),kind:'Channel'});
  }
  if(!candidates.length)throw new OAuthFailure('no-destinations');
  return candidates;
 }
 async callback(id,query,session){
  this.prune();const state=query.get('state'),entry=this.pending.get(state);
  if(!entry||entry.id!==id||(session&&entry.session!==session))throw new OAuthFailure('state');
  this.pending.delete(state);
  if(query.get('error')||query.get('error_code'))throw new OAuthFailure('consent',{code:query.get('error_code'),subcode:query.get('error_subcode'),reason:id==='linkedin'?linkedinConsentReason(query):null});
  const c=this.provider(id),code=query.get('code');if(!code)throw new OAuthFailure('code');
  const t=await atStage('exchange',()=>this.exchange(c,code,entry.verifier)),records=await atStage('identity',()=>this.discover(c,t));
  this.candidates.set(id,{session:entry.session,records,expires:this.clock()+10*60*1000});
  return records.map(publicAccount);
 }
 async facebookDeveloperToken(value,session){
  if(!this.config.localTest||!session||!this.config.providers.facebook.developerToken)throw Error('Developer token connection is available only in isolated local test mode.');
  const token=typeof value==='string'?value.trim():'';
  if(!token||token.length>8192||/[\s\x00-\x1f]/.test(token))throw Error('Paste a valid Facebook USER access token from Meta Graph API Explorer.');
  this.prune();
  // Discover real authorized Pages and required publishing permissions via Meta.
  // This tests the actual publishing API, not Relay's redirect OAuth flow.
  const records=await this.discover(this.config.providers.facebook,{access_token:token});
  const expires=this.clock()+30*60*1000;
  for(const record of records){record.credentialSource='developer-token';record.expiresAt=expires;}
  this.candidates.set('facebook',{session,records,expires:this.clock()+10*60*1000});
  return records.map(publicAccount);
 }
 choices(session){this.prune();return Object.fromEntries([...this.candidates].filter(([,v])=>v.session===session).map(([k,v])=>[k,v.records.map(publicAccount)]))}
 choose(id,accountId,session){
  this.prune();const c=this.candidates.get(id);if(!c||c.session!==session)throw Error('Authorization has expired. Reconnect.');
  const record=c.records.find(r=>r.id===accountId);if(!record)throw Error('Account was not authorized.');
  this.vault.set(id,record);this.candidates.delete(id);return publicAccount(record);
 }
 disconnect(id){this.candidates.delete(id);for(const [k,v] of this.pending)if(v.id===id)this.pending.delete(k);this.vault.delete(id);}
 async credential(id,expectedId){
  const get=()=>{const r=this.vault.get(id);if(!r||r.id!==expectedId)throw Error('Destination changed or disconnected. Review the account again.');return r;};
  const r=get();if(!r.expiresAt||r.expiresAt>Date.now()+120000)return r;
  if(r.credentialSource==='developer-token')throw Error('Development test token expired. Generate a fresh user token and reconnect.');
  if(this.refreshing.has(id)){await this.refreshing.get(id);return get();}
  const task=this.refresh(id,r).finally(()=>this.refreshing.delete(id));this.refreshing.set(id,task);await task;return get();
 }
 async refresh(id,r){
  const c=this.provider(id);let t;
  if(id==='instagram'){
    const u=new URL('https://graph.instagram.com/refresh_access_token');u.search=new URLSearchParams({grant_type:'ig_refresh_token',access_token:r.token});
    if(r.expiresAt<=Date.now())throw Error('Instagram token expired. Reconnect.');
    t=await this.getJson(u.href);
  }else if(r.refreshToken&&['linkedin','tiktok','youtube'].includes(id)){
    t=await this.form(endpoints[id][1],{grant_type:'refresh_token',refresh_token:r.refreshToken,[id==='tiktok'?'client_key':'client_id']:c.clientId,client_secret:c.secret});
  }else throw Error('Account authorization expired. Reconnect.');
  const updated={...r,...tokenFields(t,r)};granted(updated,c.scopes);
  const current=this.vault.get(id);if(!current||current.id!==r.id||current.token!==r.token)throw Error('Connection changed during refresh.');
  this.vault.set(id,updated);
 }
}


import {createServer} from 'node:http';
import {readFileSync,writeFileSync,renameSync,mkdirSync,existsSync,createReadStream,statSync} from 'node:fs';
import {join,dirname,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,randomBytes,timingSafeEqual} from 'node:crypto';
import {Hub} from './lib/hub.mjs';
import {LiveHub} from './lib/live-hub.mjs';
import {Vault} from './lib/vault.mjs';
import {OAuth,configFromEnv,oauthDiagnostic} from './lib/oauth.mjs';
import {mediaBridge,mp4Duration} from './lib/media.mjs'; import {identifyUpload} from './lib/media-types.mjs';
import {createProviders} from './lib/providers.mjs';
import {CHANNELS,youtubeSettingsErrors} from './public/model.mjs';
import {publicGateway} from './lib/public-gateway.mjs';
import {saveLocalProvider} from './lib/local-provider-setup.mjs';

const root=dirname(fileURLToPath(import.meta.url)), live=process.env.HUB_MODE==='live';
const buildVersion=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
if(process.env.HUB_MODE&&!['simulation','live'].includes(process.env.HUB_MODE))throw Error('HUB_MODE must be simulation or live.');
const localTest=live&&process.env.HUB_LOCAL_TEST==='1';
const dataDir=process.env.HUB_DATA_DIR||join(root,live?(localTest?'data-local-test':'data-live'):'data'),assetDir=join(dataDir,'assets');
mkdirSync(assetDir,{recursive:true});
const store=join(dataDir,'state.json'),mode=live?'live':'simulation';
let state=existsSync(store)?JSON.parse(readFileSync(store,'utf8')):{accounts:{},draft:null,batches:[],assets:{},mode};
if(state.mode&&state.mode!==mode)throw Error('Use separate HUB_DATA_DIR directories for live and demo modes.');
if(state.batches.some(b=>b.mode!==mode))throw Error('Mixed live/simulation job store refused.');
state.mode=mode;
function save(){writeFileSync(store+'.tmp',JSON.stringify(state,null,2),{mode:0o600});renameSync(store+'.tmp',store)}
const config=configFromEnv(),vault=live?new Vault(join(dataDir,'vault.enc.json'),process.env.HUB_VAULT_KEY):null;
const oauth=live?new OAuth(config,vault):null,bridge=live?mediaBridge(config.mediaOrigin,process.env.HUB_VAULT_KEY):null;
if(live)state.accounts=vault.public();
const hub=live?new LiveHub(state,save,oauth,{config,bridge,loadAsset:id=>{if(!state.assets[id])throw Error('Asset no longer available.');return readFileSync(join(assetDir,id));}}):new Hub(state,save);
const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.mjs':'text/javascript; charset=utf-8'};
const maxFile=100*1024*1024, sessions=new Map(),creatorTickets=new Map();
const port=Number(process.env.PORT||4317);
const localHost=h=>/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(h);
const publicHosts=new Set([config.callbackOrigin,config.mediaOrigin].filter(Boolean).map(o=>new URL(o).host));
const proxySecret=process.env.HUB_PUBLIC_PROXY_KEY; if(live&&(config.callbackOrigin.startsWith('https:')||config.mediaOrigin)&&(!proxySecret||proxySecret.length<32))throw Error('HUB_PUBLIC_PROXY_KEY must contain at least 32 random characters when public routes are configured.');
function proxyValid(req){const v=req.headers['x-relay-proxy-key'];return !!(proxySecret&&proxySecret.length>=32&&typeof v==='string'&&Buffer.byteLength(v)===Buffer.byteLength(proxySecret)&&timingSafeEqual(Buffer.from(v),Buffer.from(proxySecret)));}
const reply=(res,status,body)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body))};
function localSession(req,res,create=false){
 const cookie=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('relaySession='))?.slice(13);
 const now=Date.now();
 for(const [k,v] of sessions)if(v<now)sessions.delete(k);
 if(cookie&&sessions.has(cookie)){sessions.set(cookie,now+12*3600*1000);return cookie;}
 if(!create)return null;
 const id=randomBytes(32).toString('base64url');sessions.set(id,now+12*3600*1000);res.setHeader('Set-Cookie','relaySession='+id+'; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200');return id;
}
function redirect(res,url){res.writeHead(303,{Location:url,'Cache-Control':'no-store'});res.end();}
async function raw(req,max){let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>max)throw Error('Upload exceeds limit.');chunks.push(chunk);}return Buffer.concat(chunks);}
async function json(req){return JSON.parse((await raw(req,256*1024)).toString('utf8')||'{}')}
function clean(d){
 if(!d||typeof d!=='object'||typeof d.caption!=='string'||d.caption.length>64000)throw Error('Invalid draft.');
 const out={caption:d.caption,variants:{}};
 for(const id of Object.keys(CHANNELS)){
  const v=d.variants?.[id];if(!v)continue;
  if(typeof v!=='object'||(v.caption!==undefined&&(typeof v.caption!=='string'||v.caption.length>64000)))throw Error('Invalid variant.');
  const r={};if(v.caption!==undefined)r.caption=v.caption;
  if(id==='linkedin'&&v.title!==undefined){if(typeof v.title!=='string'||v.title.length>100)throw Error('LinkedIn video title must be 100 characters or fewer.');r.title=v.title;}
  if(id==='youtube'){
   if(typeof v.title==='string')r.title=v.title;if(typeof v.privacy==='string')r.privacy=v.privacy;
   if(typeof v.madeForKids==='boolean')r.madeForKids=v.madeForKids;r.synthetic=v.synthetic===true;
   for(const key of ['tags','category','language','license','paidPromotion','embeddable','notifySubscribers'])if(v[key]!==undefined)r[key]=v[key];
   if(v.thumbnail!==undefined){
    const a=state.assets[v.thumbnail?.id];if(!a)throw Error('Upload a YouTube thumbnail first.');r.thumbnail=a;
   }
   const errors=youtubeSettingsErrors(r);if(errors.length)throw Error(errors.join(' '));
  }
  if(id==='tiktok'){
   if(typeof v.privacy==='string')r.privacy=v.privacy;
   if(v.disclosure&&typeof v.disclosure==='object')r.disclosure={own:v.disclosure.own===true,paid:v.disclosure.paid===true,ai:v.disclosure.ai===true,confirmed:v.disclosure.confirmed===true};
   for(const key of ['allowComment','allowDuet','allowStitch'])r[key]=v[key]===true;
  }
  out.variants[id]=r;
 }
 if(d.asset){const a=state.assets[d.asset.id];if(!a)throw Error('Upload media first.');out.asset=a;}
 return out;
}
function streamAsset(req,res,a,publicMedia=false){
 const file=join(assetDir,a.id),size=statSync(file).size;
 res.setHeader('Content-Type',a.mime);res.setHeader('Accept-Ranges','bytes');res.setHeader('Cache-Control',publicMedia?'private, no-store':'no-cache');
 const match=req.headers.range&&/^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
 if(match){const start=Number(match[1]),end=match[2]?Math.min(size-1,Number(match[2])):size-1;if(start>end||start>=size){res.writeHead(416,{'Content-Range':'bytes */'+size});return res.end();}res.writeHead(206,{'Content-Range':'bytes '+start+'-'+end+'/'+size,'Content-Length':end-start+1});return req.method==='HEAD'?res.end():createReadStream(file,{start,end}).pipe(res);}
 res.writeHead(200,{'Content-Length':size});return req.method==='HEAD'?res.end():createReadStream(file).pipe(res);
}
function consumeTikTokTicket(body,draft,session){
 const ticket=creatorTickets.get(body.tiktokTicket),v=draft.variants.tiktok;
 if(!ticket||ticket.session!==session||ticket.expires<=Date.now()||ticket.account!==state.accounts.tiktok?.id)throw Error('Review refreshed TikTok creator settings before publication.');
 if(!ticket.info.privacyOptions.includes(v?.privacy)||!v.disclosure?.confirmed||body.tiktokConsent!==true)throw Error('Confirm TikTok privacy, disclosures and publishing consent.');
 if(draft.asset?.kind==='video'&&(!Number.isFinite(ticket.info.maxDuration)||draft.asset.duration>ticket.info.maxDuration||!Number.isFinite(draft.asset.duration)))throw Error('Video exceeds the creator limit or its duration is unreadable.'); v.confirmedCreator=ticket.info.username;v.consent=true;
 if(ticket.info.commentDisabled)v.allowComment=false;if(ticket.info.duetDisabled)v.allowDuet=false;if(ticket.info.stitchDisabled)v.allowStitch=false;
 return ticket;
}
const server=createServer(async(req,res)=>{
 res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
 res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
 try{
  const host=req.headers.host||'',isLocal=localHost(host),publicRoute=live&&!isLocal&&publicHosts.has(host)&&proxyValid(req);
  if(!isLocal&&!publicRoute)return reply(res,403,{error:'Restricted to local UI or configured public callback/media routes.'});
  const url=new URL(req.url,'http://'+host),p=url.pathname,callback=/^\/oauth\/callback\/(linkedin|instagram|tiktok|facebook|youtube)$/.exec(p);
  if(live&&localTest&&isLocal&&req.method==='GET'&&p==='/'&&host!==new URL(config.localOrigin).host)return redirect(res,config.localOrigin+'/');
  if(callback&&live&&req.method==='GET'){
    if(publicRoute&&new URL(config.callbackOrigin).host!==host)return reply(res,403,{error:'Callback host mismatch'});
    if(isLocal&&new URL(config.callbackOrigin).host!==host)return reply(res,403,{error:'Callback host mismatch'});
    const session=isLocal?localSession(req,res):null;if(isLocal&&!session)return reply(res,403,{error:'OAuth browser session missing. Restart connection.'});
    try{await oauth.callback(callback[1],url.searchParams,session);return redirect(res,config.localOrigin+'/?oauth=ready&provider='+callback[1]);}
    catch(e){const info=oauthDiagnostic(e);console.error('OAuth failed:',callback[1],JSON.stringify(info));return redirect(res,config.localOrigin+'/?'+new URLSearchParams({oauth:'failed',provider:callback[1],...(localTest?info:{})}));}
  }
  if(publicRoute&&['GET','HEAD'].includes(req.method)&&p.startsWith('/media/')&&new URL(config.mediaOrigin||'https://invalid.invalid').host===host){
    const a=bridge?.resolve(p,state.assets);if(!a)return reply(res,404,{error:'Media link invalid or expired.'});return streamAsset(req,res,a,true);
  }
  if(!isLocal)return reply(res,403,{error:'Public routes cannot access the application.'});
  if(req.method!=='GET'&&req.method!=='HEAD'&&(req.headers['x-hub-request']!=='local'||(req.headers.origin&&req.headers.origin!=='http://'+host)))return reply(res,403,{error:'Cross-origin request blocked'});
  const session=live?localSession(req,res,req.method==='GET'&&(p==='/'||p==='/api/state')):null;
  if(live&&p.startsWith('/api/')&&!session)return reply(res,403,{error:'Open Relay in your local browser first.'});
  if(req.method==='GET'&&p==='/api/state')return reply(res,200,{...state,buildVersion,mode,localTest,channels:CHANNELS,livePublish:live&&config.livePublish,publicMedia:!!bridge,providerConfig:oauth?.publicConfig()||{},choices:oauth?.choices(session)||{}});
  if(req.method==='POST'&&p==='/api/connect'){const {id}=await json(req);return reply(res,200,hub.connect(id));}
  if(req.method==='POST'&&p==='/api/disconnect'){const {id}=await json(req);if(!CHANNELS[id])throw Error('Unknown destination.');hub.disconnect(id);return reply(res,200,{ok:true});}
  if(req.method==='POST'&&p==='/api/test/provider-config'&&localTest){
    if(host!==new URL(config.localOrigin).host)return reply(res,403,{error:'Open Relay at its configured localhost origin.'});
    const input=await json(req);if(!input||!['linkedin','instagram','tiktok','youtube'].includes(input.id))return reply(res,400,{error:'Choose a test provider other than Facebook.'});if(vault.get(input.id))return reply(res,409,{error:'This account is already connected. Developer setup will not overwrite an active connection.'});
    const {id,values,provider}=saveLocalProvider(join(root,'.env'),input,process.env);
    for(const [key,value] of Object.entries(values))process.env[key]=value;
    config.providers[id]=provider;oauth.candidates.delete(id);for(const [key,v] of oauth.pending)if(v.id===id)oauth.pending.delete(key);
    return reply(res,200,{ok:true,provider:oauth.publicConfig()[id]});
  }
  if(req.method==='POST'&&p==='/api/oauth/start'&&live){const {id}=await json(req);if(config.providers[id]?.metaLocal){try{await oauth.verifyFacebookApp(id);}catch(e){const info=oauthDiagnostic(e);console.error('Meta credential check failed:',id,JSON.stringify(info));return reply(res,400,{error:'Meta could not verify the test app credentials.',diagnostic:info});}}return reply(res,200,{url:oauth.begin(id,session)});}
  if(req.method==='POST'&&p==='/api/test/facebook-token'&&localTest){const {token}=await json(req);try{return reply(res,200,{choices:await oauth.facebookDeveloperToken(token,session)});}catch{return reply(res,400,{error:'Meta could not verify a USER token with all required Page publishing permissions and eligible Pages. Generate a fresh token in Graph API Explorer.'});}}
  if(req.method==='POST'&&p==='/api/oauth/select'&&live){const {id,accountId}=await json(req);const account=oauth.choose(id,accountId,session);hub.sync();return reply(res,200,account);}
  if(req.method==='POST'&&p==='/api/tiktok/creator'&&live){
    const account=state.accounts.tiktok;if(!account)throw Error('Connect TikTok first.');
    const credential=await oauth.credential('tiktok',account.id),r=await createProviders({allowLive:true}).creatorInfo(credential);
    if(!r?.creator_username||!Array.isArray(r.privacy_level_options))throw Error('TikTok did not return creator settings.');
    const info={username:r.creator_username,nickname:r.creator_nickname||r.creator_username,privacyOptions:r.privacy_level_options.filter(x=>process.env.TIKTOK_AUDITED==='1'||x==='SELF_ONLY'),commentDisabled:!!r.comment_disabled,duetDisabled:!!r.duet_disabled,stitchDisabled:!!r.stitch_disabled,maxDuration:r.max_video_post_duration_sec};
    for(const [key,t] of creatorTickets)if(t.expires<=Date.now()||t.session===session)creatorTickets.delete(key);
    const ticket=randomBytes(32).toString('base64url');creatorTickets.set(ticket,{session,account:account.id,info,expires:Date.now()+10*60*1000});
    return reply(res,200,{ticket,info});
  }
  if(req.method==='POST'&&p==='/api/asset'){
   const bytes=await raw(req,maxFile),identified=identifyUpload(bytes,req.headers['content-type'],url.searchParams.get('name'));
   const id=randomUUID(),a={id,...identified,url:'/assets/'+id};
   if(a.mime==='video/mp4')a.duration=mp4Duration(bytes);
   const sourceId=url.searchParams.get('derivedFrom'),source=sourceId?state.assets[sourceId]:null;
   if(sourceId&&(!source||source.kind!=='image'||source.derivedFrom||a.mime!=='image/jpeg'))throw Error('A compatible copy must be a JPEG derived from an existing original image.');
   if(source)a.derivedFrom=source.id;
   writeFileSync(join(assetDir,id),bytes,{mode:0o600});state.assets[id]=a;
   if(source){source.jpegCopy={...a};save();return reply(res,201,{asset:a,original:source});}
   save();return reply(res,201,a);
  }
  if(['GET','HEAD'].includes(req.method)&&p.startsWith('/assets/')){
   if(live&&!session)return reply(res,403,{error:'Local session required.'});const a=state.assets[p.slice(8)];if(!a)return reply(res,404,{error:'Not found'});return streamAsset(req,res,a);
  }
  if(req.method==='POST'&&p==='/api/draft'){state.draft=clean(await json(req));state.draftRevision=(state.draftRevision??0)+1;save();return reply(res,200,{...state.draft,draftRevision:state.draftRevision});}
  if(req.method==='POST'&&p==='/api/publish'){
   const b=await json(req),draft=clean(b.draft);if(live&&b.channels?.includes?.('tiktok'))consumeTikTokTicket(b,draft,session);
   const batch=hub.submit(draft,b.channels,{key:b.key,at:b.at,confirmed:b.confirmed===true,confirmLive:b.confirmLive===true,accountIds:b.accountIds,draftRevision:b.draftRevision});
   return reply(res,201,batch);
  }
  if(req.method==='POST'&&p==='/api/check'&&live){const b=await json(req);return reply(res,200,await hub.manualCheck(b.id));}
  if(req.method==='POST'&&p==='/api/retry'){const b=await json(req);return reply(res,200,hub.retry(b.id));}
  if(req.method==='POST'&&p==='/api/cancel'){const b=await json(req);return reply(res,200,hub.cancel(b.id));}
  const staticFiles={'/':'index.html','/app.mjs':'app.mjs','/model.mjs':'model.mjs','/preview.mjs':'preview.mjs','/style.css':'style.css'};
  if(req.method==='GET'&&staticFiles[p]){
   const file=join(root,'public',staticFiles[p]);res.writeHead(200,{'Content-Type':types[extname(file)],'Cache-Control':'no-store'});return res.end(readFileSync(file));
  }
  return reply(res,404,{error:'Not found'});
 }catch(e){if(!res.headersSent)reply(res,400,{error:String(e.message||'Request failed.').slice(0,500)});else res.end();}
});
setInterval(()=>Promise.resolve(hub.tick()).catch(()=>console.error('Queue update failed; inspect local state.')),500).unref();
server.listen(port,'127.0.0.1',()=>console.log('Relay ('+(live?'LIVE MODE'+(config.livePublish?' - real publishing enabled':' - posting disabled'):'SIMULATION ONLY')+'): '+config.localOrigin));
if(live&&process.env.HUB_GATEWAY_PORT){
 const gatewayPort=Number(process.env.HUB_GATEWAY_PORT);
 if(!Number.isInteger(gatewayPort)||gatewayPort<1024||gatewayPort>65535||gatewayPort===port||config.callbackOrigin!==config.mediaOrigin||!config.callbackOrigin.startsWith('https:'))throw Error('Gateway needs a separate port and identical HTTPS callback/media origins.');
 const gateway=publicGateway({host:new URL(config.callbackOrigin).host,upstreamPort:port,proxyKey:proxySecret,localOrigin:config.localOrigin});
 gateway.listen(gatewayPort,'127.0.0.1',()=>console.log('Public gateway: http://127.0.0.1:'+gatewayPort+' (callbacks and signed media only).'));
}



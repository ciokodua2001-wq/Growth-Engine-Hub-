import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process'; import {request} from 'node:http';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {mediaBridge} from '../lib/media.mjs';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
test('live localhost HTTP: session, OAuth start, signed public route, and live send lock',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'relay-live-http-')),port=43219,gatewayPort=43221,base='http://127.0.0.1:'+port;
 const key='c'.repeat(64),proxy='x'.repeat(48),publicOrigin='https://relay.example.test';
 const proc=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,PORT:String(port),HUB_LOCAL_ORIGIN:base,HUB_DATA_DIR:dir,HUB_MODE:'live',HUB_VAULT_KEY:key,HUB_LIVE_PUBLISH:'0',HUB_CALLBACK_ORIGIN:publicOrigin,HUB_MEDIA_ORIGIN:publicOrigin,HUB_PUBLIC_PROXY_KEY:proxy,HUB_GATEWAY_PORT:String(gatewayPort),LINKEDIN_CLIENT_ID:'mock-client',LINKEDIN_CLIENT_SECRET:'mock-client-secret'},stdio:['ignore','pipe','pipe']});
 try{
  await Promise.race([once(proc.stdout,'data'),new Promise((_,rej)=>setTimeout(()=>rej(Error('Server did not start')),5000).unref())]);
  const r=await fetch(base+'/api/state');assert.equal(r.status,200);const cookie=r.headers.get('set-cookie').split(';')[0],state=await r.json();
  assert.equal(state.mode,'live');assert.equal(state.livePublish,false);assert.equal(state.providerConfig.linkedin.configured,true);assert.ok(!JSON.stringify(state).includes('mock-client-secret'));
  const post=async(path,body,authorized=true)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Hub-Request':'local',...(authorized?{Cookie:cookie}:{})},body:JSON.stringify(body)});
  assert.equal((await post('/api/oauth/start',{id:'linkedin'},false)).status,403);
  const auth=await post('/api/oauth/start',{id:'linkedin'});assert.equal(auth.status,200);const url=new URL((await auth.json()).url);assert.equal(url.hostname,'www.linkedin.com');assert.equal(url.searchParams.get('redirect_uri'),publicOrigin+'/oauth/callback/linkedin');assert.ok(!url.href.includes('mock-client-secret'));
  const locked=await post('/api/publish',{draft:{caption:'Never publish'},channels:['linkedin'],confirmed:true,confirmLive:true,key:'lock',accountIds:{linkedin:'x'}});assert.equal(locked.status,400);assert.match((await locked.json()).error,/confirmation/);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2QAAAAASUVORK5CYII=','base64');
  const upload=await fetch(base+'/api/asset?name=test.png',{method:'POST',headers:{'X-Hub-Request':'local','Content-Type':'image/png',Cookie:cookie},body:png});assert.equal(upload.status,201);const a=await upload.json();
  const signed=new URL(mediaBridge(publicOrigin,key).url(a)).pathname;
  const proxyGet=(path,authorized,requestPort=port)=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:requestPort,path,headers:{Host:'relay.example.test',...(authorized?{'X-Relay-Proxy-Key':proxy}:{})}},res=>{
      const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    });req.on('error',reject);req.end();
  });
  // Only the explicitly configured proxy can serve the signed public media path.
  assert.equal((await proxyGet(signed,false)).status,403);
  const served=await proxyGet(signed,true);
  assert.equal(served.status,200);assert.deepEqual(served.body,png);
  assert.equal((await proxyGet('/api/state',true)).status,403);
  const throughGateway=await proxyGet(signed,false,gatewayPort);assert.equal(throughGateway.status,200);assert.deepEqual(throughGateway.body,png);
  assert.equal((await proxyGet('/api/state',true,gatewayPort)).status,404);
  assert.equal((await proxyGet(signed.replace(/\.png$/,'.jpg'),false,gatewayPort)).status,404);
  const callback=await proxyGet('/oauth/callback/linkedin?error=access_denied&state='+encodeURIComponent(url.searchParams.get('state')),false,gatewayPort);assert.equal(callback.status,303);assert.match(callback.headers.location,/oauth=failed/);
  const disk=await readFile(join(dir,'state.json'),'utf8');assert.ok(!disk.includes('mock-client-secret'));assert.equal(JSON.parse(disk).batches.length,0);
 }finally{proc.kill();await once(proc,'exit');await rm(dir,{recursive:true,force:true})}
});


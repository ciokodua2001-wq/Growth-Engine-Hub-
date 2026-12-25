import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import {publicGateway} from '../lib/public-gateway.mjs';

test('dedicated ingress permits only the configured host, OAuth and signed media; isolates private headers and routes',async()=>{
 const host='relay.usegrowthforge.com',proxyKey='p'.repeat(64),seen=[];
 const localOrigin='http://127.0.0.1:4317';
 const upstream=createServer((req,res)=>{
  seen.push({url:req.url,headers:req.headers,method:req.method});
  if(req.url.startsWith('/oauth/')){res.writeHead(303,{Location:localOrigin+'/?oauth=failed&provider=facebook','Set-Cookie':'private=secret'});res.end();}
  else{res.writeHead(206,{'Content-Type':'image/jpeg','Content-Range':'bytes 0-1/2','Content-Length':'2'});res.end('ok');}
 });
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const gateway=publicGateway({host,upstreamPort:upstream.address().port,proxyKey,localOrigin});
 gateway.listen(0,'127.0.0.1');await once(gateway,'listening');
 const send=(path,method='GET',headers={})=>new Promise((resolve,reject)=>{
  const q=request({host:'127.0.0.1',port:gateway.address().port,path,method,headers:{Host:host,...headers}},r=>{const chunks=[];r.on('data',x=>chunks.push(x));r.on('end',()=>resolve({status:r.statusCode,headers:r.headers,body:Buffer.concat(chunks).toString()}));});q.on('error',reject);q.end();
 });
 try{
  for(const path of ['/','/api/state','/api/publish','/assets/123','/oauth/callback/facebook/../api/state','/oauth/callback/%66acebook','/media/private'])assert.equal((await send(path)).status,404);
  assert.equal((await send('/oauth/callback/facebook','POST')).status,404);
  assert.equal((await send('/relay-health','GET',{Host:'wrong.example'})).status,404);
  assert.equal((await send('/relay-health')).status,200);assert.equal(seen.length,0);
  const callback=await send('/oauth/callback/facebook?state=test&error=denied','GET',{Cookie:'private=1',Authorization:'Bearer untrusted','X-Relay-Proxy-Key':'spoof'});
  assert.equal(callback.status,303);assert.equal(callback.headers.location,localOrigin+'/?oauth=failed&provider=facebook');assert.equal(callback.headers['set-cookie'],undefined);
  assert.equal(seen[0].headers.host,host);assert.equal(seen[0].headers['x-relay-proxy-key'],proxyKey);assert.equal(seen[0].headers.cookie,undefined);assert.equal(seen[0].headers.authorization,undefined);
  const path='/media/00000000-0000-4000-8000-000000000000/1900000000/'+'A'.repeat(43)+'.jpg';
  const media=await send(path,'GET',{Range:'bytes=0-1'});assert.equal(media.status,206);assert.equal(media.body,'ok');assert.equal(seen[1].headers.range,'bytes=0-1');
  assert.equal((await send(path+'?extra=1')).status,404);assert.equal(seen.length,2);
 }finally{await new Promise(r=>gateway.close(r));await new Promise(r=>upstream.close(r));}
});

import {createServer,request} from 'node:http';

const callbackPath=/^\/oauth\/callback\/(linkedin|instagram|tiktok|facebook|youtube)$/;
const mediaPath=/^\/media\/[a-f0-9-]{36}\/\d{10}\/[A-Za-z0-9_-]{43}\.[a-z0-9]+$/;
const allowedResponse=['content-type','content-length','content-range','accept-ranges','cache-control'];

// This is the ONLY listener a tunnel/reverse proxy should expose. It never
// forwards browser cookies, incoming proxy credentials or arbitrary routes.
export function publicGateway({host,upstreamPort,proxyKey,localOrigin}){
 if(!host||!proxyKey||proxyKey.length<32||!Number.isInteger(upstreamPort))throw Error('Invalid gateway configuration.');
 const home=new URL(localOrigin);
 const respond=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
 return createServer((req,res)=>{
  if(req.headers.host!==host)return respond(res,404,{error:'Not found'});
  if(req.headers['transfer-encoding']||Number(req.headers['content-length']||0)!==0)return respond(res,400,{error:'Request body not allowed'});
  const target=req.url||'',question=target.indexOf('?'),path=question<0?target:target.slice(0,question);
  const callback=callbackPath.test(path)&&req.method==='GET';
  const media=mediaPath.test(path)&&question<0&&['GET','HEAD'].includes(req.method);
  if(path==='/relay-health'&&question<0&&req.method==='GET')return respond(res,200,{service:'relay-test-gateway',status:'ok'});
  if(!callback&&!media)return respond(res,404,{error:'Not found'});
  const headers={Host:host,'X-Relay-Proxy-Key':proxyKey};
  if(media&&req.headers.range)headers.Range=req.headers.range;
  const upstream=request({hostname:'127.0.0.1',port:upstreamPort,path:target,method:req.method,headers},r=>{
   const out={'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'};
   for(const name of allowedResponse)if(r.headers[name]!==undefined)out[name]=r.headers[name];
   if(r.headers.location){
    // Only the OAuth handoff back to this exact local UI may redirect.
    try{const u=new URL(r.headers.location);if(!callback||u.origin!==home.origin||u.pathname!=='/'||u.username||u.password)throw Error();out.Location=u.href;}
    catch{r.resume();return respond(res,502,{error:'Unexpected redirect'});}
   }
   res.writeHead(r.statusCode,out);
   r.on('error',()=>res.destroy());r.pipe(res);
  });
  upstream.setTimeout(60000,()=>upstream.destroy());
  upstream.on('error',()=>{if(!res.headersSent)respond(res,502,{error:'Local Relay unavailable'});else res.destroy();});
  res.on('close',()=>upstream.destroy());
  upstream.end();
 });
}

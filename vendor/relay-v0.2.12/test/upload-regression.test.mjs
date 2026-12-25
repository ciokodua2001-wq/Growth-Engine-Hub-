import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {detectMedia,identifyUpload} from '../lib/media-types.mjs';
import {validate,route,deliveryAsset,needsJpegCopy} from '../public/model.mjs';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2QAAAAASUVORK5CYII=','base64');
// Header fixtures exercise format recognition. The HTTP suite uses the complete PNG above.
const jpeg=Buffer.from([0xff,0xd8,0xff,0xe0,0x00,0x10,0x4a,0x46,0x49,0x46,0x00,0x01,0x01,0x00,0x00,0x01,0x00,0x01,0x00,0x00,0xff,0xd9]);
const webp=Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
function ftyp(major,compat=[]){const b=Buffer.alloc(16+compat.length*4);b.writeUInt32BE(b.length,0);b.write('ftyp',4);b.write(major,8);compat.forEach((v,i)=>b.write(v,16+i*4));return b;}
test('actual file bytes determine canonical MIME even when file extension or browser MIME is wrong',()=>{
 const p=identifyUpload(png,'image/jpeg','marketing.jpg');assert.equal(p.mime,'image/png');assert.equal(p.name,'marketing.png');assert.equal(p.originalName,'marketing.jpg');assert.equal(p.typeCorrected,true);
 const j=identifyUpload(jpeg,'application/octet-stream','campaign');assert.equal(j.mime,'image/jpeg');assert.equal(j.name,'campaign.jpg');
 const w=identifyUpload(webp,'image/png','creative.png');assert.equal(w.mime,'image/webp');assert.equal(w.name,'creative.webp');
 const q=identifyUpload(png,'image/png; charset=binary','correct.png');assert.equal(q.typeCorrected,false);
});
test('unknown, SVG, and HEIC content blocked; ISOBMFF brands distinguish AVIF and video',()=>{
 assert.throws(()=>identifyUpload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),'image/png','spoof.png'),/recognize/);
 assert.throws(()=>identifyUpload(Buffer.alloc(0),'image/jpeg','empty.jpg'),/recognize/);
 assert.throws(()=>identifyUpload(ftyp('heic',['mif1']),'image/jpeg','phone.jpg'),/HEIC/);
 assert.equal(detectMedia(ftyp('avif',['mif1','avif'])),'image/avif');
 assert.equal(detectMedia(ftyp('isom',['mp42'])),'video/mp4');
 assert.equal(detectMedia(ftyp('qt  ')),'video/quicktime');
 assert.equal(detectMedia(ftyp('junk')),null);
});
test('JPEG delivery copy used only by destinations that need it, never by YouTube for image',()=>{
 const asset={id:'original',name:'campaign.png',mime:'image/png',kind:'image'},copy={id:'copy',name:'campaign-delivery.jpg',mime:'image/jpeg',kind:'image',derivedFrom:'original'};
 const draft={caption:'Image campaign',asset,variants:{tiktok:{privacy:'SELF_ONLY',disclosure:{confirmed:true}}}};
 assert.equal(needsJpegCopy(draft,'instagram'),true);assert.equal(needsJpegCopy(draft,'tiktok'),true);assert.equal(needsJpegCopy(draft,'linkedin'),false);
 draft.asset={...asset,jpegCopy:copy};
 assert.equal(deliveryAsset(draft,'instagram').id,'copy');assert.equal(route(draft,'tiktok').asset.id,'copy');
 assert.equal(route(draft,'linkedin').asset.id,'original');assert.equal(route(draft,'facebook').asset.id,'original');
 assert.deepEqual(validate(draft,'instagram'),[]);assert.deepEqual(validate(draft,'tiktok'),[]);
 assert.ok(validate(draft,'youtube').some(s=>s.includes('video')));
 assert.ok(!validate({caption:''},'tiktok').includes('Write a post.'));
});
test('HTTP upload accepts mislabeled genuine image, retains original bytes, associates compatible copy and routes correctly',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'relay-upload-')),port=43220,base='http://127.0.0.1:'+port;
 const proc=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,HUB_MODE:'simulation',PORT:String(port),HUB_LOCAL_ORIGIN:base,HUB_DATA_DIR:dir},stdio:['ignore','pipe','pipe']});
 try{
  await Promise.race([once(proc.stdout,'data'),new Promise((_,rej)=>setTimeout(()=>rej(Error('Server did not start')),5000).unref())]);
  const upload=(bytes,type,name,source='')=>fetch(base+'/api/asset?name='+encodeURIComponent(name)+(source?'&derivedFrom='+encodeURIComponent(source):''),{method:'POST',headers:{'X-Hub-Request':'local','Content-Type':type},body:bytes});
  const post=async(path,body)=>fetch(base+path,{method:'POST',headers:{'X-Hub-Request':'local','Content-Type':'application/json'},body:JSON.stringify(body)});
  const r=await upload(png,'image/jpeg','campaign.jpg');assert.equal(r.status,201);const a=await r.json();
  assert.equal(a.mime,'image/png');assert.equal(a.typeCorrected,true);assert.equal(a.name,'campaign.png');
  const file=await fetch(base+a.url);assert.equal(file.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await file.arrayBuffer()),png);
  const generic=await upload(png,'application/octet-stream','file');assert.equal(generic.status,201);
  assert.equal((await upload(Buffer.from('not really an image'),'image/png','bad.png')).status,400);
  assert.equal((await upload(png,'image/jpeg','copy.png',a.id)).status,400);
  assert.equal((await upload(jpeg,'image/jpeg','copy.jpg','unknown')).status,400);
  const converted=await upload(jpeg,'application/octet-stream','delivery.jpg',a.id);assert.equal(converted.status,201);
  const {asset:copy,original}=await converted.json();assert.equal(original.jpegCopy.id,copy.id);assert.equal(copy.derivedFrom,a.id);
  const preserved=await fetch(base+a.url);assert.deepEqual(Buffer.from(await preserved.arrayBuffer()),png);
  for(const id of ['linkedin','instagram','tiktok','facebook'])assert.equal((await post('/api/connect',{id})).status,200);
  const publish=await post('/api/publish',{draft:{caption:'Test',asset:{id:a.id},variants:{tiktok:{privacy:'SELF_ONLY',disclosure:{confirmed:true}}}},channels:['linkedin','instagram','tiktok','facebook'],confirmed:true,key:'upload-test'});
  assert.equal(publish.status,201);
  const batch=await publish.json(),ids=Object.fromEntries(batch.jobs.map(j=>[j.channel,j.payload.asset.id]));
  assert.deepEqual(ids,{linkedin:a.id,instagram:copy.id,tiktok:copy.id,facebook:a.id});
 }finally{proc.kill();await once(proc,'exit');await rm(dir,{recursive:true,force:true})}
});

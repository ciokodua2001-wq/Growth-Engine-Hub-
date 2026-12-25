import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,dirname,resolve,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {CHANNELS} from '../public/model.mjs';

const chrome=[process.env.RELAY_TEST_CHROME,'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe','C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(p=>p&&existsSync(p));
const publicRoot=join(dirname(dirname(fileURLToPath(import.meta.url))),'public');
// No real account, real video, or provider traffic: the test exercises Compose's
// actual browser input handlers using an inert locally mocked video resource.
const harness=`<!doctype html><body data-result="pending"><iframe id="app" src="/"></iframe><pre id="result"></pre><script>
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const check=(value,label)=>{if(!value)throw Error(label);};
async function waitFor(fn){for(let i=0;i<100;i++){const v=fn();if(v)return v;await sleep(30);}throw Error('UI not ready');}
async function run(){
 const frame=document.getElementById('app'),doc=()=>frame.contentDocument,el=id=>doc().getElementById(id);
 await waitFor(()=>el('caption')&&el('upload'));
 const upload=el('upload'),dt=new frame.contentWindow.DataTransfer();dt.items.add(new frame.contentWindow.File(['test'], 'preview.mp4',{type:'video/mp4'}));upload.files=dt.files;upload.dispatchEvent(new frame.contentWindow.Event('change',{bubbles:true}));
 const video=await waitFor(()=>doc().querySelector('#previewArea video'));video.muted=true;video.volume=.35;
 const media=video.parentElement,observer=new frame.contentWindow.MutationObserver(()=>{});observer.observe(media,{childList:true,subtree:true,attributes:true,attributeFilter:['src']});
 function type(field,value){check(field,'Missing field');field.value=value;field.dispatchEvent(new frame.contentWindow.Event('input',{bubbles:true}));}
 for(const channel of ['linkedin','instagram','tiktok','facebook','youtube']){
  if(channel!=='linkedin')doc().querySelector('button[data-channel="'+channel+'"]').click();
  for(let i=0;i<12;i++){
   type(el('caption'),channel+' caption '+i);
   if(channel==='linkedin'||channel==='youtube')type(el('title'),channel+' title '+i);
   check(doc().querySelector('#previewArea video')===video,'Player replaced: '+channel);
   check(video.muted&&Math.abs(video.volume-.35)<.001,'Player state reset');
   check(doc().querySelector('.preview-caption').textContent===channel+' caption '+i,'Caption stale');
   if(channel==='linkedin'||channel==='youtube')check(doc().querySelector('.preview-title').textContent===channel+' title '+i,'Title stale');
  }
  el('override').click();type(el('customCaption'),'Custom '+channel);check(doc().querySelector('.preview-caption').textContent==='Custom '+channel,'Override stale');check(doc().querySelector('#previewArea video')===video,'Override replaced player');
 }
 check(observer.takeRecords().length===0,'Media DOM or source mutated');observer.disconnect();
 document.body.dataset.result='passed';document.getElementById('result').textContent='All five destinations retained the same player through real Compose events.';
}
run().catch(e=>{document.body.dataset.result='failed';document.getElementById('result').textContent=e.message;});
</script></body>`;

test('Chromium Compose input and destination changes never reload the preview player',{skip:!chrome||process.env.RELAY_RUN_BROWSER_TEST!=='1'?'Opt-in: set RELAY_RUN_BROWSER_TEST=1 on a host that can launch isolated Chromium.':false,timeout:20000},async()=>{
 const profile=await mkdtemp(join(tmpdir(),'relay-preview-browser-'));let child;
 const accounts=Object.fromEntries(Object.keys(CHANNELS).map(id=>[id,{id:'demo-'+id,name:'Demo '+id}]));
 const asset={id:'video-test',kind:'video',mime:'video/mp4',name:'preview.mp4',size:4,duration:5,url:'data:video/mp4;base64,AAAA'};
 const files={'/':'index.html','/app.mjs':'app.mjs','/model.mjs':'model.mjs','/preview.mjs':'preview.mjs','/style.css':'style.css'};
 const server=createServer(async(req,res)=>{
  const p=new URL(req.url,'http://localhost').pathname;
  if(p==='/test'){res.setHeader('Content-Type','text/html');return res.end(harness);}
  if(p==='/api/state'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({mode:'simulation',accounts,draft:null,batches:[],assets:{},channels:CHANNELS}));}
  if(p==='/api/asset'){req.resume();res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(asset));}
  if(files[p]){res.setHeader('Content-Type',p==='/'?'text/html':p.endsWith('.css')?'text/css':'text/javascript');return res.end(await readFile(join(publicRoot,files[p])));}
  res.statusCode=404;res.end();
 });
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port+'/test';
  const output=await new Promise((resolve,reject)=>{
   child=spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','--mute-audio','--user-data-dir='+profile,'--virtual-time-budget=6000','--dump-dom',url],{windowsHide:true,stdio:['ignore','pipe','pipe']});
   let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);child.on('error',reject);child.on('close',code=>code===0?resolve(out):reject(Error('Isolated browser startup failed (exit '+code+'): '+err.slice(-1300))));
   const timer=setTimeout(()=>{child.kill();reject(Error('Chromium preview test timed out'));},15000);child.on('close',()=>clearTimeout(timer));
  });
  assert.match(output,/data-result="passed"/,output.match(/<pre id="result">([^<]*)/i)?.[1]||'Browser did not report completion');
 }finally{child?.kill();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));if(dirname(resolve(profile))===resolve(tmpdir())&&basename(profile).startsWith('relay-preview-browser-'))await rm(profile,{recursive:true,force:true,maxRetries:4,retryDelay:250});}
});

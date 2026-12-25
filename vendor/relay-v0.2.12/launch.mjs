import {spawn} from 'node:child_process';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync,existsSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {restartOldRelay} from './lib/restart-local.mjs';
const root=dirname(fileURLToPath(import.meta.url));
const envfile=new URL('.env',import.meta.url),settings=existsSync(envfile)?parseEnv(readFileSync(envfile,'utf8')):{};
const requested=new URL(settings.HUB_LOCAL_ORIGIN||'http://127.0.0.1:4317');
if(requested.protocol!=='http:'||!['localhost','127.0.0.1'].includes(requested.hostname)||requested.port!=='4317'||requested.pathname!=='/'||requested.username||requested.password||requested.search||requested.hash)throw Error('Relay launcher requires local port 4317.');
const url=requested.origin+'/';
const checkOnly=process.argv.includes('--check-only');
const version=JSON.parse(readFileSync(new URL('package.json',import.meta.url),'utf8')).version;
let child=null,exitCode=null;
async function readState(){
 try{
  const r=await fetch(url+'api/state',{signal:AbortSignal.timeout(1200),redirect:'error'});
  if(!r.ok)return null;
  const s=await r.json();
  return ['live','simulation'].includes(s.mode)&&['linkedin','instagram','tiktok','facebook','youtube'].every(id=>!!s.channels?.[id])?s:null;
 }catch{return null;}
}
async function ready(){return !!await readState();}
if(!checkOnly&&process.argv.includes('--restart-if-old')&&settings.HUB_LOCAL_TEST==='1'){
 try{await restartOldRelay({root,readState,version});}catch(e){console.error('Relay update stopped safely:',e.message);process.exit(1);}
}
if(!await ready()){
 child=spawn(process.execPath,['--env-file-if-exists=.env','server.mjs'],{cwd:root,stdio:'inherit',windowsHide:true});
 child.on('error',e=>{console.error('Could not start Relay:',e.message);exitCode=1});
 child.on('exit',code=>exitCode=code??1);
 for(let i=0;i<25;i++){
  if(await ready())break;
  if(exitCode!==null)break;
  await new Promise(r=>setTimeout(r,400));
 }
}
if(!await ready()){
 console.error('Relay did not become reachable. Check the server output above. Do not close this window until you have noted the error.');
 if(child&&exitCode===null)child.kill();
 process.exitCode=1;
}else{
 console.log('Relay is responding at '+url);
 if(checkOnly){if(child)child.kill();}
 else {
  const opener=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command','Start-Process '+url],{stdio:'ignore',windowsHide:true});
  opener.on('error',()=>console.log('Open '+url+' directly in Chrome or Edge.'));
  opener.unref();
  if(child){
   console.log('Keep this window open while using Relay. Press Ctrl+C to stop it.');
   process.on('SIGINT',()=>{child.kill();process.exit(0)});
  }
 }
}


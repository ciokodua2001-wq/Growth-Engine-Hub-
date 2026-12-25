import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const active=new Set(['queued','scheduled','preparing','sending','processing']);
function fingerprint(s){
 const accounts=Object.entries(s.accounts||{}).map(([id,a])=>[id,a.id]).sort((a,b)=>a[0].localeCompare(b[0]));
 const jobs=(s.batches||[]).flatMap(b=>(b.jobs||[]).map(j=>[b.id,j.id,j.channel,j.status,j.externalId||null])).sort((a,b)=>String(a[1]).localeCompare(String(b[1])));
 return {accounts,jobs};
}
export function verifyLocalRestart(live,disk){
 if(live?.mode!=='live'||live.localTest!==true||disk?.mode!=='live')throw Error('The listener is not the isolated Relay live test.');
 if([...(live.batches||[]),...(disk.batches||[])].some(b=>(b.jobs||[]).some(j=>active.has(j.status))))throw Error('Relay has pending or processing posts. Wait until they finish before restarting.');
 const a=fingerprint(live),b=fingerprint(disk);
 if(!b.accounts.length&&!b.jobs.length)throw Error('Could not identify the existing Relay installation. Close it manually.');
 if(JSON.stringify(a)!==JSON.stringify(b))throw Error('The existing server does not match this local Relay account store. Close the correct instance manually.');
 return true;
}
export function localListenerPid(output,port){
 const expected='127.0.0.1:'+port;
 const pids=new Set(String(output).split(/\r?\n/).map(line=>line.trim().split(/\s+/)).filter(v=>v[0]==='TCP'&&v[1]===expected&&v[3]==='LISTENING'&&/^\d+$/.test(v[4]||'')).map(v=>Number(v[4])));
 if(pids.size!==1)throw Error('Could not identify a single Relay listener on the expected loopback port.');
 const id=[...pids][0];if(id<=4||id===process.pid)throw Error('Unsafe server process; refused to restart.');return id;
}
export async function restartOldRelay({root,readState,version,port=4317}){
 if(process.platform!=='win32')throw Error('Automatic restart is available in the Windows local lab only. Close the old server manually.');
 const disk=()=>JSON.parse(readFileSync(join(root,'data-local-test','state.json'),'utf8'));
 const first=await readState();if(!first||first.buildVersion===version)return;
 verifyLocalRestart(first,disk());
 const pid=localListenerPid(execFileSync('netstat.exe',['-ano','-p','TCP'],{encoding:'utf8',windowsHide:true,timeout:10000}),port);
 const processInfo=execFileSync('tasklist.exe',['/FI','PID eq '+pid,'/FO','CSV','/NH'],{encoding:'utf8',windowsHide:true,timeout:10000});
 if(!new RegExp('^"node\\.exe","'+pid+'",','im').test(processInfo.trim()))throw Error('The identified listener is not a Node.js process. Nothing was stopped.');
 const latest=await readState();if(!latest||latest.buildVersion===version)return;
 verifyLocalRestart(latest,disk());
 const recheck=localListenerPid(execFileSync('netstat.exe',['-ano','-p','TCP'],{encoding:'utf8',windowsHide:true,timeout:10000}),port);
 if(recheck!==pid)throw Error('The listener changed during restart verification. Nothing was stopped.');
 console.log('A previous Relay build is running. Restarting only the verified local test listener.');
 process.kill(pid,'SIGTERM');
 for(let i=0;i<30;i++){if(!await readState())return;await new Promise(r=>setTimeout(r,250));}
 throw Error('The old Relay server did not stop. Close its command window and try again.');
}

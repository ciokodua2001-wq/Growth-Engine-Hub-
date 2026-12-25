import {readFileSync,writeFileSync,renameSync,unlinkSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {configureDomain,updateEnv} from './configure-domain.mjs';

export function configureFacebookOAuth(source,{appId,secret,configurationId='',accepted,existingVault=false}){
 if(accepted!==true)throw Error('Confirm that Meta accepts the exact localhost URI in the unpublished test app before enabling local OAuth.');
 if(!/^\d{3,30}$/.test(appId))throw Error('Enter the numeric Meta App ID.');
 if(/^[a-fA-F0-9]{64}$/.test(secret)&&secret.slice(0,32)===secret.slice(32))throw Error('The App Secret appears to have been pasted twice. Rerun setup, paste once, then press Enter.');
 if(!/^[A-Za-z0-9_-]{20,256}$/.test(secret))throw Error('Enter the Meta App Secret.');
 if(configurationId&&!/^\d{3,30}$/.test(configurationId))throw Error('Configuration ID must be numeric or blank.');
 const local=configureDomain(source,{localTest:true,existingVault});
 return updateEnv(local,{HUB_LOCAL_ORIGIN:'http://localhost:4317',FACEBOOK_CLIENT_ID:appId,FACEBOOK_CLIENT_SECRET:secret,FACEBOOK_CONFIG_ID:configurationId,FACEBOOK_LOCAL_OAUTH:'1'});
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const target=fileURLToPath(new URL('.env',import.meta.url)),temp=target+'.relay-'+randomBytes(6).toString('hex')+'.tmp';
 let muted=false;
 const output=new Writable({write(chunk,encoding,done){if(!muted)process.stdout.write(chunk,encoding);done();}});
 const rl=createInterface({input:process.stdin,output,terminal:!!process.stdin.isTTY,historySize:0});
 try{
  console.log('Relay Facebook OAuth setup — unpublished developer app only.');
  console.log('Exact callback: http://localhost:4317/oauth/callback/facebook');
  console.log('Stop the previous Relay command window before continuing.');
  let running=false;try{const r=await fetch('http://127.0.0.1:4317/api/state',{signal:AbortSignal.timeout(1200)});running=r.ok;}catch{}
  if(running)throw Error('Relay is already running on port 4317. Stop that instance and rerun this setup.');
  const option=name=>process.argv.slice(2).find(arg=>arg.startsWith('--'+name+'='))?.slice(name.length+3);
  const accepted=process.argv.includes('--confirmed-localhost')||(await rl.question('Did Meta accept this localhost callback for Relay Publishing Test? (yes/no): ')).trim().toLowerCase()==='yes';
  if(!accepted)throw Error('No settings changed. We need a provider-approved callback before testing OAuth.');
  const appId=(option('app-id')??await rl.question('Meta App ID: ')).trim();
  process.stdout.write('Meta App Secret (input hidden): ');muted=true;
  const secret=(await rl.question('')).trim();muted=false;process.stdout.write('\n');
  const configurationId=(option('configuration-id')??await rl.question('Facebook Login for Business User Access Token configuration ID (blank if not used): ')).trim();
  const source=readFileSync(existsSync(target)?target:new URL('.env.example',import.meta.url),'utf8');
  const existingVault=['data-live/vault.enc.json','data-local-test/vault.enc.json'].some(p=>existsSync(new URL(p,import.meta.url)));
  const result=configureFacebookOAuth(source,{appId,secret,configurationId,accepted,existingVault});
  writeFileSync(temp,result,{flag:'wx',mode:0o600});renameSync(temp,target);
  console.log('Facebook OAuth configured locally. Open Relay in your normal browser. No token copying will be required for this connection.');
 }catch(e){if(existsSync(temp))unlinkSync(temp);console.error('Setup stopped:',e.message);process.exitCode=1;}
 finally{muted=false;rl.close();}
}

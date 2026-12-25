import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {parseEnv} from 'node:util';
import {resolve} from 'node:path';

export const origin='https://relay.usegrowthforge.com';
export function configureDomain(source,{existingVault=false,localTest=false}={}){
 const parsed=parseEnv(source);
 if(parsed.HUB_VAULT_KEY&&!/^[a-fA-F0-9]{64}$/.test(parsed.HUB_VAULT_KEY))throw Error('Existing vault key is invalid. Restore the correct key before changing configuration.');
 if(existingVault&&!parsed.HUB_VAULT_KEY)throw Error('An existing vault was found without a key. Restore the original private .env.');
 if(localTest&&parsed.HUB_DATA_DIR)throw Error('Local test uses a separate data-local-test directory. Remove the custom HUB_DATA_DIR assignment first.');
 const values={HUB_MODE:'live',PORT:'4317',HUB_LOCAL_ORIGIN:localTest&&parsed.FACEBOOK_LOCAL_OAUTH==='1'?'http://localhost:4317':'http://127.0.0.1:4317',HUB_LOCAL_TEST:localTest?'1':'0',HUB_LIVE_PUBLISH:localTest?'1':'0',HUB_CALLBACK_ORIGIN:localTest?'':origin,HUB_MEDIA_ORIGIN:localTest?'':origin,HUB_GATEWAY_PORT:localTest?'':'4318'};
 if(!parsed.HUB_VAULT_KEY)values.HUB_VAULT_KEY=randomBytes(32).toString('hex');
 if(!parsed.HUB_PUBLIC_PROXY_KEY||parsed.HUB_PUBLIC_PROXY_KEY.length<32)values.HUB_PUBLIC_PROXY_KEY=randomBytes(32).toString('hex');
 return updateEnv(source,values);
}
export function updateEnv(source,values){
 const parsed=parseEnv(source);
 let result=source.replace(/\r\n/g,'\n');
 for(const [key,value] of Object.entries(values)){
  // Preserve provider secrets verbatim, including punctuation that .env would
  // otherwise interpret as quotes or comments. Never serialize newlines.
  if(typeof value!=='string'||/[\r\n\0]/.test(value))throw Error('Invalid single-line setting: '+key);
  const encoded=[value,...["'",'"','`'].filter(q=>!value.includes(q)).map(q=>q+value+q)].find(v=>{
   const candidate=parseEnv(key+'='+v+'\n');
   return candidate[key]===value&&Object.keys(candidate).length===1;
  });
  if(encoded===undefined)throw Error('Could not safely store '+key+' configuration.');
  const line=new RegExp('^(?:[ \\t]*export[ \\t]+)?[ \\t]*'+key+'[ \\t]*=.*$','gm');
  const matches=result.match(line)||[];
  if(matches.length>1)throw Error('Duplicate '+key+' setting. Remove duplicate assignments manually.');
  if(matches.length===1){
   // Refuse an unusual multiline assignment instead of corrupting it.
   const content=matches[0].slice(matches[0].indexOf('=')+1).trim();
   if(/^['"`]/.test(content)&&!content.slice(1).includes(content[0]))throw Error('Multiline setting '+key+' must be edited manually.');
   result=result.replace(line,()=>key+'='+encoded);
  }else result=result.replace(/\s*$/,'\n')+key+'='+encoded+'\n';
 }
 const check=parseEnv(result);
 for(const [key,value] of Object.entries(values))if(check[key]!==value)throw Error('Could not verify '+key+' configuration.');
 for(const [key,value] of Object.entries(parsed))if(!(key in values)&&check[key]!==value)throw Error('Unrelated configuration would change: '+key);
 return result;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const target=fileURLToPath(new URL('.env',import.meta.url));
 const temp=target+'.relay-'+randomBytes(6).toString('hex')+'.tmp';
 try{
  const source=readFileSync(existsSync(target)?target:new URL('.env.example',import.meta.url),'utf8');
  const parsed=parseEnv(source);
  // Also protect a custom data directory if one was configured.
  const defaultVault=fileURLToPath(new URL('data-live/vault.enc.json',import.meta.url));
  const customVault=parsed.HUB_DATA_DIR&&resolve(parsed.HUB_DATA_DIR,'vault.enc.json');
  const localTest=process.argv.includes('--local-test');
  const localVault=fileURLToPath(new URL('data-local-test/vault.enc.json',import.meta.url));
  const result=configureDomain(source,{localTest,existingVault:existsSync(defaultVault)||existsSync(localVault)||!!(customVault&&existsSync(customVault))});
  writeFileSync(temp,result,{mode:0o600,flag:'wx'});renameSync(temp,target);
  console.log(localTest?'Local live test configured at http://127.0.0.1:4317. No public gateway. Separate test data. Real posting requires exact account selection and explicit confirmation. Restart Relay to apply.':'Configured '+origin+' for OAuth callbacks and signed media. Private UI: http://127.0.0.1:4317. Gateway: http://127.0.0.1:4318. Existing provider credentials and vault key preserved. Live publishing is OFF. Restart Relay to apply.');
 }catch(e){if(existsSync(temp))unlinkSync(temp);console.error('Configuration not changed:',e.message);process.exitCode=1;}
}

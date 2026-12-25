import {readFileSync,writeFileSync,renameSync,unlinkSync,existsSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {updateEnv} from '../configure-domain.mjs';
import {configFromEnv} from './oauth.mjs';

const allowed=new Set(['linkedin','youtube','tiktok','instagram']);
const valid=(s,min,max)=>typeof s==='string'&&s.length>=min&&s.length<=max&&/^[A-Za-z0-9._~-]+$/.test(s);
const validSecret=s=>typeof s==='string'&&s.length>=8&&s.length<=512&&/^[!-~]+$/.test(s)&&!/^[*]+$/.test(s);
function doubled(s){return s.length>=24&&s.length%2===0&&s.slice(0,s.length/2)===s.slice(s.length/2);}

// Only used by the isolated localhost developer lab; never expose this in a customer workspace.
export function localProviderSettings(input,env){
 if(env.HUB_MODE!=='live'||env.HUB_LOCAL_TEST!=='1')throw Error('Developer setup is only available in the private local live test.');
 const id=input?.id;
 if(!allowed.has(id))throw Error('Choose a supported test provider. Existing Facebook settings cannot be changed here.');
 if(input.confirmed!==true)throw Error('Confirm the developer app permissions and registered callback first.');
 if(id==='instagram'&&env.HUB_LOCAL_ORIGIN!=='http://localhost:4317')throw Error('Instagram Facebook Login development requires the approved localhost origin.');
 const prefix=id.toUpperCase();
 const reuse=id==='instagram'&&input.reuseFacebook===true;
 const clientId=reuse?env.FACEBOOK_CLIENT_ID:typeof input.clientId==='string'?input.clientId.trim():'';
 const secret=reuse?env.FACEBOOK_CLIENT_SECRET:typeof input.secret==='string'?input.secret.trim():'';
 if(!valid(clientId,3,256))throw Error('App / client ID is missing or invalid. Copy the Client ID from your developer dashboard, not the callback URL.');
 if(!validSecret(secret))throw Error('App / client secret is missing or invalid. Use the copy icon beside the actual Client Secret in your developer dashboard, not the masked dots or an access token.');
 if(doubled(secret))throw Error('The secret appears to have been pasted twice. Paste the original secret only once.');
 const values={[prefix+'_CLIENT_ID']:clientId,[prefix+'_CLIENT_SECRET']:secret};
 if(id==='instagram'){
  if(!/^\d{3,30}$/.test(clientId)||typeof input.configurationId!=='string'||!/^\d{3,30}$/.test(input.configurationId.trim()))throw Error('Enter the Meta App ID and Instagram User Access Token configuration ID.');
  const configurationId=input.configurationId.trim();
  if(reuse&&configurationId===env.FACEBOOK_CONFIG_ID)throw Error('Use a separate Facebook Login for Business configuration with the Instagram publishing permissions.');
  Object.assign(values,{INSTAGRAM_LOGIN_MODE:'facebook',INSTAGRAM_FACEBOOK_CONFIG_ID:configurationId,INSTAGRAM_LOCAL_OAUTH:'1'});
 }
 if(id==='linkedin')values.LINKEDIN_ORGANIZATIONS='0';
 if(id==='tiktok')values.TIKTOK_AUDITED='0';
 const provider=configFromEnv({...env,...values}).providers[id];
 if(!provider.configured)throw Error('This configuration does not enable a valid local OAuth callback.');
 return {id,values,provider};
}

export function saveLocalProvider(file,input,env){
 const result=localProviderSettings(input,env);
 if(!existsSync(file))throw Error('Run the local test setup before configuring another provider.');
 const next=updateEnv(readFileSync(file,'utf8'),result.values),tmp=file+'.relay-'+randomBytes(8).toString('hex')+'.tmp';
 try{writeFileSync(tmp,next,{mode:0o600,flag:'wx'});renameSync(tmp,file);}finally{if(existsSync(tmp))unlinkSync(tmp);}
 // Caller updates the current process only after persistence succeeds.
 return result;
}

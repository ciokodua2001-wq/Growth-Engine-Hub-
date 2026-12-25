import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const target=fileURLToPath(new URL('.env',import.meta.url));
if(existsSync(target)){console.log('.env already exists. It was NOT changed. Edit it locally.');process.exit(0);}
let s=readFileSync(new URL('.env.example',import.meta.url),'utf8').replace(/^HUB_MODE=simulation$/m,'HUB_MODE=live').replace(/^HUB_VAULT_KEY=$/m,'HUB_VAULT_KEY='+randomBytes(32).toString('hex'));
writeFileSync(target,s,{flag:'wx',mode:0o600});console.log('Private .env created. Live posting remains locked. Edit it locally with developer credentials; do not share the file.');

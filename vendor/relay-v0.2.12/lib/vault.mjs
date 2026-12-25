import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs';

export class Vault {
  constructor(path,key){
    if(!/^[a-f0-9]{64}$/i.test(key||''))throw Error('HUB_VAULT_KEY must be 64 hex characters (32 random bytes).');
    this.path=path; this.key=Buffer.from(key,'hex'); this.records={};
    if(existsSync(path)){
      const e=JSON.parse(readFileSync(path,'utf8'));
      if(e.v!==1)throw Error('Unsupported vault version.');
      const d=createDecipheriv('aes-256-gcm',this.key,Buffer.from(e.iv,'base64'));
      d.setAAD(Buffer.from('relay-vault-v1'));d.setAuthTag(Buffer.from(e.tag,'base64'));
      this.records=JSON.parse(Buffer.concat([d.update(Buffer.from(e.body,'base64')),d.final()]).toString('utf8'));
    }
  }
  save(){
    const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',this.key,iv);c.setAAD(Buffer.from('relay-vault-v1'));
    const body=Buffer.concat([c.update(JSON.stringify(this.records),'utf8'),c.final()]);
    const envelope={v:1,iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),body:body.toString('base64')};
    writeFileSync(this.path+'.tmp',JSON.stringify(envelope),{mode:0o600});renameSync(this.path+'.tmp',this.path);
  }
  get(id){return this.records[id]?structuredClone(this.records[id]):null;}
  set(id,record){this.records[id]=structuredClone(record);this.save();}
  delete(id){delete this.records[id];this.save();}
  public(){return Object.fromEntries(Object.entries(this.records).map(([id,r])=>[id,publicAccount(r)]));}
}
export function publicAccount(r){return {id:r.id,name:r.name,mode:'live',kind:r.kind,expiresAt:r.expiresAt??null,...(r.credentialSource==='developer-token'?{credentialSource:'developer-token'}:{}),...(r.loginMode==='facebook'?{loginMode:'facebook'}:{})};}

import {Hub} from './hub.mjs';
import {createProviders} from './providers.mjs';
import {kindOf} from '../public/model.mjs';
function restoreTikTokReceipt(j){
  // A persisted Direct Post allocation is sufficient to query status, never to resubmit.
  if(j.channel!=='tiktok'||j.externalId||typeof j.assetProviderId!=='string'||!j.assetProviderId||!j.events?.some(e=>e.message==='TikTok video upload allocated'))return false;
  j.externalId=j.assetProviderId;j.status='processing';j.nextCheckAt=0;j.error='TikTok upload allocated; checking the existing receipt. Do not resubmit.';
  return true;
}
export class LiveHub extends Hub{
 constructor(state,save,oauth,{config,bridge,loadAsset,providerFactory=createProviders,clock=()=>Date.now()}){
  super(state,save,clock);this.mode='live';this.oauth=oauth;this.config=config;this.bridge=bridge;this.loadAsset=loadAsset;this.factory=providerFactory;this.running=false;
  for(const b of state.batches)for(const j of b.jobs){
    if(['unknown','sending','preparing','processing'].includes(j.status)&&restoreTikTokReceipt(j)){
      this.event(j,'Recovered TikTok publication receipt; status check only.');continue;
    }
    if(['sending','preparing','processing'].includes(j.status)&&!j.externalId){
      j.status='unknown';j.error='Previous run stopped with an unconfirmed submission. Check the destination before making another post.';
    }
  }
  this.save();
 }
 connect(){throw Error('Use real OAuth to connect an account.');}
 disconnect(id){this.oauth.disconnect(id);super.disconnect(id);}
 sync(){this.state.accounts=this.oauth.vault.public();this.save();}
 preview(draft,ids){
  const checks=super.preview(draft,ids);
  for(const c of checks){
   if(!this.config.livePublish)c.errors.push('Live publishing is disabled by configuration.');
   const instagramLocalVideo=c.id==='instagram'&&kindOf(draft)==='video'&&this.state.accounts.instagram?.loginMode==='facebook';
   if(((c.id==='instagram'&&!instagramLocalVideo)||(c.id==='tiktok'&&kindOf(draft)==='image'))&&draft.asset&&!this.bridge)c.errors.push('A verified public HTTPS media origin is required.');
   if(c.id==='tiktok'&&kindOf(draft)==='video'&&!this.bridge&&(draft.asset?.mime!=='video/mp4'||!Number.isFinite(draft.asset?.size)||draft.asset.size>64*1024*1024))c.errors.push('Local TikTok video test requires MP4 up to 64 MB.');
   if(c.id==='tiktok'&&kindOf(draft)==='video'&&(!Number.isFinite(draft.asset?.duration)||draft.asset.duration<=0))c.errors.push('Cannot read MP4 duration. Supply a valid MP4.');
   if(c.id==='youtube'&&typeof draft.variants?.youtube?.madeForKids!=='boolean')c.errors.push('Explicitly select the YouTube child-audience setting.');
   if(c.id==='tiktok'&&(!draft.variants?.tiktok?.confirmedCreator||draft.variants.tiktok.consent!==true))c.errors.push('Review current TikTok creator information and consent.');
  }return checks;
 }
 submit(draft,ids,opts={}){
  if(!this.config.livePublish||opts.confirmLive!==true)throw Error('Explicit live publishing confirmation is required.');
  if(this.config.localTest&&opts.at)throw Error('Local live tests must be published immediately.');
  if(!Array.isArray(ids)||ids.some(id=>!this.state.accounts[id]||opts.accountIds?.[id]!==this.state.accounts[id].id))throw Error('The destination account changed. Review the exact accounts again.');
  if(opts.at&&ids.includes('tiktok'))throw Error('TikTok must be published immediately from its creator review screen.');
  return super.submit(draft,ids,opts);
 }
 providers(job){
  return this.factory({allowLive:true,mediaOrigins:this.config.mediaOrigin?[this.config.mediaOrigin]:[],checkpoint:(message,id)=>{
    if(id)job.assetProviderId=id;
    this.event(job,message);this.save();
  }});
 }
 event(j,message){j.events.push({at:new Date(this.clock()).toISOString(),message});}
 async tick(){
  if(this.running||!this.config.livePublish)return;
  this.running=true;
  try{
    const jobs=this.state.batches.flatMap(b=>b.jobs);
    const next=jobs.find(j=>['queued','scheduled'].includes(j.status)&&Date.parse(j.dueAt)<=this.clock());
    if(next){await this.send(next);return;}
    const processing=jobs.find(j=>j.status==='processing'&&j.externalId&&(j.nextCheckAt||0)<=this.clock()&&(j.checks||0)<40);
    if(processing)await this.check(processing);
  }finally{this.running=false;}
 }
 async send(j){
  j.status='preparing';j.attempts++;this.event(j,'Preparing authorized destination.');this.save();
  let account,payload;
  try{
    account=await this.oauth.credential(j.channel,j.account.id);
    payload=structuredClone(j.payload);
    if(payload.asset){
      const bytes=this.loadAsset(payload.asset.id);
      const igLocalVideo=j.channel==='instagram'&&payload.kind==='video'&&account.loginMode==='facebook'&&!this.bridge;
      if((j.channel==='instagram'&&!igLocalVideo)||(j.channel==='tiktok'&&(payload.kind==='image'||this.bridge))){
        if(!this.bridge)throw Error('Public media delivery is not configured.');
        payload.asset.publicUrl=this.bridge.url(payload.asset);
      }else payload.asset.bytes=bytes;
    }
  }catch(e){j.status='failed';j.error=e.message;this.event(j,'Preflight failed before submitting to a provider.');this.save();return;}
  // From this point, any transport exception is ambiguous. Do not automatically retry.
  j.status='sending';this.event(j,'Live provider request started.');this.save();
  try{
    const result=await this.providers(j)[j.channel](account,payload);
    if(!result?.externalId||!['accepted','processing'].includes(result.status))throw Error('No authoritative provider receipt.');
    j.externalId=String(result.externalId);j.status=result.status;j.nextCheckAt=this.clock()+30000;j.error=null;
    this.event(j,result.status==='accepted'?'Provider accepted post and returned a receipt. Verify destination visibility.':'Provider returned a processing receipt.');
  }catch(e){if(restoreTikTokReceipt(j)){this.event(j,'TikTok upload outcome unconfirmed; checking existing receipt without resubmission.');}else{j.status='unknown';j.error='Submission outcome unconfirmed. '+String(e.message||'Provider request failed.').slice(0,250)+' Check the destination before resubmitting.';this.event(j,'Reconciliation required; automatic resubmission is blocked.');}}
  this.save();
 }
 async check(j){
  if(j.status!=='processing'||!j.externalId)throw Error('Only known processing receipts can be checked.');
  j.checks=(j.checks||0)+1;j.nextCheckAt=this.clock()+30000;this.save();
  try{
    const account=await this.oauth.credential(j.channel,j.account.id),p=this.providers(j);
    let result;
    if(j.channel==='tiktok'){
      const s=await p.tiktokStatus(account,j.externalId);
      result=s.status==='PUBLISH_COMPLETE'?{status:'processed',detail:'TikTok reports PUBLISH_COMPLETE.'}:s.status==='FAILED'?{status:'provider_failed',detail:'TikTok reports a failed publication.'}:{status:'processing',detail:'TikTok reports '+String(s.status||'processing')+'.'};
    }else if(j.channel==='youtube')result=await p.youtubeStatus(account,j.externalId);
    else if(j.channel==='facebook')result=await p.facebookStatus(account,j.externalId);
    else return;
    j.status=result.status;j.error=null;this.event(j,result.detail);
    if(j.channel==='youtube'&&j.status==='processed'&&j.payload.thumbnail&&!j.thumbnailStatus){
      // Persist the receipt before attempting the optional secondary operation.
      // A thumbnail failure must never make the video eligible for re-upload.
      j.thumbnailStatus='unconfirmed';j.error='Video processed; thumbnail application is not yet confirmed.';this.event(j,'Applying custom thumbnail to the existing video.');this.save();
      try{
        const asset=j.payload.thumbnail;
        await p.youtubeThumbnail(account,j.externalId,{...asset,bytes:this.loadAsset(asset.id)});
        j.thumbnailStatus='applied';j.error=null;this.event(j,'YouTube accepted the custom thumbnail.');
      }catch{
        j.thumbnailStatus='needs_attention';j.error='Video processed. Custom thumbnail could not be confirmed; check YouTube Studio. Do not re-upload the video.';this.event(j,j.error);
      }
    }
  }catch(e){j.error='Status check failed; receipt retained. Reconnect or check the destination.';this.event(j,j.error);}
  if(j.checks>=40&&j.status==='processing')this.event(j,'Automatic status checks paused. Use Check status or verify in the social account.');
  this.save();
 }
 async manualCheck(id){
  if(this.running)throw Error('The worker is busy. Try again shortly.');
  this.running=true;try{await this.check(this.find(id));return this.find(id);}finally{this.running=false;}
 }
 retry(id){const j=this.find(id);if(j.status!=='failed'||this.state.accounts[j.channel]?.id!==j.account.id)throw Error('Only preflight failures for the same account can be retried.');return super.retry(id);}
}

import {randomUUID} from 'node:crypto';
import {CHANNELS,validate,route} from '../public/model.mjs';

export class Hub {
  constructor(state,save=()=>{},clock=()=>Date.now()) {this.state=state;this.save=save;this.clock=clock;this.mode='simulation';}
  connect(id) {
    if(!CHANNELS[id]) throw Error('Unknown channel');
    this.state.accounts[id]={id:'demo-'+id,name:'Demo '+CHANNELS[id].name+' account',mode:'simulation'};
    this.save(); return this.state.accounts[id];
  }
  disconnect(id){delete this.state.accounts[id];this.save();}
  preview(draft,ids) {
    return ids.map(id=>({id,errors:validate(draft,id,!!this.state.accounts[id]),payload:route(draft,id)}));
  }
  submit(draft,ids,{key,at,confirmed=false,draftRevision}={}){
    if(!confirmed) throw Error('Confirm the destination accounts and content.');
    if(!key||typeof key!=='string'||key.length>100) throw Error('A valid idempotency key is required.');
    if(!Array.isArray(ids)||!ids.length||ids.some(id=>!CHANNELS[id])||new Set(ids).size!==ids.length)throw Error('Select distinct destinations.');
    const input=JSON.stringify({draft,ids,at:at||null});
    const prior=this.state.batches.find(b=>b.key===key);
    if(prior){if(prior.input!==input)throw Error('Idempotency key used for different content.');return prior;}
    const when=at?Date.parse(at):this.clock();
    if(!Number.isFinite(when)||(at&&when<=this.clock()))throw Error('Schedule must be in the future.');
    const checks=this.preview(draft,ids);
    if(checks.some(c=>c.errors.length))throw Error(checks.filter(c=>c.errors.length).map(c=>CHANNELS[c.id].name+': '+c.errors.join(' ')).join(' | '));
    const batch={id:randomUUID(),key,input,createdAt:new Date(this.clock()).toISOString(),mode:this.mode,jobs:checks.map(c=>({id:randomUUID(),channel:c.id,account:{...this.state.accounts[c.id]},payload:c.payload,caption:draft.variants?.[c.id]?.caption??draft.caption??'',dueAt:new Date(when).toISOString(),status:at?'scheduled':'queued',attempts:0,events:[]}))};
    // The queue owns an immutable copy once accepted, for every destination.
    // A newer saved draft (e.g. in another tab) must not be erased.
    const previousDraft=this.state.draft,previousRevision=this.state.draftRevision;
    const revision=previousRevision??0;
    const clearDraft=draftRevision===undefined||draftRevision===revision;
    if(clearDraft){this.state.draft=null;this.state.draftRevision=revision+1;}
    batch.draftCleared=clearDraft;batch.draftRevision=this.state.draftRevision??0;
    this.state.batches.unshift(batch);
    try{this.save();}catch(e){this.state.batches.shift();this.state.draft=previousDraft;this.state.draftRevision=previousRevision;throw e;}
    return batch;
  }
  tick(){
    let changed=false;
    for(const b of this.state.batches)for(const j of b.jobs){
      if(['scheduled','queued'].includes(j.status)&&Date.parse(j.dueAt)<=this.clock()){
        j.status='processing';j.attempts++;j.startedAt=this.clock();j.events.push({at:new Date(this.clock()).toISOString(),message:'Simulated upload started'});changed=true;
      }else if(j.status==='processing'&&this.clock()-j.startedAt>=900){
        const conn=this.state.accounts[j.channel];
        if(!conn||conn.id!==j.account.id){j.status='failed';j.error='Destination disconnected before publishing.';}
        else if(j.failDemo && j.attempts===1){j.status='failed';j.error='Simulated transient provider failure.';}
        else{j.status='simulated';j.externalId='demo:'+j.id;j.error=null;}
        j.events.push({at:new Date(this.clock()).toISOString(),message:j.error||'Simulated provider accepted content; nothing posted externally.'});changed=true;
      }
    }
    if(changed)this.save();
  }
  retry(id){const j=this.find(id);if(j.status!=='failed')throw Error('Only failed jobs can be retried.');if(!this.state.accounts[j.channel])throw Error('Reconnect the destination first.');j.status='queued';j.error=null;j.dueAt=new Date(this.clock()).toISOString();this.save();return j;}
  cancel(id){const j=this.find(id);if(!['queued','scheduled'].includes(j.status))throw Error('Only pending jobs can be canceled.');j.status='canceled';this.save();return j;}
  find(id){for(const b of this.state.batches)for(const j of b.jobs)if(j.id===id)return j;throw Error('Job not found.');}
}


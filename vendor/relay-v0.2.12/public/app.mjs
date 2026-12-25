import {CHANNELS,validate,kindOf,textFor,deliveryAsset,needsJpegCopy,linkedInVideoTitle,YOUTUBE_CATEGORIES,YOUTUBE_LANGUAGES,youtubeTags,youtubeTagLength,validYoutubeThumbnail} from './model.mjs';
import {renderStablePreview} from './preview.mjs';
const el=id=>document.getElementById(id),keys=Object.keys(CHANNELS);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const logo=id=>'<span class="logo '+id+'">'+({linkedin:'in',instagram:'IG',tiktok:'TT',facebook:'f',youtube:'YT'})[id]+'</span>';
const fmt=v=>new Date(v).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
const empty=()=>({caption:'',variants:{}});
async function api(path,data,raw=false){
 const opts=data===undefined?{}:{method:'POST',headers:{'X-Hub-Request':'local','Content-Type':raw?(data.type||'application/octet-stream'):'application/json'},body:raw?data:JSON.stringify(data)};
 const res=await fetch(path,opts);let out;try{out=await res.json()}catch{throw Error('Relay returned an unexpected response (HTTP '+res.status+'). Restart Relay and retry.');}if(!res.ok){const e=Error(out.error||'Request failed');if(out.diagnostic)e.diagnostic=out.diagnostic;throw e;}return out;
}
let state=await api('/api/state'),draft=state.draft||empty(),selected=['linkedin'],active='linkedin',view='compose',schedule=false,scheduledAt='',busy=false,toastTimer,creator=null,uploadError='',uploadStatus='';
let draftRevision=state.draftRevision??0, youtubeAdvancedOpen=false;
function resetComposer(){draft=empty();schedule=false;scheduledAt='';creator=null;uploadError='';uploadStatus='';youtubeAdvancedOpen=false;}
async function saveComposerDraft(value){const saved=await api('/api/draft',value);draftRevision=saved.draftRevision??draftRevision;}
let oauthIssue='';
function explainOAuthFailure(q){
 const stages={state:'The browser authorization session expired or did not match. Start a fresh connection.',consent:'The provider declined or canceled the login request.',code:'The provider did not return an authorization code.',exchange:'The provider could not exchange the authorization code.','meta-app-check':'Meta could not verify the developer App ID and App Secret.','meta-code':(state.localTest?'The developer app credential check passed, but ':'')+'Meta rejected the first authorization-code exchange.','meta-long-token':'Meta rejected the long-lived token exchange.','meta-permissions':'Meta could not read the granted permissions.','meta-pages':'Meta could not retrieve the authorized Pages.','meta-missing-scopes':'The login did not grant all required publishing permissions.','no-destinations':'No authorized account with publishing access was found.',identity:'The provider could not verify the authorized account.'};
 const stage=q.get('stage'),message=Object.hasOwn(stages,stage)?stages[stage]:'Authorization did not complete.';
 const details=[['HTTP','status'],['Provider error','code'],['Subcode','subcode']].map(([label,key])=>/^\d{1,9}$/.test(q.get(key)||'')?label+' '+q.get(key):'').filter(Boolean);
 const reasons={secret:'Meta reported an invalid app secret.',redirect:'Meta reported a redirect URI issue.','used-code':'Meta reported a used or expired authorization code.','app-id':'Meta reported an invalid application ID.','auth-code':'Meta reported an authorization code issue.','token-type':'Meta reported a token type issue.',temporary:'Meta reported an unknown or temporary API error.',permission:'Meta reported an access restriction.'};
 Object.assign(reasons,{'linkedin-scopes':'LinkedIn has not granted every requested scope. In Products, enable Share on LinkedIn and Sign In with LinkedIn using OpenID Connect. Check Auth for openid, profile and w_member_social.','linkedin-redirect':'LinkedIn rejected the redirect URI. In Auth, register the exact callback shown in Developer settings.','linkedin-client':'LinkedIn rejected this app or client ID. Check the app ID and product access in the developer portal.','linkedin-denied':'LinkedIn returned an access denial. Check whether authorization was canceled or account access restricted.','linkedin-temporary':'LinkedIn reported a server error. Retry from Connect OAuth.','linkedin-request':'LinkedIn reported an invalid authorization request. Check the registered callback and granted scopes.','linkedin-unknown':'LinkedIn did not provide a recognized error. Verify the granted scopes and callback.'});
 const reason=Object.hasOwn(reasons,q.get('reason'))?' '+reasons[q.get('reason')]:'';
 const trace=/^[A-Za-z0-9_-]{8,64}$/.test(q.get('trace')||'')?' Meta support trace: '+q.get('trace')+'.':'';
 const name=Object.hasOwn(CHANNELS,q.get('provider'))?CHANNELS[q.get('provider')].name:'Account';
 return name+': '+message+(details.length?' ('+details.join(' · ')+')':'')+reason+trace+' Your existing connection has not been removed.';
}
const isLive=()=>state.mode==='live',modeChip=()=>'<span class="chip">'+(isLive()?'LIVE MODE':'SIMULATION ONLY')+'</span>';
const privacyLabels={SELF_ONLY:'Only me',MUTUAL_FOLLOW_FRIENDS:'Friends',FOLLOWER_OF_CREATOR:'Followers',PUBLIC_TO_EVERYONE:'Everyone'};
function variant(id){return draft.variants[id]??={}}
function jobs(){return state.batches.flatMap(b=>b.jobs)}
function toast(m,error=false){el('toast').textContent=m;el('toast').className='show'+(error?' error':'');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el('toast').className='',4500)}
function heading(title,desc,action=''){return '<div class="page-heading"><div><h1>'+title+'</h1><p>'+desc+'</p></div>'+action+'</div>'}
function options(list,v){return list.map(([value,label])=>'<option value="'+esc(value)+'" '+(value===(v??'')?'selected':'')+'>'+esc(label)+'</option>').join('')}
function check(id,on,label,disabled=false){return '<label class="checkline"><input type="checkbox" id="'+id+'" '+(on?'checked ':'')+(disabled?'disabled':'')+'> '+label+'</label>'}
async function refresh(){state=await api('/api/state');el('queueCount').textContent=jobs().filter(j=>['scheduled','queued','preparing','sending','processing'].includes(j.status)).length||'';if(view==='queue')renderQueue()}
function render(){
 document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
 el('crumb').textContent={compose:'Compose',queue:'Publishing queue',accounts:'Connected accounts'}[view];
 el('modeTitle').textContent=isLive()?'Live mode':'Simulation mode';el('modeDescription').textContent=isLive()?(state.livePublish?'Real posting enabled':'Real posting disabled'):'No real social posts are sent.';
 if(view==='compose')renderCompose();else if(view==='accounts')renderAccounts();else renderQueue();
}
function renderCompose(){
 el('content').innerHTML='<div class="page">'+heading('Create a post','Prepare your content once. Tailor it to every destination.',modeChip())+
 '<div class="grid"><div class="panel"><section class="section"><div class="section-title"><h2>Destinations</h2><button class="quiet" data-action="accounts">Manage accounts</button></div><div class="channels">'+keys.map(id=>'<button class="channel '+(selected.includes(id)?'selected':'')+'" data-channel="'+id+'">'+logo(id)+CHANNELS[id].name+(selected.includes(id)?'<span class="check">✓</span>':'')+'</button>').join('')+'</div><p class="subtle" id="connectedSummary"></p></section>'+
 '<section class="section"><div class="section-title"><h2>Shared content</h2><button class="quiet" data-action="sample">Use sample text</button></div><label class="label" for="caption">Caption</label><textarea id="caption" placeholder="Write something worth sharing…">'+esc(draft.caption)+'</textarea><div class="count" id="charCount"></div><label class="label">Media</label><input id="upload" type="file" class="hidden" accept="image/*,video/mp4,video/quicktime,video/webm,.jpg,.jpeg,.png,.webp,.gif,.avif,.bmp,.heic,.heif,.mp4,.mov,.webm"><div id="assetArea"></div></section>'+
 '<section class="section"><div class="section-title"><h2>Customize for platforms</h2></div><div id="variantArea"></div></section><section class="section"><div class="section-title"><h2>Timing</h2></div>'+check('schedule',schedule,'Schedule for later')+'<div id="scheduleArea">'+(schedule?'<label class="label" for="scheduledAt">Your local date and time</label><input id="scheduledAt" type="datetime-local" value="'+esc(scheduledAt)+'">':'')+'</div></section>'+
 '<div class="actions"><button class="quiet" data-action="reset">Clear draft</button><div class="actions-right"><button class="secondary" data-action="save">Save draft</button><button class="primary" data-action="review" id="review">Review post</button></div></div></div>'+
 '<div class="panel"><div class="section-title"><h2>Post preview</h2><span class="subtle">Illustrative layout</span></div><div id="previewTabs"></div><div id="previewArea"></div><div class="section-title validation-title"><h2>Readiness check</h2><span class="subtle" id="readyCount"></span></div><div id="validation" class="validation"></div></div></div></div>';
 updateAsset();updateVariants();updatePreview();
}
function updateAsset(){
 if(!el('assetArea'))return;
 const a=draft.asset,requiresCopy=a&&selected.filter(id=>needsJpegCopy(draft,id)),info=a?.typeCorrected?'<div class="media-note">Detected '+esc(a.mime)+' from the file contents. Original filename: '+esc(a.originalName)+'.</div>':'';
 const canConvert=a?.kind==='image'&&a.mime!=='image/jpeg'&&!a.jpegCopy;
 const convert=canConvert?'<div class="media-note">'+(requiresCopy.length?'JPEG required for '+requiresCopy.map(id=>CHANNELS[id].name).join(', ')+'. ':'')+'Create a separate JPEG delivery copy (transparent areas become white; animated images use the first frame). The original stays unchanged.<button class="secondary" data-action="createJpeg" '+(busy?'disabled':'')+'>Create compatible JPEG</button></div>':'';
 const copy=a?.jpegCopy?'<div class="media-note success-note">Compatible JPEG copy ready. Destinations that need JPEG will automatically use it; the original is retained.</div>':'';
 el('assetArea').innerHTML=(a?'<div class="assetrow">'+(a.kind==='image'?'<img alt="Attached image" src="'+esc(a.url)+'">':'<video muted preload="metadata" src="'+esc(a.url)+'"></video>')+'<div><b>'+esc(a.name)+'</b><span class="subtle">'+esc(a.mime)+' · '+(a.size/1024/1024).toFixed(2)+' MB'+(Number.isFinite(a.duration)?' · '+a.duration.toFixed(1)+' sec':'')+'</span></div><button class="secondary" data-action="removeAsset" '+(busy?'disabled':'')+'>Remove</button></div>'+info+convert+copy:
 '<button class="drop" data-action="upload" '+(busy?'disabled':'')+'><span class="drop-icon">↑</span><strong>Choose an image or video</strong><span>JPEG, PNG, WebP, GIF, AVIF, BMP, MP4, MOV, WebM · 100 MB max</span></button>')+
 (uploadStatus?'<div class="media-note" role="status">'+esc(uploadStatus)+'</div>':'')+(uploadError?'<div class="media-error" role="alert"><b>Upload issue</b><p>'+esc(uploadError)+'</p><button class="secondary" data-action="upload" '+(busy?'disabled':'')+'>Choose another file</button></div>':'');
}
async function uploadFile(file){
 if(busy)return;busy=true;uploadError='';uploadStatus='Uploading '+file.name+'…';updateAsset();updatePreview();
 try{
  if(!file.size)throw Error('The selected file is empty.');
  if(file.size>100*1024*1024)throw Error('Maximum file size is 100 MB.');
  draft.asset=await api('/api/asset?name='+encodeURIComponent(file.name),file,true);
  uploadStatus='';
  toast(draft.asset.typeCorrected?'Image or media type detected and corrected. Asset attached.':'Asset attached successfully.');
 }catch(e){uploadStatus='';uploadError=e.message;toast(e.message,true)}
 finally{busy=false;updateAsset();if(el('variantArea'))updateVariants();updatePreview()}
}
async function createJpegCopy(){
 const original=draft.asset;if(busy||!original||original.kind!=='image'||original.jpegCopy)return;
 busy=true;uploadError='';uploadStatus='Preparing compatible JPEG copy…';updateAsset();updatePreview();
 let blobUrl;
 try{
  const response=await fetch(original.url,{cache:'no-store'});if(!response.ok)throw Error('Original image could not be retrieved.');
  const imageBlob=await response.blob();blobUrl=URL.createObjectURL(imageBlob);
  const image=new Image();image.src=blobUrl;
  try{await image.decode()}catch{throw Error('This image could not be decoded by your browser. Export it as JPEG or PNG and upload that file.');}
  const width=image.naturalWidth,height=image.naturalHeight;
  if(!width||!height||width*height>40000000)throw Error('Image is too large to convert safely. Resize it below 40 megapixels or export a JPEG.');
  const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext('2d');if(!ctx)throw Error('Image conversion is not available in this browser.');
  ctx.fillStyle='#ffffff';ctx.fillRect(0,0,width,height);ctx.drawImage(image,0,0,width,height);
  const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.94));
  if(!jpeg)throw Error('JPEG conversion failed.');
  const filename=original.name.replace(/\.[^.]+$/,'')+'-delivery.jpg',file=new File([jpeg],filename,{type:'image/jpeg'});
  const result=await api('/api/asset?name='+encodeURIComponent(filename)+'&derivedFrom='+encodeURIComponent(original.id),file,true);
  if(!result.original?.jpegCopy)throw Error('The server did not return a compatible copy. Restart the updated Relay server.');
  if(draft.asset?.id===original.id)draft.asset=result.original;
  uploadStatus='';toast('Compatible JPEG created. Original preserved.');
 }catch(e){uploadStatus='';uploadError=e.message;toast(e.message,true)}
 finally{if(blobUrl)URL.revokeObjectURL(blobUrl);busy=false;updateAsset();updatePreview()}
}
function youtubeAdvanced(v){
 const thumbnail=v.thumbnail;
 return '<details id="youtubeAdvanced" class="advanced-settings" '+(youtubeAdvancedOpen?'open':'')+'><summary>YouTube advanced settings</summary><div class="advanced-body">'+
 '<label class="label" for="ytTags">Tags (comma-separated)</label><input id="ytTags" value="'+esc(v.tags||'')+'" placeholder="e.g. business growth, marketing tips" maxlength="1000"><div id="ytTagCount" class="count">'+youtubeTagLength(youtubeTags(v.tags))+' / 500</div>'+
 '<div class="settings-grid"><div><label class="label" for="ytCategory">Category</label><select id="ytCategory">'+options(YOUTUBE_CATEGORIES,v.category||'22')+'</select></div><div><label class="label" for="ytLanguage">Title and description language</label><select id="ytLanguage">'+options(YOUTUBE_LANGUAGES,v.language||'')+'</select></div></div>'+
 '<label class="label" for="ytThumbnail">Custom thumbnail (optional)</label><input class="hidden" type="file" id="ytThumbnail" accept="image/jpeg,image/png,.jpg,.jpeg,.png">'+
 (thumbnail?'<div class="assetrow"><img src="'+esc(thumbnail.url)+'" alt="Custom thumbnail"><div><b>'+esc(thumbnail.name)+'</b><span class="subtle">'+(thumbnail.size/1024/1024).toFixed(2)+' MB</span></div><button class="secondary" data-action="removeThumbnail" '+(busy?'disabled':'')+'>Remove</button></div>':'<button class="secondary" data-action="chooseThumbnail" '+(busy?'disabled':'')+'>Choose thumbnail</button>')+
 '<p class="subtle">JPEG or PNG, up to 2 MB. YouTube channel eligibility and Shorts restrictions apply. Applied after video processing.</p>'+
 '<label class="label" for="ytLicense">License</label><select id="ytLicense">'+options([['youtube','Standard YouTube License'],['creativeCommon','Creative Commons Attribution']],v.license||'youtube')+'</select>'+
 check('ytPaidPromotion',v.paidPromotion,'Contains paid promotion')+check('ytEmbeddable',v.embeddable!==false,'Allow embedding')+check('ytNotifySubscribers',v.notifySubscribers!==false,'Notify subscribers on eligible publication')+
 '</div></details>';
}
async function uploadYoutubeThumbnail(file){
 if(busy)return;
 const before=draft;busy=true;youtubeAdvancedOpen=true;updateVariants();updatePreview();
 try{
  if(!file.size||file.size>2*1024*1024)throw Error('Choose a JPEG or PNG thumbnail up to 2 MB.');
  const a=await api('/api/asset?name='+encodeURIComponent(file.name),file,true);
  if(!validYoutubeThumbnail(a))throw Error('Choose a valid JPEG or PNG thumbnail.');
  if(draft===before){variant('youtube').thumbnail=a;toast('YouTube thumbnail attached.');}
 }catch(e){toast(e.message,true)}
 finally{busy=false;if(el('variantArea'))updateVariants();updatePreview();}
}
function youtubeReview(v){
 const category=YOUTUBE_CATEGORIES.find(([id])=>id===(v.category||'22'))?.[1]||'',language=YOUTUBE_LANGUAGES.find(([id])=>id===(v.language||''))?.[1]||'Not specified';
 return '<p>Title: '+esc(v.title)+' · '+esc(v.privacy)+'</p><p>Audience: '+(v.madeForKids?'Made for kids':'Not made for kids')+' · Synthetic content: '+(v.synthetic?'Yes':'No')+'</p><p>Category: '+esc(category)+' · Language: '+esc(language)+'</p>'+(youtubeTags(v.tags).length?'<p>Tags: '+esc(youtubeTags(v.tags).join(', '))+'</p>':'')+'<p>License: '+(v.license==='creativeCommon'?'Creative Commons Attribution':'Standard YouTube')+' · Paid promotion: '+(v.paidPromotion?'Yes':'No')+'</p><p>Embedding: '+(v.embeddable===false?'Off':'On')+' · Notify subscribers: '+(v.notifySubscribers===false?'Off':'On')+'</p>'+(v.thumbnail?'<p>Custom thumbnail: '+esc(v.thumbnail.name)+' (applied after processing)</p>':'');
}
function updateVariants(){
 if(!selected.includes(active))active=selected[0]||'linkedin';
 const v=draft.variants[active]||{},id=active;
 const tabs=selected.map(x=>'<button class="tab '+(x===active?'active':'')+'" data-tab="'+x+'">'+CHANNELS[x].name+'</button>').join('');
 let fields='<p class="subtle">Destination: '+CHANNELS[id].destination+'</p>';
 if(id==='linkedin'&&kindOf(draft)==='video')fields+='<label class="label" for="title">Video title (optional)</label><input id="title" maxlength="100" value="'+esc(v.title||'')+'" placeholder="e.g. Season’s greetings"><p class="subtle">Shown publicly beneath your video. Leave blank for no title.</p>';
 if(id==='youtube')fields='<label class="label" for="title">Video title</label><input id="title" maxlength="100" value="'+esc(v.title||'')+'" placeholder="Enter a video title"><label class="label" for="privacy">Visibility</label><select id="privacy">'+options([['','Choose visibility'],['private','Private'],['unlisted','Unlisted'],['public','Public']],v.privacy)+'</select><label class="label" for="audience">Audience</label><select id="audience">'+options([['','Select audience'],['yes','Made for kids'],['no','Not made for kids']],typeof v.madeForKids==='boolean'?(v.madeForKids?'yes':'no'):'')+'</select>'+check('synthetic',v.synthetic,'Contains realistic altered or synthetic content');
 if(id==='youtube')fields+=youtubeAdvanced(v);
 if(id==='tiktok'){
  const info=creator?.info,privacy=isLive()?(info?.privacyOptions||[]):Object.keys(privacyLabels);
  fields=(isLive()?'<div class="muted-box"><b>TikTok creator settings</b><p class="subtle">'+(info?'Posting as @'+esc(info.username)+' · maximum video '+esc(info.maxDuration)+' seconds':'Load authorized creator identity and available controls.')+'</p><button class="secondary" data-action="creator">Refresh creator settings</button></div>':'')+
   '<label class="label" for="privacy">Visibility</label><select id="privacy">'+options([['','Choose visibility'],...privacy.map(x=>[x,privacyLabels[x]||x])],v.privacy)+'</select>'+check('own',v.disclosure?.own,'Promotes my own brand')+check('paid',v.disclosure?.paid,'Paid third-party promotion')+check('ai',v.disclosure?.ai,'AI-generated content')+check('disclosure',v.disclosure?.confirmed,'I have reviewed these disclosure choices')+check('allowComment',v.allowComment,'Allow comments',!!info?.commentDisabled)+check('allowDuet',v.allowDuet,'Allow Duet (video)',!!info?.duetDisabled)+check('allowStitch',v.allowStitch,'Allow Stitch (video)',!!info?.stitchDisabled);
 }
 el('variantArea').innerHTML=selected.length?'<div class="tabs">'+tabs+'</div>'+check('override',v.caption!==undefined,'Use a custom caption for '+CHANNELS[id].name)+(v.caption!==undefined?'<textarea id="customCaption" placeholder="Customize the caption">'+esc(v.caption)+'</textarea>':'<div class="muted-box subtle">Using the shared caption.</div>')+fields:'<p>Choose at least one destination.</p>';
 if(el('youtubeAdvanced'))el('youtubeAdvanced').ontoggle=e=>{if(e.target.isConnected)youtubeAdvancedOpen=e.target.open;};
}
function issues(id){
 const r=validate(draft,id,!!state.accounts[id]);
 if(isLive()){
  if(!state.livePublish)r.push('Live posting is disabled in .env.');
   if(id==='instagram'&&draft.asset&&!state.publicMedia&&!(draft.asset.kind==='video'&&state.accounts.instagram?.loginMode==='facebook'))r.push('Instagram photos require a public HTTPS media URL; local Reel uploads require an Instagram account connected via Facebook.');
  if(id==='tiktok'&&draft.asset&&!state.publicMedia&&draft.asset.kind==='image')r.push('TikTok photos require a verified public HTTPS media URL.');
  if(id==='tiktok'&&draft.asset&&!state.publicMedia&&draft.asset.kind==='video'&&(draft.asset.mime!=='video/mp4'||draft.asset.size>64*1024*1024))r.push('Use an MP4 up to 64 MB for the local TikTok video test.');
  if(state.localTest&&schedule)r.push('Local live tests must be published immediately.');
  if(id==='youtube'&&typeof draft.variants.youtube?.madeForKids!=='boolean')r.push('Select the child-audience setting.');
  if(id==='tiktok'){
   if(!creator)r.push('Load current TikTok creator settings.');
   else if(!creator.info.privacyOptions.includes(draft.variants.tiktok?.privacy))r.push('Choose an allowed privacy level.');
   if(schedule)r.push('TikTok direct posting must be immediate.');
   if(draft.asset?.kind==='video'&&(!Number.isFinite(draft.asset.duration)||draft.asset.duration<=0||draft.asset.duration>(creator?.info.maxDuration||Infinity)))r.push('Check MP4 duration against the creator limit.');
  }
 }
 return r;
}
function updatePreview(){
 if(!el('charCount'))return;
 el('charCount').textContent=draft.caption.length.toLocaleString()+' characters';
 el('connectedSummary').textContent=selected.filter(id=>state.accounts[id]).length+' of '+selected.length+' selected accounts connected.';
 const tabKey=JSON.stringify([selected,active]);if(el('previewTabs').dataset.key!==tabKey){el('previewTabs').innerHTML='<div class="tabs">'+selected.map(id=>'<button class="tab '+(active===id?'active':'')+'" data-tab="'+id+'">'+CHANNELS[id].name+'</button>').join('')+'</div>';el('previewTabs').dataset.key=tabKey;}
 const c=CHANNELS[active],a=deliveryAsset(draft,active),v=draft.variants[active]||{},text=textFor(draft,active);
 renderStablePreview(el('previewArea'),selected.length?{channel:active,asset:a,accountName:state.accounts[active]?.name||'Unconnected account',destination:c.destination,caption:text,title:active==='youtube'?v.title:active==='linkedin'?linkedInVideoTitle(draft):'',fields:c.fields,count:text.length+'/'+c.max}:null);
 el('validation').innerHTML=selected.map(id=>{const err=issues(id);return '<div class="validation-row">'+logo(id)+'<div class="desc"><b>'+CHANNELS[id].name+'</b><small>'+esc(err.length?err.join(' '):CHANNELS[id].destination+' · '+kindOf(draft)+(deliveryAsset(draft,id)?.derivedFrom?' · compatible JPEG':''))+'</small></div><span class="'+(err.length?'warn':'ok')+'">'+(err.length?'Needs input':'Ready')+'</span></div>'}).join('');
 const ready=selected.filter(id=>!issues(id).length).length;el('readyCount').textContent=ready+' / '+selected.length+' ready';el('review').disabled=busy||!selected.length||ready!==selected.length;
}
function renderAccounts(){
 const banner=isLive()?(state.localTest?'Local live test: real provider requests. Only authorize posts to your own test accounts.':state.livePublish?'Real connections are active when authorized. Verify the destination before sending.':'Live connection setup is enabled; posting is locked until HUB_LIVE_PUBLISH=1.'):'Demo connections only. Switch to live mode using local configuration.';
 el('content').innerHTML='<div class="page">'+heading('Connected accounts','Choose the exact destination for each network.',isLive()?modeChip():'<button class="primary" data-action="connectAll">Connect all demo accounts</button>')+'<div class="notice">'+banner+'</div>'+(oauthIssue?'<div class="notice" role="alert"><b>Connection failed</b><p>'+esc(oauthIssue)+'</p></div>':'')+'<div class="account-list">'+keys.map(id=>{
 const a=state.accounts[id],cfg=state.providerConfig?.[id],choices=state.choices?.[id]||[];
 const select=choices.length?'<div class="muted-box"><b>Select authorized account</b>'+choices.map(c=>'<div class="checkline"><button class="secondary" data-action="selectAccount" data-id="'+id+'" data-choice="'+esc(c.id)+'">'+esc(c.name)+'</button></div>').join('')+'</div>':'';
 const developerSetup=state.localTest&&!a&&id!=='facebook';
 const controls=isLive()?(cfg?.developerToken?'<button class="primary" data-action="facebookToken">'+(a?'Reconnect test token':'Connect real test account')+'</button> ':developerSetup&&!cfg?.configured?'<button class="primary" data-action="setupProvider" data-id="'+id+'">Set up developer app</button> ':'<button class="primary" data-action="oauth" data-id="'+id+'" '+(!cfg?.configured?'disabled':'')+'>'+(a?(state.localTest?'Reconnect OAuth':'Reconnect'):(state.localTest?'Connect OAuth':'Connect'))+'</button> ')+(developerSetup&&cfg?.configured?'<button class="secondary" data-action="setupProvider" data-id="'+id+'">Developer settings</button> ':'')+(a?'<button class="secondary" data-action="disconnect" data-id="'+id+'">Disconnect</button>':''):'<button class="'+(a?'secondary':'primary')+'" data-action="'+(a?'disconnect':'connect')+'" data-id="'+id+'">'+(a?'Disconnect':'Connect demo')+'</button>';
 return '<div class="panel"><div class="account-title">'+logo(id)+'<div><h2>'+CHANNELS[id].name+'</h2><span class="subtle">'+esc(CHANNELS[id].destination)+'</span></div><span class="pill '+(a?'connected':'')+'">'+(a?(isLive()?(a.credentialSource==='developer-token'?'Test token':'Authorized'):'Demo linked'):'Not linked')+'</span></div><div class="account-info"><b>'+esc(a?.name||'No account selected')+'</b><p>'+esc(a?.kind||CHANNELS[id].kinds.join(' · '))+'</p></div>'+select+controls+(isLive()&&!developerSetup&&cfg?.reason?'<p class="subtle">'+esc(cfg.reason)+'</p>':'')+'</div>';
 }).join('')+'</div></div>';
}
function renderQueue(){
 const all=jobs(),statusLabel={simulated:'Simulated success',accepted:'Provider accepted',processed:'Provider processed',unknown:'Needs reconciliation',provider_failed:'Provider failed'};
 const counts=[['Pending',all.filter(j=>['scheduled','queued'].includes(j.status)).length],['In progress',all.filter(j=>['preparing','sending','processing'].includes(j.status)).length],[isLive()?'Provider receipts':'Simulated success',all.filter(j=>isLive()?['accepted','processed'].includes(j.status):j.status==='simulated').length],['Needs attention',all.filter(j=>['failed','unknown','provider_failed'].includes(j.status)).length]];
 el('content').innerHTML='<div class="page">'+heading('Publishing queue','Track each destination independently.','<button class="primary" data-action="compose">New post</button>')+'<div class="stats">'+counts.map(([label,n])=>'<div class="panel stat"><strong>'+n+'</strong><span class="subtle">'+label+'</span></div>').join('')+'</div><div class="panel"><div class="section-title"><h2>Publish activity</h2>'+modeChip()+'</div>'+
 (all.length?all.map(j=>'<div class="job">'+logo(j.channel)+'<div><b>'+CHANNELS[j.channel].name+' · '+esc(j.account.name)+'</b><p>'+esc(j.caption||j.payload.title||'Media post')+'</p><small class="subtle">'+esc(j.error||fmt(j.dueAt))+'</small></div><span class="pill '+esc(j.status)+'">'+esc(statusLabel[j.status]||j.status)+'</span><div class="job-actions"><button class="secondary" data-action="details" data-id="'+j.id+'">Details</button>'+(['queued','scheduled'].includes(j.status)?'<button class="secondary" data-action="cancel" data-id="'+j.id+'">Cancel</button>':j.status==='failed'?'<button class="secondary" data-action="retry" data-id="'+j.id+'">Retry</button>':j.status==='processing'&&isLive()?'<button class="secondary" data-action="check" data-id="'+j.id+'">Check status</button>':'')+'</div></div>').join(''):'<div class="empty">No publishing activity yet.</div>')+'</div></div>';
}
function dialog(html){el('dialogBody').innerHTML=html;el('dialog').showModal()}
const developerGuides={
 linkedin:{url:'https://www.linkedin.com/developers/apps',text:'Create a separate developer app. Enable Sign In with LinkedIn using OpenID Connect and Share on LinkedIn. Under Auth, register the exact callback below. This lab tests member posting; company Pages require additional approval.'},
 youtube:{url:'https://console.cloud.google.com/apis/credentials',text:'Create a separate Google Cloud project, enable YouTube Data API v3, add your Google account as an OAuth test user, then create a Web application OAuth client with the exact redirect URI below.'},
 tiktok:{url:'https://developers.tiktok.com/apps/',text:'Create a desktop test app and enable Login Kit, Content Posting API and Direct Post. Request user.info.basic and video.publish, configure the callback, and add your test account. Test MP4 video posts privately; photos need a verified public media URL.'},
 instagram:{url:'https://developers.facebook.com/apps/',text:'Use an unpublished Meta app with Instagram API with Facebook Login for Business. Link a professional Instagram account to a Facebook Page. Create a User Access Token configuration with instagram_basic, instagram_content_publish, pages_show_list and pages_read_engagement. Local Reel upload is supported by this method; photos still need public HTTPS media.'}
};
function setupProvider(id){
 if(!state.localTest||state.accounts[id]||!Object.hasOwn(developerGuides,id))return;
 const g=developerGuides[id],callback=state.providerConfig[id].redirect;
 dialog('<h2>Set up '+esc(CHANNELS[id].name)+' test app</h2><p>'+esc(g.text)+'</p><p><a href="'+g.url+'" target="_blank" rel="noopener noreferrer">Open developer portal</a></p><label class="label" for="providerCallback">OAuth redirect URI</label><input id="providerCallback" readonly value="'+esc(callback)+'"><button class="secondary" id="copyProviderCallback">Copy callback</button>'+(id==='instagram'?'<div class="checkline"><label><input type="checkbox" id="reuseMeta"> Use Relay’s existing Facebook developer app (only if your Instagram configuration was created in the same app).</label></div><label class="label" for="providerConfigurationId">Instagram login configuration ID</label><input id="providerConfigurationId" autocomplete="off" inputmode="numeric">':'')+'<label class="label" for="providerClientId">App / client ID</label><input id="providerClientId" autocomplete="off" spellcheck="false"><label class="label" for="providerSecret">App / client secret</label><input id="providerSecret" type="password" autocomplete="off" spellcheck="false"><div class="checkline"><label><input type="checkbox" id="providerConfirmed"> I have configured this test app, the required permissions and the callback.</label></div><p class="subtle">Developer-only setup. Credentials stay on your computer and are never shown to customers. This does not post anything.</p><button class="primary" id="saveProviderConfig">Save and enable OAuth</button><div id="providerSetupError" role="alert" class="subtle"></div>');
 el('copyProviderCallback').onclick=async()=>{try{await navigator.clipboard.writeText(callback);toast('Callback copied.');}catch{el('providerCallback').select();toast('Select and copy the callback.');}};
 if(id==='instagram')el('reuseMeta').onchange=()=>{const reuse=el('reuseMeta').checked;for(const k of ['providerClientId','providerSecret']){el(k).disabled=reuse;if(reuse)el(k).value='';}};
 el('saveProviderConfig').onclick=async()=>{const b=el('saveProviderConfig'),secret=el('providerSecret'),data={id,clientId:el('providerClientId').value,secret:secret.value,confirmed:el('providerConfirmed').checked,...(id==='instagram'?{reuseFacebook:el('reuseMeta').checked,configurationId:el('providerConfigurationId').value}:{})};b.disabled=true;el('providerSetupError').textContent='';try{await api('/api/test/provider-config',data);secret.value='';el('dialog').close();await refresh();renderAccounts();toast('Developer app configured. Connect OAuth when ready.');}catch(e){el('providerSetupError').textContent=e.message;b.disabled=false;}finally{data.secret='';}};
}
function review(){
 if(selected.some(id=>issues(id).length))throw Error('Resolve readiness issues first.');
 if(schedule&&(!scheduledAt||new Date(scheduledAt).getTime()<=Date.now()))throw Error('Select a future date and time.');
 const at=schedule?new Date(scheduledAt).toISOString():null;
 const data={draft:structuredClone(draft),draftRevision,channels:[...selected],key:crypto.randomUUID(),at,confirmed:true,confirmLive:isLive(),accountIds:Object.fromEntries(selected.map(id=>[id,state.accounts[id].id]))};
 if(isLive()&&selected.includes('tiktok')){data.tiktokTicket=creator.ticket;data.tiktokConsent=true;}
 dialog('<h2>Review '+(isLive()?'live':'simulated')+' publication</h2><p>'+(at?'Scheduled for '+esc(fmt(at)):'Publish now')+'. '+(isLive()?'Real content will be sent to the accounts below.':'No external posts are created.')+'</p><div class="validation">'+selected.map(id=>'<div class="validation-row">'+logo(id)+'<div class="desc"><b>'+CHANNELS[id].name+' · '+esc(state.accounts[id].name)+'</b><small>'+esc(kindOf(draft))+' · '+esc(deliveryAsset(draft,id)?.name||'Text only')+'</small><p>'+esc(textFor(draft,id))+'</p>'+(id==='linkedin'&&kindOf(draft)==='video'?'<p>Video title: '+esc(linkedInVideoTitle(draft)||'None')+'</p>':'')+(id==='youtube'?youtubeReview(draft.variants.youtube):id==='tiktok'?'<p>Creator: @'+esc(creator?.info.username||'Demo')+' · '+esc(draft.variants.tiktok.privacy)+'</p>':'')+'</div><span class="ok">Ready</span></div>').join('')+'</div>'+check('confirm',false,isLive()?'I authorize these exact real posts, including TikTok consent if selected.':'I have reviewed all selected accounts and previews.')+'<button id="submit" class="primary" disabled>'+(isLive()?'Authorize real publication':'Confirm simulation')+'</button>');
 el('confirm').onchange=e=>el('submit').disabled=!e.target.checked;
 el('submit').onclick=async()=>{
  const submit=el('submit'),confirm=el('confirm'),modal=el('dialog'),close=el('closeDialog');
  const cancel=e=>e.preventDefault();submit.disabled=true;confirm.disabled=true;close.disabled=true;modal.addEventListener('cancel',cancel);
  let batch;try{batch=await api('/api/publish',data);}catch(e){toast(e.message,true);submit.disabled=false;confirm.disabled=false;return;}finally{close.disabled=false;modal.removeEventListener('cancel',cancel);}
  // Queue acceptance is distinct from delivery confirmation. A refresh error
  // must never turn an accepted batch back into an editable submission.
  resetComposer();if(batch.draftCleared)draftRevision=batch.draftRevision??draftRevision;
  if(!state.batches.some(b=>b.id===batch.id))state.batches.unshift(batch);
  modal.close();view='queue';render();
  try{await refresh();toast(isLive()?'Submitted to live queue. Compose cleared; check provider receipts.':'Submitted to simulation queue. Compose cleared.');}catch{toast('Post submitted and Compose cleared. Refresh the queue to check delivery.',true);}
 };
}
document.addEventListener('click',async e=>{
 const b=e.target.closest('button');if(!b)return;
 try{
  if(b.dataset.view){view=b.dataset.view;await refresh();render();return}
  if(b.dataset.channel){const id=b.dataset.channel;selected=selected.includes(id)?selected.filter(x=>x!==id):[...selected,id];if(selected.includes(id))active=id;for(const button of document.querySelectorAll('button[data-channel]')){const channel=button.dataset.channel,on=selected.includes(channel);button.classList.toggle('selected',on);button.innerHTML=logo(channel)+CHANNELS[channel].name+(on?'<span class="check">✓</span>':'');}updateAsset();updateVariants();updatePreview();return}
  if(b.dataset.tab){active=b.dataset.tab;updateVariants();updatePreview();return}
  const id=b.dataset.id;
  switch(b.dataset.action){
   case 'accounts':view='accounts';await refresh();render();break;
   case 'compose':view='compose';render();break;
   case 'connectAll':for(const x of keys)await api('/api/connect',{id:x});await refresh();render();toast('All five demo accounts linked.');break;
   case 'connect':await api('/api/connect',{id});await refresh();render();toast('Demo account linked.');break;
    case 'setupProvider':setupProvider(id);break;
    case 'oauth':{await saveComposerDraft(draft);try{const r=await api('/api/oauth/start',{id});window.location.assign(r.url);}catch(e){if(e.diagnostic){oauthIssue=explainOAuthFailure(new URLSearchParams({provider:id,...e.diagnostic}));renderAccounts();toast(oauthIssue,true);}else throw e;}break;}
   case 'facebookToken':{
    dialog('<h2>Connect real Facebook test account</h2><p>Generate a USER token for your authorized developer app in <a href="https://developers.facebook.com/tools/explorer/" target="_blank" rel="noopener noreferrer">Meta Graph API Explorer</a>. Grant pages_show_list, pages_read_engagement and pages_manage_posts. Paste it only here, not in chat. Relay will verify your eligible Pages and encrypt the selected Page token.</p><label class="label" for="fbToken">User access token</label><input id="fbToken" type="password" autocomplete="off" spellcheck="false"><button id="verifyFbToken" class="primary">Verify real account</button><p class="subtle">Test-only authorization. It does not test Relay’s web OAuth callback.</p>');
    el('verifyFbToken').onclick=async()=>{const input=el('fbToken'),token=input.value.trim();input.value='';if(!token)return toast('Enter a user access token.',true);el('verifyFbToken').disabled=true;try{await api('/api/test/facebook-token',{token});el('dialog').close();await refresh();render();toast('Verified real Facebook Pages. Select your test Page.');}catch(e){toast(e.message,true);el('verifyFbToken').disabled=false;}};
    break;
   }
   case 'selectAccount':await api('/api/oauth/select',{id,accountId:b.dataset.choice});if(id==='tiktok')creator=null;await refresh();render();toast('Authorized destination selected.');break;
   case 'disconnect':await api('/api/disconnect',{id});if(id==='tiktok')creator=null;await refresh();render();toast('Account disconnected locally.');break;
   case 'creator':{creator=await api('/api/tiktok/creator',{});const v=variant('tiktok');v.privacy='';v.disclosure??={};v.disclosure.confirmed=false;if(creator.info.commentDisabled)v.allowComment=false;if(creator.info.duetDisabled)v.allowDuet=false;if(creator.info.stitchDisabled)v.allowStitch=false;updateVariants();updatePreview();toast('Creator settings refreshed.');break;}
   case 'sample':draft.caption='Good ideas deserve to be seen. We are building a better way to turn business insights into action. What is your next big move? #BusinessGrowth #Innovation';el('caption').value=draft.caption;updatePreview();break;
   case 'upload':if(!busy)el('upload').click();break; case 'createJpeg':await createJpegCopy();break;
   case 'chooseThumbnail':if(!busy)el('ytThumbnail')?.click();break;
   case 'removeThumbnail':if(!busy){delete variant('youtube').thumbnail;updateVariants();updatePreview();}break;
   case 'removeAsset':if(!busy){delete draft.asset;uploadError='';uploadStatus='';updateAsset();updateVariants();updatePreview();}break;
   case 'save':await saveComposerDraft(draft);toast('Draft saved locally.');break;
   case 'reset':dialog('<h2>Clear draft?</h2><p>Publishing history will not change.</p><button class="primary" id="resetConfirm">Clear draft</button>');el('resetConfirm').onclick=async()=>{try{await saveComposerDraft(empty());resetComposer();el('dialog').close();renderCompose();toast('Draft cleared.');}catch(e){toast(e.message,true);}};break;
   case 'review':review();break;
   case 'details':{const j=jobs().find(x=>x.id===id);dialog('<h2>'+CHANNELS[j.channel].name+' delivery</h2><p>Status: '+esc(j.status)+' · Attempts: '+j.attempts+'</p><p>Provider receipt: '+esc(j.externalId||'Not received')+'</p><p>'+esc(j.error||'')+'</p><label class="label">Mapped payload</label><pre>'+esc(JSON.stringify(j.payload,null,2))+'</pre><label class="label">Events</label><pre>'+esc(JSON.stringify(j.events,null,2))+'</pre>');break}
   case 'retry':await api('/api/retry',{id});await refresh();toast('Retry queued.');break;
   case 'cancel':await api('/api/cancel',{id});await refresh();toast('Job canceled.');break;
   case 'check':await api('/api/check',{id});await refresh();toast('Provider status checked.');break;
  }
 }catch(e){toast(e.message,true)}
});
document.addEventListener('input',e=>{
 const t=e.target,id=t.id;
 if(id==='caption'){draft.caption=t.value;updatePreview()}
 if(id==='customCaption'){variant(active).caption=t.value;updatePreview()}
 if(id==='title'){variant(active).title=t.value;updatePreview()}
 if(id==='ytTags'){variant('youtube').tags=t.value;el('ytTagCount').textContent=youtubeTagLength(youtubeTags(t.value))+' / 500';updatePreview()}
 if(id==='scheduledAt')scheduledAt=t.value;
});
document.addEventListener('change',async e=>{
 const t=e.target,id=t.id;
 if(id==='upload'&&t.files[0]){const file=t.files[0];t.value='';await uploadFile(file);}
 if(id==='ytThumbnail'&&t.files[0]){const file=t.files[0];t.value='';await uploadYoutubeThumbnail(file);}
 const ytSelect={ytCategory:'category',ytLanguage:'language',ytLicense:'license'},ytToggle={ytPaidPromotion:'paidPromotion',ytEmbeddable:'embeddable',ytNotifySubscribers:'notifySubscribers'};
 if(Object.hasOwn(ytSelect,id)){variant('youtube')[ytSelect[id]]=t.value;updatePreview();}
 if(Object.hasOwn(ytToggle,id)){variant('youtube')[ytToggle[id]]=t.checked;updatePreview();}
 if(id==='override'){if(t.checked)variant(active).caption=draft.caption;else delete variant(active).caption;updateVariants();updatePreview()}
 if(id==='schedule'){schedule=t.checked;el('scheduleArea').innerHTML=schedule?'<label class="label" for="scheduledAt">Your local date and time</label><input id="scheduledAt" type="datetime-local" value="'+esc(scheduledAt)+'">':'';updatePreview()}
 if(id==='privacy'){variant(active).privacy=t.value;updatePreview()}
 if(id==='audience'){if(t.value==='')delete variant(active).madeForKids;else variant(active).madeForKids=t.value==='yes';updatePreview()}
 if(['synthetic','allowComment','allowDuet','allowStitch'].includes(id)){variant(active)[id]=t.checked;updatePreview()}
 if(['own','paid','ai','disclosure'].includes(id)){const v=variant('tiktok');v.disclosure??={};if(id==='disclosure')v.disclosure.confirmed=t.checked;else{v.disclosure[id]=t.checked;v.disclosure.confirmed=false;el('disclosure').checked=false}updatePreview()}
});
el('help').onclick=()=>dialog('<h2>How Relay works</h2><p>Connect accounts, select destinations, attach content and review the platform-specific fields. Confirm the post, then inspect the receipt in the queue.</p><div class="notice">'+(isLive()?'Real publishing requires approved developer credentials, scopes and explicit consent. Unknown outcomes cannot be retried automatically.':'Simulation creates no external posts.')+'</div>');
el('closeDialog').onclick=()=>el('dialog').close();
const callback=new URLSearchParams(location.search);if(callback.has('oauth')){view='accounts';if(callback.get('oauth')==='failed')oauthIssue=explainOAuthFailure(callback);history.replaceState(null,'','/');}render();
if(callback.get('oauth')==='ready')toast('Authorization received. Select the destination account.');
if(callback.get('oauth')==='failed')toast(oauthIssue,true);
await refresh();setInterval(()=>refresh().catch(()=>{}),2200);


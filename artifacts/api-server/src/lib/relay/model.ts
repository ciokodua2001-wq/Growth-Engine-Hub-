// Ported verbatim from vendor/relay-v0.2.12/public/model.mjs (Relay v0.2.12).
// @ts-nocheck
export const CHANNELS = {
  linkedin: {name:'LinkedIn', glyph:'in', color:'#0a66c2', kinds:['text','image','video'], max:3000, destination:'Member or company feed', fields:'commentary + media URN'},
  instagram:{name:'Instagram',glyph:'◎',color:'#d54b83',kinds:['image','video'],max:2200,destination:'Photo feed / Reel',fields:'caption + media container'},
  tiktok:{name:'TikTok',glyph:'♪',color:'#172028',kinds:['image','video'],max:2200,destination:'Photo post / video',fields:'title / description + media'},
  facebook:{name:'Facebook',glyph:'f',color:'#1877f2',kinds:['text','image','video'],max:63206,destination:'Business Page',fields:'message / description + media'},
  youtube:{name:'YouTube',glyph:'▶',color:'#e33442',kinds:['video'],max:5000,destination:'Channel video / eligible Short',fields:'video title + description'}
};
export const kindOf = draft => draft.asset?.kind || 'text';
export const textFor = (draft,id) => draft.variants?.[id]?.caption ?? draft.caption ?? '';
export const linkedInVideoTitle=draft=>kindOf(draft)==='video'&&typeof draft.variants?.linkedin?.title==='string'?draft.variants.linkedin.title.trim():'';
export const YOUTUBE_CATEGORIES=[['22','People & Blogs'],['1','Film & Animation'],['2','Autos & Vehicles'],['10','Music'],['15','Pets & Animals'],['17','Sports'],['19','Travel & Events'],['20','Gaming'],['23','Comedy'],['24','Entertainment'],['25','News & Politics'],['26','How-to & Style'],['27','Education'],['28','Science & Technology'],['29','Nonprofits & Activism']];
export const YOUTUBE_LANGUAGES=[['','Not specified'],['en','English'],['en-CA','English (Canada)'],['en-US','English (US)'],['en-GB','English (UK)'],['fr','French'],['fr-CA','French (Canada)'],['es','Spanish'],['pt','Portuguese'],['de','German'],['it','Italian'],['ar','Arabic'],['hi','Hindi'],['ja','Japanese'],['ko','Korean'],['zh-Hans','Chinese (Simplified)'],['zh-Hant','Chinese (Traditional)']];
export const youtubeTags=value=>typeof value==='string'?[...new Set(value.split(/[,\n]/).map(x=>x.trim()).filter(Boolean))]:[];
export const youtubeTagLength=tags=>tags.reduce((n,t,i)=>n+t.length+(i?1:0)+(/\s/.test(t)?2:0),0);
export const validYoutubeThumbnail=a=>a?.kind==='image'&&['image/jpeg','image/png'].includes(a.mime)&&Number.isFinite(a.size)&&a.size>0&&a.size<=2*1024*1024&&!!a.id;
export function youtubeSettingsErrors(v={}){
 const errors=[],tags=youtubeTags(v.tags);
 if(v.tags!==undefined&&(typeof v.tags!=='string'||tags.some(t=>t.length>100||t.length===1)||youtubeTagLength(tags)>500))errors.push('YouTube tags must be 2–100 characters each, with a combined limit of 500 characters (including separators and spaces in quotes).');
 if(v.category!==undefined&&!YOUTUBE_CATEGORIES.some(([id])=>id===v.category))errors.push('Choose a valid YouTube category.');
 if(v.language!==undefined&&!YOUTUBE_LANGUAGES.some(([id])=>id===v.language))errors.push('Choose a valid YouTube metadata language.');
 if(v.license!==undefined&&!['youtube','creativeCommon'].includes(v.license))errors.push('Choose a valid YouTube license.');
 for(const key of ['paidPromotion','embeddable','notifySubscribers'])if(v[key]!==undefined&&typeof v[key]!=='boolean')errors.push('Invalid YouTube setting: '+key+'.');
 if(v.thumbnail!==undefined&&!validYoutubeThumbnail(v.thumbnail))errors.push('Custom thumbnail must be a JPEG or PNG up to 2 MB.');
 return errors;
}
export const IMAGE_FORMATS={
  linkedin:['image/jpeg','image/png'],instagram:['image/jpeg'],tiktok:['image/jpeg','image/webp'],facebook:['image/jpeg','image/png'],youtube:[]
};
export function deliveryAsset(draft,id){
  const a=draft.asset;if(!a||a.kind!=='image')return a||null;
  const formats=IMAGE_FORMATS[id]||[];
  if(formats.includes(a.mime))return a;
  if(a.jpegCopy?.kind==='image'&&a.jpegCopy?.mime==='image/jpeg'&&formats.includes(a.jpegCopy.mime))return a.jpegCopy;
  return a;
}
export function needsJpegCopy(draft,id){
  return draft.asset?.kind==='image'&&CHANNELS[id]?.kinds.includes('image')&&!IMAGE_FORMATS[id]?.includes(deliveryAsset(draft,id)?.mime);
}
export function validate(draft,id,connected=true) {
  const c=CHANNELS[id], kind=kindOf(draft), text=textFor(draft,id), errors=[];
  if(!c) return ['Unknown destination.'];
  if(!connected) errors.push('Connect a destination account.');
  if(!c.kinds.includes(kind)) errors.push(kind==='text'?'Media is required.':kind==='image'?'A video is required.':'Unsupported media type.');
  if(kind==='text' && c.kinds.includes('text') && (typeof text!=='string'||!text.trim())) errors.push('Write a post.');
  if(typeof text!=='string' || text.length>c.max) errors.push('Caption exceeds the hub limit of '+c.max.toLocaleString()+' characters.');
  if(id==='linkedin'&&kind==='video'&&draft.variants?.linkedin?.title!==undefined&&(typeof draft.variants.linkedin.title!=='string'||draft.variants.linkedin.title.length>100))errors.push('LinkedIn video title must be 100 characters or fewer.');
  if(id==='youtube' && (!draft.variants?.youtube?.title?.trim() || draft.variants.youtube.title.length>100)) errors.push('Enter a YouTube title (1–100 characters).');
  if(id==='youtube' && !['private','unlisted','public'].includes(draft.variants?.youtube?.privacy)) errors.push('Choose YouTube visibility.');
  if(id==='youtube')errors.push(...youtubeSettingsErrors(draft.variants?.youtube));
  if(id==='tiktok' && !['SELF_ONLY','PUBLIC_TO_EVERYONE','MUTUAL_FOLLOW_FRIENDS','FOLLOWER_OF_CREATOR'].includes(draft.variants?.tiktok?.privacy)) errors.push('Choose TikTok visibility.');
  if(id==='tiktok' && !draft.variants?.tiktok?.disclosure?.confirmed) errors.push('Confirm content disclosure choices.');
  if(id==='tiktok' && kind==='image' && text.length>2200) errors.push('Photo description exceeds 2,200 characters.');
  if(id==='tiktok' && draft.variants?.tiktok?.disclosure?.paid && draft.variants?.tiktok?.privacy==='SELF_ONLY') errors.push('Paid partnership cannot be private.');
  if(needsJpegCopy(draft,id)) errors.push('Create a compatible JPEG copy from the attached image.');

  if(kind==='video' && draft.asset.mime!=='video/mp4') errors.push('Use MP4 for video delivery in this prototype. Other files can be previewed.');
  if(draft.asset && (!['image','video'].includes(kind)||!draft.asset.id)) errors.push('Attach a valid asset.');
  return errors;
}
export function route(draft,id) {
  const description=textFor(draft,id), kind=kindOf(draft);
  const chosen=deliveryAsset(draft,id); const asset=chosen ? {...chosen}:null; if(asset?.jpegCopy)delete asset.jpegCopy;
  const v=draft.variants?.[id]||{};
  switch(id){
    case 'linkedin': {const title=linkedInVideoTitle(draft);return {kind,asset,commentary:description,...(title?{title}:{})};}
    case 'instagram': return {kind,asset,caption:description,mediaType:kind==='video'?'REELS':'IMAGE'};
    case 'tiktok': return {kind,asset,caption:description,privacy:v.privacy,disclosure:v.disclosure,allowComment:!!v.allowComment,allowDuet:!!v.allowDuet,allowStitch:!!v.allowStitch,confirmedCreator:v.confirmedCreator,consent:v.consent===true};
    case 'facebook': return {kind,asset,message:description};
    case 'youtube': return {kind,asset,title:v.title,description,privacy:v.privacy, madeForKids:!!v.madeForKids, synthetic:!!v.synthetic,category:v.category||'22',tags:youtubeTags(v.tags),...(v.language?{language:v.language}:{}),license:v.license||'youtube',embeddable:v.embeddable!==false,notifySubscribers:v.notifySubscribers!==false,paidPromotion:v.paidPromotion===true,...(v.thumbnail?{thumbnail:{...v.thumbnail}}:{})};
    default: throw new Error('Unknown destination');
  }
}




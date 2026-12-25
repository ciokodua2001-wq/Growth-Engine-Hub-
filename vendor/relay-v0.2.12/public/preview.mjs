// Mount the preview once; text edits must not detach or reload the media node.
const mounts=new WeakMap();
const glyphs={linkedin:'in',instagram:'IG',tiktok:'TT',facebook:'f',youtube:'YT'};
const setText=(node,value)=>{const next=String(value??'');if(node.textContent!==next)node.textContent=next;};
const hide=(node,value)=>{if(node.hidden!==value)node.hidden=value;};

function mount(area){
 const doc=area.ownerDocument;
 const make=(tag,cls,parent)=>{const n=doc.createElement(tag);if(cls)n.className=cls;if(parent)parent.append(n);return n;};
 const root=make('div','preview preview-stable');
 const head=make('div','preview-head',root),logo=make('span','logo',head),identity=make('div','',head),name=make('b','',identity),destination=make('div','subtle',identity);
 const caption=make('div','preview-text preview-caption',root),media=make('div','preview-media',root),title=make('div','preview-text preview-title',root),titleText=make('b','',title);
 const footer=make('div','preview-footer',root),fields=make('span','',footer),count=make('span','',footer);
 const empty=make('div','empty');setText(empty,'Select a destination to preview.');
 area.replaceChildren(root,empty);
 const state={root,logo,name,destination,caption,media,title,titleText,fields,count,empty,mediaKey:undefined};mounts.set(area,state);return state;
}

export function renderStablePreview(area,model){
 const s=mounts.get(area)||mount(area),doc=area.ownerDocument;
 hide(s.root,!model);hide(s.empty,!!model);
 if(!model){
  if(s.mediaKey!==null){s.media.replaceChildren();s.mediaKey=null;}
  return;
 }
 const {channel,asset,accountName,destination,caption,title,fields,count}=model;
 const youtube=channel==='youtube';
 s.root.classList.toggle('preview-youtube',youtube);
 const logoClass='logo '+channel;if(s.logo.className!==logoClass)s.logo.className=logoClass;
 setText(s.logo,glyphs[channel]||'');setText(s.name,accountName);setText(s.destination,destination);
 setText(s.caption,caption||(youtube?'Video description.':'Your caption appears here.'));
 setText(s.titleText,title||(youtube?'Video title':''));hide(s.title,!youtube&&!title);
 setText(s.fields,fields);setText(s.count,count);
 const mediaKey=asset?JSON.stringify([asset.id,asset.kind,asset.url]):youtube?'empty-youtube':null;
 hide(s.media,mediaKey===null);
 if(s.mediaKey!==mediaKey){
  let content=null;
  if(asset?.kind==='video'){
   content=doc.createElement('video');content.controls=true;content.playsInline=true;content.preload='metadata';content.src=asset.url;
  }else if(asset?.kind==='image'){
   content=doc.createElement('img');content.alt='Post media preview';content.src=asset.url;
  }else if(youtube){
   content=doc.createElement('div');content.className='preview-empty';setText(content,'Your media appears here.');
  }
  s.media.replaceChildren(...(content?[content]:[]));s.mediaKey=mediaKey;
 }
}

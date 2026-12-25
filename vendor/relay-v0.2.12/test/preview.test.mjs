import test from 'node:test';
import assert from 'node:assert/strict';
import {renderStablePreview} from '../public/preview.mjs';

// Small DOM contract harness: records replacements and source assignments.
class Element {
 constructor(doc,tag){this.ownerDocument=doc;this.tagName=tag;this.children=[];this.hidden=false;this.textContent='';this.className='';this.replacements=0;this.sourceWrites=0;this.classList={toggle:(name,on)=>{const set=new Set(this.className.split(' ').filter(Boolean));if(on)set.add(name);else set.delete(name);this.className=[...set].join(' ');}};}
 append(...nodes){this.children.push(...nodes);}
 replaceChildren(...nodes){this.replacements++;this.children=nodes;}
 set src(value){this.source=value;this.sourceWrites++;}
 get src(){return this.source;}
}
const doc={createElement:tag=>new Element(doc,tag)};
const find=(node,tag)=>node.tagName===tag?node:node.children.map(n=>find(n,tag)).find(Boolean);
const base={channel:'linkedin',asset:{id:'video-1',kind:'video',url:'/assets/video-1'},accountName:'Test account',destination:'Member feed',caption:'Initial caption',title:'Initial title',fields:'commentary',count:'15/3000'};

test('all five preview destinations preserve the mounted player and source during metadata changes',()=>{
 const area=doc.createElement('div');renderStablePreview(area,base);const video=find(area,'video');assert.ok(video);video.currentTime=3;video.paused=false;video.volume=.4;const media=find(area,'div').children[0].children[2];const replacements=media.replacements;
 for(const channel of ['linkedin','instagram','tiktok','facebook','youtube']){
  for(let i=0;i<40;i++){
   const caption='Edited caption '+i,title='Edited title '+i;
   renderStablePreview(area,{...base,channel,caption,title,count:String(i)});
   assert.equal(find(area,'video'),video);assert.equal(video.currentTime,3);assert.equal(video.paused,false);assert.equal(video.volume,.4);assert.equal(video.sourceWrites,1);assert.equal(media.replacements,replacements);
   assert.equal(area.children[0].children[1].textContent,caption);assert.equal(area.children[0].children[3].children[0].textContent,title);
  }
 }
 assert.equal(area.replacements,1);
});

test('only changing or removing the actual asset replaces media; text-only and YouTube layout remain valid',()=>{
 const area=doc.createElement('div');renderStablePreview(area,base);const first=find(area,'video');
 renderStablePreview(area,{...base,asset:{...base.asset,id:'video-2',url:'/assets/video-2'}});assert.notEqual(find(area,'video'),first);
 const imageModel={...base,asset:{id:'image-1',kind:'image',url:'/assets/image-1'},title:''};renderStablePreview(area,imageModel);const img=find(area,'img');assert.ok(img);renderStablePreview(area,{...imageModel,caption:'New caption'});assert.equal(find(area,'img'),img);assert.equal(img.sourceWrites,1);
 renderStablePreview(area,{...base,asset:null,title:''});assert.equal(find(area,'img'),undefined);assert.equal(find(area,'video'),undefined);assert.equal(area.children[0].children[2].hidden,true);
 renderStablePreview(area,{...base,channel:'youtube',asset:null,title:''});assert.equal(area.children[0].children[2].hidden,false);assert.match(area.children[0].className,/preview-youtube/);
 renderStablePreview(area,null);assert.equal(area.children[0].hidden,true);assert.equal(area.children[1].hidden,false);
});

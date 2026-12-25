// Ported verbatim from vendor/relay-v0.2.12/lib/media-types.mjs (Relay v0.2.12).
// @ts-nocheck
const PNG=Buffer.from([137,80,78,71,13,10,26,10]);
const ascii=(b,i,j)=>b.toString('ascii',i,j);
const known={
 'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','image/avif':'avif','image/bmp':'bmp',
 'video/mp4':'mp4','video/quicktime':'mov','video/webm':'webm'
};
export function detectMedia(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<8)return null;
 const b=bytes;
 if(b[0]===0xff&&b[1]===0xd8&&b[2]===0xff)return 'image/jpeg';
 if(b.length>=24&&b.subarray(0,8).equals(PNG)&&ascii(b,12,16)==='IHDR')return 'image/png';
 if(b.length>=16&&ascii(b,0,4)==='RIFF'&&ascii(b,8,12)==='WEBP'&&['VP8 ','VP8L','VP8X'].includes(ascii(b,12,16)))return 'image/webp';
 if(b.length>=13&&['GIF87a','GIF89a'].includes(ascii(b,0,6)))return 'image/gif';
 if(b.length>=26&&ascii(b,0,2)==='BM'&&b.readUInt32LE(14)>=12)return 'image/bmp';
 // ISO BMFF brand distinguishes AVIF/HEIF images from MP4/QuickTime video.
 if(b.length>=16&&ascii(b,4,8)==='ftyp'){
   const boxSize=b.readUInt32BE(0);
   if(boxSize<16||boxSize>b.length||boxSize>4096)return null;
   const brands=[ascii(b,8,12)];for(let i=16;i+4<=boxSize;i+=4)brands.push(ascii(b,i,i+4));
   if(brands.some(x=>['avif','avis'].includes(x)))return 'image/avif';
   if(brands.some(x=>['heic','heix','hevc','hevx','heim','heis','mif1','msf1'].includes(x)))return 'image/heif';
   if(brands.includes('qt  '))return 'video/quicktime';
   // Known video/container brands only; unknown ftyp is not automatically a video.
   if(brands.some(x=>['isom','iso2','iso3','iso4','iso5','iso6','iso7','iso8','iso9','mp41','mp42','avc1','M4V ','M4A ','MSNV','dash','cmfc','cmfs','3gp4','3gp5','3gp6'].includes(x)))return 'video/mp4';
 }
 if(b.length>=16&&b[0]===0x1a&&b[1]===0x45&&b[2]===0xdf&&b[3]===0xa3){
   const header=b.subarray(0,Math.min(b.length,4096));
   if(header.includes(Buffer.from('webm')))return 'video/webm';
 }
 return null;
}
export function identifyUpload(bytes,reported,name){
 const mime=detectMedia(bytes);
 if(mime==='image/heif')throw Error('This file contains a HEIC/HEIF image. Export it as JPEG, PNG or WebP, then upload again.');
 if(!mime||!known[mime])throw Error('Unable to recognize a supported image or video from the file contents. Export a valid JPEG, PNG, WebP, GIF, AVIF, BMP or MP4 and try again.');
 const originalName=String(name||'asset').replace(/[\\/]/g,'_').replace(/[\x00-\x1f\x7f]/g,'').slice(0,160)||'asset';
 const ext=known[mime],dot=originalName.lastIndexOf('.'),oldExt=dot>0?originalName.slice(dot+1).toLowerCase():'';
 const validExtension=mime==='image/jpeg'?['jpg','jpeg','jpe'].includes(oldExt):oldExt===ext;
 const canonicalName=validExtension?originalName:(dot>0?originalName.slice(0,dot):originalName)+'.'+ext;
 const declared=String(reported||'').split(';')[0].trim().toLowerCase();
 const normalizedDeclared=declared==='image/jpg'?'image/jpeg':declared==='image/x-ms-bmp'?'image/bmp':declared;
 return {name:canonicalName,originalName,mime,kind:mime.startsWith('image/')?'image':'video',size:bytes.length,typeCorrected:!!(normalizedDeclared&&normalizedDeclared!=='application/octet-stream'&&normalizedDeclared!==mime)||!!(oldExt&&!validExtension)};
}

// Ported verbatim from vendor/relay-v0.2.12/lib/media.mjs (Relay v0.2.12).
// @ts-nocheck
import {createHmac,timingSafeEqual} from 'node:crypto';
const extensions={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','video/mp4':'mp4','video/quicktime':'mov','video/webm':'webm'};
export function mp4Duration(bytes){
  function scan(start,end,depth=0){
    if(depth>4)return null;
    for(let off=start;off+8<=end;){
      let len=bytes.readUInt32BE(off),header=8;
      const type=bytes.toString('ascii',off+4,off+8);
      if(len===1){if(off+16>end)return null;const big=bytes.readBigUInt64BE(off+8);if(big>BigInt(Number.MAX_SAFE_INTEGER))return null;len=Number(big);header=16;}
      if(len===0)len=end-off;
      if(len<header||off+len>end)return null;
      const payload=off+header;
      if(type==='mvhd'){
        if(payload+20>off+len)return null;
        const v=bytes[payload];if(v===0){const scale=bytes.readUInt32BE(payload+12),duration=bytes.readUInt32BE(payload+16);return scale?duration/scale:null;}
        if(v===1&&payload+32<=off+len){const scale=bytes.readUInt32BE(payload+20),duration=bytes.readBigUInt64BE(payload+24);return scale?Number(duration)/scale:null;}
        return null;
      }
      if(type==='moov'){const duration=scan(payload,off+len,depth+1);if(duration!==null)return duration;}
      off+=len;
    }
    return null;
  }
  return scan(0,bytes.length);
}
export function mediaBridge(origin,key,clock=()=>Date.now()){
 if(!origin)return null;
 const secret=Buffer.from(key,'hex');
 const sign=(id,expiry,ext)=>createHmac('sha256',secret).update('relay-media-v1\n'+id+'\n'+expiry+'\n'+ext).digest('base64url');
 return {
  url(asset){const ext=extensions[asset.mime];if(!ext)throw Error('Unsupported media format.');const expiry=String(Math.floor(clock()/1000)+4*3600);return origin+'/media/'+asset.id+'/'+expiry+'/'+sign(asset.id,expiry,ext)+'.'+ext;},
  resolve(path,assets){const m=/^\/media\/([a-f0-9-]{36})\/(\d{10})\/([A-Za-z0-9_-]{43})\.([a-z0-9]+)$/.exec(path);if(!m)return null;const [,id,expiry,sig,ext]=m,a=assets[id];if(!a||extensions[a.mime]!==ext||Number(expiry)<=Math.floor(clock()/1000))return null;const expected=sign(id,expiry,ext);return timingSafeEqual(Buffer.from(sig),Buffer.from(expected))?a:null;}
 };
}

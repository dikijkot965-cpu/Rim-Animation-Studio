import { Buffer } from 'node:buffer';
import { inflateSync } from 'node:zlib';
const SIG=Buffer.from([137,80,78,71,13,10,26,10]),MAX_PIXELS=2097152,MAX_BYTES=2097152;
function paeth(a,b,c){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);return pa<=pb?a:pb<=pc?b:c;}
export function decodePngRgba(input){
 const bytes=Buffer.isBuffer(input)?input:Buffer.from(input);
 if(bytes.length<33||bytes.length>MAX_BYTES||!bytes.subarray(0,8).equals(SIG))throw new Error('Image asset is not a valid PNG within the 2 MiB compressed limit');
 let offset=8,width=0,height=0,depth=0,typeCode=-1,interlace=-1,header=false,end=false,palette=null,transparency=null;const idat=[];
 while(offset+12<=bytes.length){const length=bytes.readUInt32BE(offset);if(length>MAX_BYTES||offset+12+length>bytes.length)throw new Error('PNG chunk exceeds the asset boundary');
  const type=bytes.toString('ascii',offset+4,offset+8),data=bytes.subarray(offset+8,offset+8+length);
  if(type==='IHDR'){if(header||length!==13)throw new Error('PNG must contain one valid IHDR chunk');width=data.readUInt32BE(0);height=data.readUInt32BE(4);depth=data[8];typeCode=data[9];interlace=data[12];if(!width||!height||width*height>MAX_PIXELS)throw new Error('PNG dimensions exceed the 2,097,152-pixel decode budget');if(depth!==8||![2,3,6].includes(typeCode)||data[10]!==0||data[11]!==0||interlace!==0)throw new Error('PNG must be 8-bit RGB, RGBA or indexed, non-interlaced');header=true;}
  else if(type==='PLTE'){if(!header||!length||length>768||length%3)throw new Error('PNG palette is invalid');palette=Buffer.from(data);}
  else if(type==='tRNS')transparency=Buffer.from(data);
  else if(type==='IDAT'){if(!header||end)throw new Error('PNG IDAT ordering is invalid');idat.push(data);}
  else if(type==='IEND'){if(length!==0)throw new Error('PNG IEND chunk is invalid');end=true;offset+=12;break;}
  offset+=length+12;
 }
 if(!header||!end||!idat.length)throw new Error('PNG is missing required image chunks');if(typeCode===3&&!palette)throw new Error('Indexed PNG is missing its palette');
 const compressed=Buffer.concat(idat);if(!compressed.length||compressed.length>MAX_BYTES)throw new Error('PNG compressed payload exceeds the decode limit');
 const channels=typeCode===6?4:typeCode===2?3:1,stride=width*channels,expected=height*(stride+1);let raw;
 try{raw=inflateSync(compressed,{maxOutputLength:expected});}catch{throw new Error('PNG compressed pixel stream is invalid or exceeds its decoded size');}
 if(raw.length!==expected)throw new Error('PNG decoded byte count does not match its dimensions');const scan=Buffer.alloc(height*stride);
 for(let y=0;y<height;y++){const f=raw[y*(stride+1)],src=y*(stride+1)+1,dst=y*stride;if(f>4)throw new Error('PNG uses an unsupported scanline filter');for(let x=0;x<stride;x++){const v=raw[src+x],a=x>=channels?scan[dst+x-channels]:0,b=y?scan[dst+x-stride]:0,c=y&&x>=channels?scan[dst+x-stride-channels]:0,p=f===1?a:f===2?b:f===3?Math.floor((a+b)/2):f===4?paeth(a,b,c):0;scan[dst+x]=(v+p)&255;}}
 const rgba=new Uint8Array(width*height*4);
 if(typeCode===6)rgba.set(scan);else if(typeCode===2){for(let s=0,d=0;s<scan.length;s+=3,d+=4){rgba[d]=scan[s];rgba[d+1]=scan[s+1];rgba[d+2]=scan[s+2];rgba[d+3]=255;}}
 else{const entries=palette.length/3;if(transparency&&transparency.length>entries)throw new Error('PNG palette transparency table is invalid');for(let s=0,d=0;s<scan.length;s++,d+=4){const i=scan[s];if(i>=entries)throw new Error('PNG pixel references a missing palette entry');rgba[d]=palette[i*3];rgba[d+1]=palette[i*3+1];rgba[d+2]=palette[i*3+2];rgba[d+3]=transparency?.[i]??255;}}
 return{width,height,rgba};
}

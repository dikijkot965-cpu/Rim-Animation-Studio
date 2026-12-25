import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { decodePngRgba } from '../src/core/pngDecoder.mjs';
import { renderSceneFramePng } from '../services/mcp-server/headlessRenderer.mjs';
import { projectSchema } from '../src/core/projectSchema.mjs';
import { buildAssetRecord } from '../src/core/assetPipeline.mjs';
const table=new Uint32Array(256);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);table[n]=c>>>0;}
function crc(b){let c=0xffffffff;for(const x of b)c=table[(c^x)&255]^(c>>>8);return(c^0xffffffff)>>>0;}
function chunk(t,p){const name=Buffer.from(t),body=Buffer.concat([name,p]),out=Buffer.alloc(p.length+12);out.writeUInt32BE(p.length,0);body.copy(out,4);out.writeUInt32BE(crc(body),p.length+8);return out;}
function png(w,h,p){const head=Buffer.alloc(13);head.writeUInt32BE(w,0);head.writeUInt32BE(h,4);head[8]=8;head[9]=6;const rows=Buffer.alloc(h*(w*4+1));for(let y=0;y<h;y++){rows[y*(w*4+1)]=0;Buffer.from(p).copy(rows,y*(w*4+1)+1,y*w*4,(y+1)*w*4);}return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',head),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);}

function rgbPngWithTransparentRed() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  const transparentRed = Buffer.from([0, 255, 0, 0, 0, 0]);
  const pixels = Buffer.from([0, 255, 0, 0]);
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk('IHDR', header),
    chunk('tRNS', transparentRed),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const now='2026-12-17T00:00:00.000Z';
function fixture({frameStart=1,frameEnd=2,opacity=1}={}){const image=png(2,1,[255,0,0,255,0,255,0,128]),asset=buildAssetRecord({name:'two pixel reference',category:'prop',mimeType:'image/png',dataBase64:image.toString('base64')},'asset-png',now);const project={format:'rimanim',schemaVersion:1,id:'p',name:'p',createdAt:now,updatedAt:now,settings:{width:16,height:16,fps:24},characters:[],assets:[asset],scenes:[{id:'s',name:'s',durationFrames:2,background:'#000000',layers:[{id:'l',name:'images',visible:true,locked:false,opacity:1,objects:[{id:'o',kind:'image',assetId:asset.id,x:2,y:1,width:4,height:2,stroke:'transparent',fill:'transparent',strokeWidth:0,opacity,frameStart,frameEnd}]}],characters:[]}]};return{project,image};}
test('PNG decoder reconstructs straight-alpha RGBA pixels',()=>{const {image}=fixture(),d=decodePngRgba(image);assert.equal(d.width,2);assert.equal(d.height,1);assert.deepEqual([...d.rgba],[255,0,0,255,0,255,0,128]);});
test('image objects require a valid registered PNG asset',()=>{const {project}=fixture();assert.equal(projectSchema.safeParse(project).success,true);const unknown=structuredClone(project);unknown.scenes[0].layers[0].objects[0].assetId='missing';assert.equal(projectSchema.safeParse(unknown).success,false);const wrong=structuredClone(project);wrong.assets[0].mimeType='image/jpeg';wrong.assets[0].extension='jpg';assert.equal(projectSchema.safeParse(wrong).success,false);});
test('headless compositor places, scales and alpha-composites image pixels',()=>{const {project}=fixture(),out=renderSceneFramePng(project,project.scenes[0],1),rgba=Buffer.from(out.rgba,'base64'),at=(x,y)=>[...rgba.slice((y*16+x)*4,(y*16+x)*4+4)];assert.deepEqual(at(2,1),[255,0,0,255]);assert.deepEqual(at(3,1),[255,0,0,255]);assert.deepEqual(at(4,1),[0,128,0,255]);assert.deepEqual(at(5,2),[0,128,0,255]);assert.deepEqual(at(1,1),[0,0,0,255]);assert.equal(out.objectCount,1);});
test('image object exposure and animated opacity are respected',()=>{const {project}=fixture({frameStart:2,frameEnd:2,opacity:.5}),a=Buffer.from(renderSceneFramePng(project,project.scenes[0],1).rgba,'base64'),b=Buffer.from(renderSceneFramePng(project,project.scenes[0],2).rgba,'base64'),i=(1*16+2)*4;assert.equal(a[i],0);assert.equal(b[i],128);assert.equal(b[i+3],255);});
test('PNG decoder rejects malformed streams and unsupported interlacing',()=>{const {image}=fixture(),bad=Buffer.from(image);bad[28]=1;bad.writeUInt32BE(crc(bad.subarray(12,29)),29);assert.throws(()=>decodePngRgba(bad),/non-interlaced/);assert.throws(()=>decodePngRgba(Buffer.from('not a png')),/valid PNG/);});

test('PNG decoder applies the RGB tRNS transparency key', () => {
  const decoded = decodePngRgba(rgbPngWithTransparentRed());
  assert.deepEqual([...decoded.rgba], [255, 0, 0, 0]);
});

test('PNG decoder rejects chunk CRC corruption', () => {
  const { image } = fixture();
  const corrupted = Buffer.from(image);
  const idatOffset = corrupted.indexOf(Buffer.from('IDAT'));
  assert.notEqual(idatOffset, -1);
  corrupted[idatOffset + 8] ^= 0x01;
  assert.throws(() => decodePngRgba(corrupted), /CRC validation failed/);
});

test('PNG decoder rejects non-consecutive IDAT chunks and trailing bytes', () => {
  const { image } = fixture();
  const idatTypeOffset = image.indexOf(Buffer.from('IDAT'));
  const idatLength = image.readUInt32BE(idatTypeOffset - 4);
  const idatData = image.subarray(idatTypeOffset + 4, idatTypeOffset + 4 + idatLength);
  const split = Math.floor(idatData.length / 2);
  const splitIdat = Buffer.concat([
    image.subarray(0, idatTypeOffset - 4),
    chunk('IDAT', idatData.subarray(0, split)),
    chunk('tEXt', Buffer.from([107, 0, 118])),
    chunk('IDAT', idatData.subarray(split)),
    image.subarray(idatTypeOffset + idatLength + 8),
  ]);
  assert.throws(() => decodePngRgba(splitIdat), /IDAT chunks must be consecutive/);
  assert.throws(() => decodePngRgba(Buffer.concat([image, Buffer.from([0])])), /trailing data/);
});

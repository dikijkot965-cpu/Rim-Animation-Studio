import test from 'node:test';
import assert from 'node:assert/strict';
import { processTrackAudioNode, processMasterAudioNode } from '../src/audio/audioDspNode.mjs';
import { renderSceneAudioWavNode } from '../src/audio/audioExportNode.mjs';

test('Node track DSP keeps neutral effects transparent and preserves finite samples',()=>{
 const left=new Float32Array([.1,.2,-.2,.3]),right=new Float32Array([.1,.2,-.2,.3]);
 processTrackAudioNode(left,right,{},44100);
 const expected=[.1,.2,-.2,.3];
 for(const channel of [left,right]) for(let i=0;i<expected.length;i++) assert.ok(Math.abs(channel[i]-expected[i])<1e-6, 'neutral DSP must preserve sample '+i+' within float32 precision');
});
test('Node EQ changes a non-DC signal deterministically without producing NaN',()=>{
 const make=()=>Float32Array.from({length:4096},(_,i)=>Math.sin(2*Math.PI*80*i/44100)+.25*Math.sin(2*Math.PI*5000*i/44100));
 const dry=make(),wet=make(),right=make();
 processTrackAudioNode(wet,right,{lowDb:9,highDb:-9},44100);
 assert.notDeepEqual([...wet.slice(200)],[...dry.slice(200)]);
 assert.ok([...wet,...right].every(Number.isFinite));
});
test('Node compressor reduces sustained levels above threshold',()=>{
 const left=new Float32Array(4096).fill(.9),right=new Float32Array(4096).fill(.9);
 processTrackAudioNode(left,right,{compressorThreshold:-18,compressorRatio:6},44100);
 assert.ok(Math.abs(left.at(-1))<.5);
});
test('Node delay and reverb create a bounded stereo tail',()=>{
 const left=new Float32Array(44100),right=new Float32Array(44100);
 left[0]=1;right[0]=1;
 processTrackAudioNode(left,right,{delayMs:100,delayFeedback:.4,delayMix:.5,reverbMix:.4},44100);
 assert.ok(left[4410]!==0);
 assert.ok(right[4410]!==0);
 assert.ok([...left,...right].every(Number.isFinite));
});
test('master dynamics compressor remains finite and limits hot peaks',()=>{
 const left=new Float32Array(4096).fill(1),right=new Float32Array(4096).fill(1);
 processMasterAudioNode(left,right,44100);
 assert.ok(Math.abs(left.at(-1))<.95 && Math.abs(left.at(-1))>.7);
});

test('Node mixdown preserves trailing scene duration after the last audio clip',()=>{
 const sampleRate=22050,frames=22050,bytes=Buffer.alloc(44+frames*2);
 bytes.write('RIFF',0,'ascii');bytes.writeUInt32LE(36+frames*2,4);bytes.write('WAVE',8,'ascii');
 bytes.write('fmt ',12,'ascii');bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);
 bytes.writeUInt32LE(sampleRate,24);bytes.writeUInt32LE(sampleRate*2,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);
 bytes.write('data',36,'ascii');bytes.writeUInt32LE(frames*2,40);
 for(let i=0;i<frames;i++)bytes.writeInt16LE(8000,44+i*2);
 const project={settings:{fps:24},assets:[{id:'wav',category:'audio',mimeType:'audio/wav',dataBase64:bytes.toString('base64')}],
 scenes:[{id:'scene',durationFrames:72,audioTracks:[],audioClips:[{id:'clip',assetId:'wav',startFrame:1,durationFrames:24}]}]};
 const wav=renderSceneAudioWavNode(project,'scene');
 assert.equal(wav.readUInt32LE(40),44100*3*4);
});

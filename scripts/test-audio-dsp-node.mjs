import test from 'node:test';
import assert from 'node:assert/strict';
import { processTrackAudioNode, processMasterAudioNode } from '../src/audio/audioDspNode.mjs';
import { renderSceneAudioWavNode } from '../src/audio/audioExportNode.mjs';

test('Node track DSP keeps neutral effects transparent and preserves finite samples',()=>{
 const left=new Float32Array([.1,.2,-.2,.3]),right=new Float32Array([.1,.2,-.2,.3]);
 processTrackAudioNode(left,right,{},44100);
 assert.deepEqual([...left],[.1,.2,-.2,.3]);
 assert.deepEqual([...right],[.1,.2,-.2,.3]);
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
 assert.ok(left[4400]!==0);
 assert.ok(right[4400]!==0);
 assert.ok([...left,...right].every(Number.isFinite));
});
test('master dynamics compressor remains finite and limits hot peaks',()=>{
 const left=new Float32Array(4096).fill(1),right=new Float32Array(4096).fill(1);
 processMasterAudioNode(left,right,44100);
 assert.ok(Math.abs(left.at(-1))<.2);
});

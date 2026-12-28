import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateFaceKeyframes } from '../src/animation/faceAnimation.mjs';

const key=(id,frame,patch={})=>({id,frame,eyeOpenLeft:1,eyeOpenRight:1,gazeX:0,gazeY:0,browLeft:0,browRight:0,jawOpen:0,smile:0,...patch});

test('facial tracks interpolate every control deterministically',()=>{
 const keys=[key('a',1,{eyeOpenLeft:1,gazeX:-1,browLeft:-1,jawOpen:0,smile:-1}),key('b',11,{eyeOpenLeft:0,gazeX:1,browLeft:1,jawOpen:1,smile:1})];
 assert.deepEqual(evaluateFaceKeyframes(keys,6),{eyeOpenLeft:.5,eyeOpenRight:1,gazeX:0,gazeY:0,browLeft:0,browRight:0,jawOpen:.5,smile:0});
 assert.deepEqual(evaluateFaceKeyframes(keys,1),{eyeOpenLeft:1,eyeOpenRight:1,gazeX:-1,gazeY:0,browLeft:-1,browRight:0,jawOpen:0,smile:-1});
 assert.deepEqual(evaluateFaceKeyframes(keys,99),{eyeOpenLeft:0,eyeOpenRight:1,gazeX:1,gazeY:0,browLeft:1,browRight:0,jawOpen:1,smile:1});
});

test('facial tracks are immutable and accept unordered source keys',()=>{
 const keys=[key('b',9,{smile:1}),key('a',1,{smile:-1})],before=structuredClone(keys);
 assert.equal(evaluateFaceKeyframes(keys,5).smile,0);
 assert.deepEqual(keys,before);
});

test('invalid duplicate IDs, duplicate frames, and non-finite controls fail closed',()=>{
 assert.throws(()=>evaluateFaceKeyframes([key('same',1),key('same',2)],1),/unique/);
 assert.throws(()=>evaluateFaceKeyframes([key('a',1),key('b',1)],1),/unique/);
 assert.throws(()=>evaluateFaceKeyframes([key('a',1,{gazeX:NaN})],1),/finite/);
 assert.throws(()=>evaluateFaceKeyframes([],NaN),/finite/);
});

test('empty facial tracks preserve the legacy renderer path',()=>assert.equal(evaluateFaceKeyframes([],24),null));
test('facial controls clamp to their declared physical ranges',()=>{
 const result=evaluateFaceKeyframes([key('clamp',1,{eyeOpenLeft:2,eyeOpenRight:-1,gazeX:4,gazeY:-4,browLeft:3,browRight:-3,jawOpen:2,smile:-3})],1);
 assert.deepEqual(result,{eyeOpenLeft:1,eyeOpenRight:0,gazeX:1,gazeY:-1,browLeft:1,browRight:-1,jawOpen:1,smile:-1});
});

test('facial tracks reject excessive key counts before evaluation',()=>{
 const keys=Array.from({length:1001},(_,index)=>key('key-'+index,index+1));
 assert.throws(()=>evaluateFaceKeyframes(keys,500),/1,000 keyframes/);
});


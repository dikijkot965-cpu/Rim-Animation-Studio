import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRigConstraints, validateRigConstraints } from '../src/animation/constraints.mjs';
const rig={rootBoneId:'root',bones:[
{id:'root',name:'Root',parentId:null,length:10,restAngle:0,rotation:0,minRotation:-90,maxRotation:90},
{id:'arm',name:'Arm',parentId:'root',length:8,restAngle:0,rotation:0,minRotation:-120,maxRotation:120},
{id:'hand',name:'Hand',parentId:'arm',length:6,restAngle:0,rotation:0,minRotation:-90,maxRotation:90}
]};
test('look-at converts scene-space target through instance transform and aims bone',()=>{
 const pose=evaluateRigConstraints(rig,{},[{id:'gaze',type:'look-at',boneId:'root',target:{x:0,y:20}}],1,{x:0,y:0,rotation:0,scaleX:1,scaleY:1});
 assert.ok(Math.abs(pose.root-90)<1e-8);
});
test('aim respects weight, active frame range and joint limits',()=>{
 const pose=evaluateRigConstraints(rig,{},[{id:'aim',type:'aim',boneId:'root',target:{x:0,y:10},weight:.5,startFrame:2,endFrame:4}],1);
 assert.equal(pose.root,undefined);
 const active=evaluateRigConstraints(rig,{},[{id:'aim',type:'aim',boneId:'root',target:{x:0,y:10},weight:.5,startFrame:2,endFrame:4}],3);
 assert.equal(active.root,45);
});
test('pin solves a two-bone chain and clamps to joint limits',()=>{
 const pose=evaluateRigConstraints(rig,{},[{id:'pin',type:'pin',rootBoneId:'root',childBoneId:'arm',target:{x:10,y:8},bendDirection:1}],1);
 assert.ok(Number.isFinite(pose.root)&&Number.isFinite(pose.arm));
 assert.ok(pose.root>=-90&&pose.root<=90&&pose.arm>=-120&&pose.arm<=120);
});
test('parent orientation follows target bone world angle',()=>{
 const pose=evaluateRigConstraints(rig,{root:20},[{id:'parent',type:'parent',boneId:'arm',targetBoneId:'root',offsetDegrees:5}],1);
 assert.equal(pose.arm,-15);
});
test('rejects duplicate IDs, invalid target and invalid pin topology',()=>{
 assert.throws(()=>validateRigConstraints(rig,[{id:'x',type:'aim',boneId:'root',target:{x:0,y:1}},{id:'x',type:'aim',boneId:'root',target:{x:0,y:1}}]),/unique/);
 assert.throws(()=>validateRigConstraints(rig,[{id:'x',type:'aim',boneId:'root',target:{x:Infinity,y:1}}]),/finite/);
 assert.throws(()=>validateRigConstraints(rig,[{id:'x',type:'pin',rootBoneId:'root',childBoneId:'hand',target:{x:1,y:1}}]),/direct two-bone/);
});

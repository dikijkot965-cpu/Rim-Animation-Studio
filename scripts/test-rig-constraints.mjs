import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRigConstraints, validateRigConstraints } from '../src/animation/constraints.mjs';
import { renderSceneFramePng } from '../services/mcp-server/headlessRenderer.mjs';
import { projectSchema as localProjectSchema } from '../src/core/projectSchema.mjs';
import { projectSchema as remoteProjectSchema } from '../supabase/functions/studio-mcp/projectSchema.mjs';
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
 assert.equal(pose.arm,5);
});
test('rejects duplicate IDs, invalid target and invalid pin topology',()=>{
 assert.throws(()=>validateRigConstraints(rig,[{id:'x',type:'aim',boneId:'root',target:{x:0,y:1}},{id:'x',type:'aim',boneId:'root',target:{x:0,y:1}}]),/unique/);
 assert.throws(()=>validateRigConstraints(rig,[{id:'x',type:'aim',boneId:'root',target:{x:Infinity,y:1}}]),/finite/);
 assert.throws(()=>validateRigConstraints(rig,[{id:'x',type:'pin',rootBoneId:'root',childBoneId:'hand',target:{x:1,y:1}}]),/direct two-bone/);
});


test('headless scene rendering applies the same frame-scoped rig constraints as the editor evaluator',()=>{
 const character={
  id:'render-constraint-character',name:'Constraint mesh',description:'',palette:[],
  proportions:{headScale:1,torsoScale:1,limbScale:1},
  appearance:{hair:'',eyes:'',clothing:'',accessories:[]},
  skeleton:{rootBoneId:'root',bones:[{id:'root',name:'Root',parentId:null,length:12,restAngle:0,rotation:0,minRotation:-180,maxRotation:180}]},
  mesh:{
   vertices:[
    {id:'a',x:4,y:4,weights:{root:1}},
    {id:'b',x:24,y:4,weights:{root:1}},
    {id:'c',x:14,y:24,weights:{root:1}},
   ],
   polygons:[{id:'triangle',vertexIds:['a','b','c'],fill:'#00aa44',stroke:'transparent',strokeWidth:0,layer:0}],
  },
 };
 const baseProject={settings:{width:64,height:64,fps:24},characters:[character]};
 const instance={
  id:'constraint-instance',characterId:character.id,name:'Actor',
  keyframes:[{id:'transform',frame:1,x:32,y:32,rotation:0,scaleX:1,scaleY:1}],
  poseKeyframes:[],
 };
 const plainScene={id:'plain',durationFrames:1,background:'#ffffff',layers:[],characters:[instance]};
 const constrainedScene={...plainScene,id:'constrained',characters:[{
  ...instance,constraints:[{id:'look',type:'look-at',boneId:'root',target:{x:32,y:52},startFrame:1,endFrame:1}],
 }]};
 const plain=renderSceneFramePng(baseProject,plainScene,1);
 const constrained=renderSceneFramePng(baseProject,constrainedScene,1);
 assert.notDeepEqual(constrained.png,plain.png,'a valid look-at constraint must alter rendered pixels');
 const inactive=renderSceneFramePng(baseProject,{...constrainedScene,characters:[{
  ...constrainedScene.characters[0],constraints:[{...constrainedScene.characters[0].constraints[0],startFrame:2,endFrame:4}],
 }]},1);
 assert.deepEqual(inactive.png,plain.png,'constraints outside their frame range must not affect the rendered frame');
});


test('local and remote project schemas reject malformed rig constraints and out-of-scene ranges',()=>{
 const timestamp='2026-12-27T00:00:00.000Z';
 const project={
  format:'rimanim',schemaVersion:1,id:'constraint-project',name:'Constraint validation',
  createdAt:timestamp,updatedAt:timestamp,
  settings:{width:64,height:64,fps:24},
  characters:[{
   id:'character',name:'Actor',description:'',palette:[],locked:false,referenceAssetIds:[],
   proportions:{headScale:1,torsoScale:1,limbScale:1},
   appearance:{hair:'',eyes:'',clothing:'',accessories:[]},
   skeleton:rig,
  }],
  scenes:[{
   id:'scene',name:'Scene',durationFrames:24,background:'#ffffff',layers:[],
   characters:[{
    id:'instance',characterId:'character',name:'Actor',
    keyframes:[{id:'transform',frame:1,x:32,y:32,rotation:0,scaleX:1,scaleY:1}],
   }],
  }],
 };
 const validConstraint={id:'look',type:'look-at',boneId:'root',target:{x:0,y:20}};
 for(const schema of [localProjectSchema,remoteProjectSchema]){
  const valid=structuredClone(project);
  valid.scenes[0].characters[0].constraints=[validConstraint];
  assert.equal(schema.safeParse(valid).success,true,'valid rig constraints must remain importable');

  const missingTarget=structuredClone(valid);
  delete missingTarget.scenes[0].characters[0].constraints[0].target;
  const missingResult=schema.safeParse(missingTarget);
  assert.equal(missingResult.success,false,'aim/look-at constraints without a target must be rejected');
  assert.ok(missingResult.error.issues.some(issue=>issue.path.includes('constraints')));

  const unknownBone=structuredClone(valid);
  unknownBone.scenes[0].characters[0].constraints[0].boneId='missing-bone';
  assert.equal(schema.safeParse(unknownBone).success,false,'constraints cannot reference bones outside the selected Character DNA');

  const outOfRange=structuredClone(valid);
  outOfRange.scenes[0].characters[0].constraints[0].endFrame=25;
  const rangeResult=schema.safeParse(outOfRange);
  assert.equal(rangeResult.success,false,'constraint frame ranges must remain inside scene duration');
  assert.ok(rangeResult.error.issues.some(issue=>issue.path.includes('endFrame')));
 }
});

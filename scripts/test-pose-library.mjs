import test from 'node:test';import assert from 'node:assert/strict';import { readFile } from 'node:fs/promises';import{animatePoseClipOnProject}from'../src/animation/motionLibrary.mjs';import{manageCharacterPoseLibrary,readCharacterPoseLibrary}from'../src/animation/poseLibrary.mjs';
const character={id:'hero',name:'Hero',locked:false,revision:1,skeleton:{rootBoneId:'root',bones:[{id:'root',name:'Root',parentId:null,length:10,restAngle:0,rotation:0,minRotation:-90,maxRotation:90},{id:'arm',name:'Arm',parentId:'root',length:8,restAngle:0,rotation:0,minRotation:-120,maxRotation:120}]}};
const makeProject=()=>({id:'p',settings:{width:640,height:360,fps:24},characters:[structuredClone(character)],scenes:[{id:'s',durationFrames:48,characters:[{id:'i',characterId:'hero',poseKeyframes:[]}]}]});
const id=(()=>{let n=0;return()=>'pose-'+(++n);})();
test('named pose library saves, lists, replaces and deletes names case-insensitively',()=>{let p=manageCharacterPoseLibrary(makeProject(),{action:'save',characterId:'hero',poseName:'Idle',poseByBoneId:{root:0,arm:12}},id).project;assert.equal(readCharacterPoseLibrary(p,'hero').count,1);assert.throws(()=>manageCharacterPoseLibrary(p,{action:'save',characterId:'hero',poseName:'idle',poseByBoneId:{arm:20}},id),/already exists/);p=manageCharacterPoseLibrary(p,{action:'save',characterId:'hero',poseName:'IDLE',poseByBoneId:{arm:20},replaceExisting:true},id).project;assert.equal(readCharacterPoseLibrary(p,'hero').poses[0].pose.arm,20);p=manageCharacterPoseLibrary(p,{action:'delete',characterId:'hero',poseName:'idle'},id).project;assert.equal(readCharacterPoseLibrary(p,'hero').count,0);});
test('named pose save rejects invalid bones, out-of-limit angles and locked DNA',()=>{const p=makeProject();assert.throws(()=>manageCharacterPoseLibrary(p,{action:'save',characterId:'hero',poseName:'Bad',poseByBoneId:{missing:0}},id),/unknown bone/i);assert.throws(()=>manageCharacterPoseLibrary(p,{action:'save',characterId:'hero',poseName:'Bad',poseByBoneId:{arm:121}},id),/within/);const l=makeProject();l.characters[0].locked=true;assert.throws(()=>manageCharacterPoseLibrary(l,{action:'save',characterId:'hero',poseName:'Idle',poseByBoneId:{arm:0}},id),/locked/);});
test('named pose apply creates a keyframe and protects existing keys',()=>{let p=manageCharacterPoseLibrary(makeProject(),{action:'save',characterId:'hero',poseName:'Idle',poseByBoneId:{root:0,arm:15}},id).project;p=manageCharacterPoseLibrary(p,{action:'apply',characterId:'hero',sceneId:'s',instanceId:'i',poseName:'Idle',frame:12},id).project;assert.equal(p.scenes[0].characters[0].poseKeyframes[0].pose.arm,15);assert.throws(()=>manageCharacterPoseLibrary(p,{action:'apply',characterId:'hero',sceneId:'s',instanceId:'i',poseName:'Idle',frame:12},id),/already exists/);});
test('named pose blend interpolates the shortest angular path',()=>{let p=makeProject();p.characters[0].skeleton.bones[1].minRotation=-180;p.characters[0].skeleton.bones[1].maxRotation=180;p=manageCharacterPoseLibrary(p,{action:'save',characterId:'hero',poseName:'A',poseByBoneId:{arm:170}},id).project;p=manageCharacterPoseLibrary(p,{action:'save',characterId:'hero',poseName:'B',poseByBoneId:{arm:-170}},id).project;p=manageCharacterPoseLibrary(p,{action:'blend',characterId:'hero',fromPoseName:'A',toPoseName:'B',blend:.5,sceneId:'s',instanceId:'i',frame:24},id).project;assert.ok(Math.abs(Math.abs(p.scenes[0].characters[0].poseKeyframes[0].pose.arm)-180)<1e-8);});

test('pose clip creates a bounded sampled transition and preserves keys outside its range', async () => {
  const project = JSON.parse(await readFile(new URL('../fixtures/first-test-cartoon.rimanim', import.meta.url), 'utf8'));
  const character = project.characters.find(item => item.skeleton?.bones?.length);
  assert.ok(character, 'fixture must contain a rigged Character DNA');
  const scene = project.scenes.find(item => item.characters.some(instance => instance.characterId === character.id));
  const instance = scene.characters.find(item => item.characterId === character.id);
  const base = Object.fromEntries(character.skeleton.bones.map(bone => [bone.id, bone.rotation]));
  const moved = { ...base };
  const bone = character.skeleton.bones.find(item => item.minRotation < 20 && item.maxRotation > 20);
  assert.ok(bone, 'fixture must contain a bone that accepts a 20-degree test pose');
  moved[bone.id] = 20;
  character.poseLibrary = [
    { id: 'pose-a', name: 'Idle', description: '', pose: base },
    { id: 'pose-b', name: 'Reach', description: '', pose: moved },
  ];
  instance.poseKeyframes = [{ id: 'outside', frame: 2, pose: base }];
  const result = animatePoseClipOnProject(project, scene.id, instance.id, {
    characterId: character.id, fromPoseName: 'idle', toPoseName: 'REACH',
    startFrame: 10, durationFrames: 12, sampleCount: 6, easing: 'ease-in-out',
  });
  const updated = result.scenes?.[0] ?? result.project.scenes.find(item => item.id === scene.id);
  assert.equal(result.project.scenes.find(item => item.id === scene.id).characters.find(item => item.id === instance.id).poseKeyframes.length, 8);
  assert.equal(result.keyframes.length, 7);
  assert.equal(result.keyframes[0].frame, 10);
  assert.equal(result.keyframes.at(-1).frame, 22);
  assert.equal(result.keyframes.at(-1).pose[bone.id], 20);
  assert.equal(result.replacedKeyframes, 0);
  assert.equal(instance.poseKeyframes.length, 1, 'source project must remain immutable');
  assert.equal(updated.characters.find(item => item.id === instance.id).poseKeyframes[0].frame, 2);
});
test('pose clip rejects invalid identity, range, sample count and collisions', async () => {
  const project = JSON.parse(await readFile(new URL('../fixtures/first-test-cartoon.rimanim', import.meta.url), 'utf8'));
  const character = project.characters.find(item => item.skeleton?.bones?.length);
  const scene = project.scenes.find(item => item.characters.some(instance => instance.characterId === character.id));
  const instance = scene.characters.find(item => item.characterId === character.id);
  const pose = Object.fromEntries(character.skeleton.bones.map(bone => [bone.id, bone.rotation]));
  character.poseLibrary = [{ id: 'a', name: 'A', description: '', pose }, { id: 'b', name: 'B', description: '', pose }];
  const args = { characterId: character.id, fromPoseName: 'A', toPoseName: 'B', startFrame: 10, durationFrames: 8 };
  assert.throws(() => animatePoseClipOnProject(project, scene.id, instance.id, { ...args, sampleCount: 9 }), /sampleCount/);
  assert.throws(() => animatePoseClipOnProject(project, scene.id, 'missing', args), /instance/);
  assert.throws(() => animatePoseClipOnProject(project, scene.id, instance.id, { ...args, startFrame: scene.durationFrames }), /scene duration/);
  instance.poseKeyframes = [{ id: 'collision', frame: 12, pose }];
  assert.throws(() => animatePoseClipOnProject(project, scene.id, instance.id, args), /already contains keyframes/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRigReadback, getProportionAdjustedRig } from '../../src/animation/rigReadback.mjs';
import { evaluateRigConstraints } from '../../src/animation/constraints.mjs';

const character = {
  id: 'hero', name: 'Hero',
  skeleton: { rootBoneId: 'root', bones: [
    { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
    { id: 'arm', name: 'Arm', parentId: 'root', length: 5, restAngle: 90, rotation: 0, minRotation: -120, maxRotation: 120, attachment: 1 },
  ] },
};

test('rig readback returns hierarchy, rest/default/current pose and world-space endpoints', () => {
  const instance = { id: 'instance-1', name: 'Hero instance', keyframes: [
    { frame: 1, x: 100, y: 50, rotation: 0, scaleX: 2, scaleY: 2 },
    { frame: 11, x: 200, y: 50, rotation: 90, scaleX: 2, scaleY: 2 },
  ] };
  const result = buildRigReadback(character, { instance, frame: 6, poseByBoneId: { root: 30, arm: 10 } });
  assert.equal(result.hierarchy[0].name, 'Root');
  assert.deepEqual(result.hierarchy[0].children, ['Arm']);
  assert.equal(result.bones[1].parentName, 'Root');
  assert.equal(result.bones[1].length, 5);
  assert.equal(result.currentPose.root, 30);
  assert.equal(result.instance.frame, 6);
  assert.equal(result.instance.transform.x, 150);
  assert.equal(result.instance.transform.rotation, 45);
  assert.ok(Math.abs(result.worldSpace.currentBones.root.start.x - 150) < 1e-8);
  assert.ok(Math.abs(result.worldSpace.currentBones.root.start.y - 50) < 1e-8);
  assert.ok(Number.isFinite(result.bones[1].currentWorld.end.x));
});

test('rig readback rejects invalid parent graphs instead of returning partial coordinates', () => {
  const missingParent = structuredClone(character);
  missingParent.skeleton.bones[1].parentId = 'missing';
  assert.throws(() => buildRigReadback(missingParent), /missing parent/);
  const cyclic = structuredClone(character);
  cyclic.skeleton.bones[0].parentId = 'arm';
  assert.throws(() => buildRigReadback(cyclic), /parent cycle/);
});

test('rig readback handles static DNA without inventing a scene instance', () => {
  const result = buildRigReadback(character);
  assert.equal(result.instance, null);
  assert.equal(result.worldSpace, null);
  assert.equal(result.bones[0].currentWorld, null);
  assert.equal(result.bones[0].restWorld.end.x, 10);
});


test('rig readback reports effective bone lengths after character proportions', () => {
  const scaled = structuredClone(character);
  scaled.proportions = { headScale: 2, torsoScale: 1.5, limbScale: 0.5 };
  scaled.skeleton.bones[0].id = 'torso';
  scaled.skeleton.bones[1].id = 'head';
  scaled.skeleton.bones[1].parentId = 'torso';
  scaled.skeleton.rootBoneId = 'torso';
  const result = buildRigReadback(scaled);
  assert.equal(result.bones[0].length, 10, 'source DNA length remains available');
  assert.equal(result.bones[0].effectiveLength, 15);
  assert.equal(result.bones[1].length, 5);
  assert.equal(result.bones[1].effectiveLength, 10);
  assert.equal(result.proportions.torsoScale, 1.5);
  assert.equal(result.bones[1].restWorld.start.x, 15);
  assert.equal(result.bones[1].restWorld.end.x, 15);
});


test('IK constraint solving uses the same proportion-adjusted lengths as visible character rendering', () => {
  const scaled = {
    ...structuredClone(character),
    proportions: { headScale: 2, torsoScale: 1.5, limbScale: 2 },
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
      { id: 'foot', name: 'Foot', parentId: 'root', length: 5, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
    ] },
  };
  const effectiveRig = getProportionAdjustedRig(scaled);
  assert.deepEqual(effectiveRig.bones.map(bone => bone.length), [20, 10]);
  assert.deepEqual(scaled.skeleton.bones.map(bone => bone.length), [10, 5], 'source DNA must remain unchanged');
  const pose = evaluateRigConstraints(effectiveRig, { root: 0, foot: 0 }, [{
    id: 'foot-pin', type: 'pin', rootBoneId: 'root', childBoneId: 'foot',
    target: { x: 30, y: 0 }, targetSpace: 'character',
  }], 1, { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 });
  const result = buildRigReadback(scaled, {
    instance: { id: 'scaled-instance', keyframes: [{ frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }] },
    frame: 1, poseByBoneId: pose,
  });
  const end = result.worldSpace.currentBones.foot.end;
  assert.ok(Math.hypot(end.x - 30, end.y) < 0.02);
});

test('rig readback uses the evaluated instance transform and supports cubic-bezier fallback sampling', () => {
  const instance = { id: 'bezier-instance', keyframes: [
    { frame: 1, x: 100, y: 50, rotation: 0, scaleX: 1, scaleY: 1, easing: 'cubic-bezier(0.25, 0.1, 0.25, 1)' },
    { frame: 11, x: 200, y: 70, rotation: 90, scaleX: 2, scaleY: 1 },
  ] };
  const sampled = buildRigReadback(character, { instance, frame: 6 });
  assert.ok(sampled.instance.transform.x > 175, 'cubic-bezier easing must be evaluated rather than silently treated as linear');
  assert.ok(sampled.instance.transform.y > 65);
  const evaluatedTransform = { x: 177, y: 63, rotation: 37, scaleX: 1.5, scaleY: 0.75 };
  const evaluated = buildRigReadback(character, { instance, frame: 6, instanceTransform: evaluatedTransform });
  assert.deepEqual(evaluated.instance.transform, evaluatedTransform);
  assert.equal(evaluated.worldSpace.origin.x, 177);
  assert.equal(evaluated.worldSpace.origin.y, 63);
});

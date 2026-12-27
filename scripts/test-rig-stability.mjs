import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRigStability } from '../src/quality/rigStability.mjs';

function projectFor(character, instance, width = 200, height = 200) {
  return {
    settings: { width, height, fps: 24 },
    characters: [character],
    scenes: [],
  };
}

test('reports foot contact drift for an unreachable explicit foot pin', () => {
  const character = { id: 'hero', skeleton: { rootBoneId: 'shin', bones: [
    { id: 'shin', name: 'Shin', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
    { id: 'foot-left', name: 'Left Foot', parentId: 'shin', length: 5, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
  ] } };
  const instance = {
    id: 'hero-instance', characterId: 'hero',
    keyframes: [{ id: 't1', frame: 1, x: 20, y: 20, rotation: 0, scaleX: 1, scaleY: 1 }],
    constraints: [{ id: 'pin-foot', type: 'pin', rootBoneId: 'shin', childBoneId: 'foot-left', target: { x: 900, y: 900 } }],
  };
  const report = analyzeRigStability(projectFor(character, instance), {
    id: 'scene', durationFrames: 10, characters: [instance], camera: { x: 100, y: 100, zoom: 1, rotation: 0 },
  }, [1, 5, 10]);
  assert.equal(report.summary.footContactsChecked, 3);
  assert.ok(report.findings.some(item => item.type === 'foot_sliding' && item.boneId === 'foot-left'));
});

test('accepts a reachable pinned foot without reporting contact drift', () => {
  const character = { id: 'hero', skeleton: { rootBoneId: 'shin', bones: [
    { id: 'shin', name: 'Shin', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
    { id: 'foot-left', name: 'Left Foot', parentId: 'shin', length: 5, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
  ] } };
  const instance = {
    id: 'hero-instance', characterId: 'hero',
    keyframes: [{ id: 't1', frame: 1, x: 20, y: 20, rotation: 0, scaleX: 1, scaleY: 1 }],
    constraints: [{ id: 'pin-foot', type: 'pin', rootBoneId: 'shin', childBoneId: 'foot-left', target: { x: 35, y: 20 } }],
  };
  const report = analyzeRigStability(projectFor(character, instance), {
    id: 'scene', durationFrames: 10, characters: [instance], camera: { x: 100, y: 100, zoom: 1, rotation: 0 },
  }, [1, 5, 10]);
  assert.equal(report.summary.footContactsChecked, 3);
  assert.equal(report.summary.footSlidingFindings, 0);
});

test('detects interior crossings between unrelated bone segments', () => {
  const character = { id: 'hero', skeleton: { rootBoneId: 'root', bones: [
    { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
    { id: 'arm-a', name: 'Arm A', parentId: 'root', length: 10, restAngle: 60, rotation: 0, minRotation: -180, maxRotation: 180, attachment: 0.2 },
    { id: 'arm-b', name: 'Arm B', parentId: 'root', length: 10, restAngle: 120, rotation: 0, minRotation: -180, maxRotation: 180, attachment: 0.8 },
  ] } };
  const instance = { id: 'hero-instance', characterId: 'hero', keyframes: [
    { id: 't1', frame: 1, x: 50, y: 50, rotation: 0, scaleX: 1, scaleY: 1 },
  ] };
  const report = analyzeRigStability(projectFor(character, instance), {
    id: 'scene', durationFrames: 10, characters: [instance], camera: { x: 100, y: 100, zoom: 1, rotation: 0 },
  }, [1]);
  assert.ok(report.findings.some(item => item.type === 'bone_intersection' && item.boneIds.includes('arm-a') && item.boneIds.includes('arm-b')));
});

test('projects skeleton endpoints through camera and reports off-frame poses', () => {
  const character = { id: 'hero', skeleton: { rootBoneId: 'root', bones: [
    { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
  ] } };
  const instance = { id: 'hero-instance', characterId: 'hero', keyframes: [
    { id: 't1', frame: 1, x: 250, y: 50, rotation: 0, scaleX: 1, scaleY: 1 },
  ] };
  const report = analyzeRigStability(projectFor(character, instance, 100, 100), {
    id: 'scene', durationFrames: 10, characters: [instance], camera: { x: 50, y: 50, zoom: 1, rotation: 0 },
  }, [1]);
  assert.ok(report.findings.some(item => item.type === 'out_of_frame' && item.characterId === 'hero-instance'));
});

test('rejects unbounded or invalid sample frames', () => {
  const project = projectFor({ id: 'hero', skeleton: { bones: [] } }, { id: 'i', characterId: 'hero' });
  const scene = { id: 'scene', durationFrames: 10, characters: [] };
  assert.throws(() => analyzeRigStability(project, scene, Array(17).fill(1)), /bounded/);
  assert.throws(() => analyzeRigStability(project, scene, [0]), /bounded/);
});


test('rig stability evaluates pin constraints against proportion-adjusted bone lengths', () => {
  const character = {
    id: 'hero',
    proportions: { headScale: 1, torsoScale: 1, limbScale: 2 },
    skeleton: { rootBoneId: 'shin', bones: [
      { id: 'shin', name: 'Shin', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
      { id: 'foot-left', name: 'Left Foot', parentId: 'shin', length: 5, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
    ] },
  };
  const instance = {
    id: 'hero-instance', characterId: 'hero',
    keyframes: [{ id: 't1', frame: 1, x: 20, y: 20, rotation: 0, scaleX: 1, scaleY: 1 }],
    constraints: [{ id: 'pin-foot', type: 'pin', rootBoneId: 'shin', childBoneId: 'foot-left', target: { x: 50, y: 20 } }],
  };
  const report = analyzeRigStability(projectFor(character, instance), {
    id: 'scene', durationFrames: 10, characters: [instance], camera: { x: 100, y: 100, zoom: 1, rotation: 0 },
  }, [1]);
  assert.equal(report.summary.footContactsChecked, 1);
  assert.equal(report.summary.footSlidingFindings, 0);
});

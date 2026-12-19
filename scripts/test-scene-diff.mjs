import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSceneFrames } from '../src/animation/sceneDiff.mjs';

const project = {
  settings: { width: 640, height: 360 },
  characters: [{
    id: 'hero', name: 'Hero', locked: true,
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'arm', name: 'arm', parentId: 'root', length: 12, restAngle: 0, rotation: 0, minRotation: -120, maxRotation: 120 },
    ] },
  }],
};
const scene = {
  id: 'scene-1', durationFrames: 24, background: '#fff',
  layers: [{
    id: 'layer-1', name: 'Characters', visible: true, locked: false, opacity: 1, zIndex: 0,
    objects: [{
      id: 'bus', kind: 'rect', x: 10, y: 20, width: 80, height: 40, stroke: '#000', fill: '#f00', strokeWidth: 1, opacity: 1,
      keyframes: [
        { id: 'a', frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
        { id: 'b', frame: 24, x: 110, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
      ],
    }],
    rasterCels: [{ id: 'ink-1', frame: 1, width: 8, height: 8, format: 'rgba8', data: '' }],
  }],
  characters: [{
    id: 'hero-instance', characterId: 'hero', name: 'Hero', zIndex: 1,
    keyframes: [
      { id: 'c', frame: 1, x: 100, y: 200, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: 'd', frame: 24, x: 200, y: 200, rotation: 0, scaleX: 1, scaleY: 1 },
    ],
    poseKeyframes: [
      { id: 'p1', frame: 1, pose: { arm: 0 } },
      { id: 'p2', frame: 24, pose: { arm: 60 } },
    ],
  }],
  camera: { x: 320, y: 180, zoom: 1, rotation: 0, keyframes: [
    { id: 'cam1', frame: 1, x: 320, y: 180, zoom: 1, rotation: 350 },
    { id: 'cam2', frame: 24, x: 300, y: 180, zoom: 1.2, rotation: -350 },
  ] },
};

test('semantic scene diff reports interpolated drawing, character pose, camera and cel changes', () => {
  const report = diffSceneFrames(project, scene, 1, 24);
  assert.equal(report.sceneId, 'scene-1');
  assert.equal(report.summary.objects, 1);
  assert.equal(report.changedObjects[0].changes.transform.x.delta, 100);
  assert.equal(report.summary.characters, 1);
  assert.equal(report.changedCharacters[0].changes.transform.x.delta, 100);
  assert.equal(report.changedCharacters[0].changes.pose.arm.delta, 60);
  assert.equal(report.cameraChanges.zoom.delta, 0.2);
  assert.equal(report.cameraChanges.rotation.delta, 20, 'rotation diff uses the shortest angular path');
  assert.equal(report.summary.rasterCelsModified, 1, 'a stored cel changes exposure visibility between the compared frames');
  assert.equal(report.summary.rasterCelsRemoved, 0, 'the cel remains stored in the project');
});

test('semantic scene diff rejects frames outside the scene and malformed duplicate tracks', () => {
  assert.throws(() => diffSceneFrames(project, scene, 0, 24), /fromFrame must be inside/);
  const malformed = structuredClone(scene);
  malformed.layers[0].objects[0].keyframes.push({ ...malformed.layers[0].objects[0].keyframes[1], id: 'duplicate-frame', frame: 24 });
  assert.throws(() => diffSceneFrames(project, malformed, 1, 24), /unique positive integer frames/);
});

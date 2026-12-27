import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cameraShakeOnProject } from '../src/animation/motionLibrary.mjs';
import { evaluateCameraSettings } from '../services/mcp-server/headlessRenderer.mjs';

const project = JSON.parse(await readFile(new URL('../fixtures/first-test-cartoon.rimanim', import.meta.url), 'utf8'));
const scene = project.scenes[0];
const original = structuredClone(project);
scene.camera = {
  x: 100, y: 120, zoom: 1, rotation: 0,
  keyframes: [
    { id: 'camera-start', frame: 1, x: 100, y: 120, zoom: 1, rotation: 0 },
    { id: 'camera-end', frame: scene.durationFrames, x: 220, y: 180, zoom: 1.2, rotation: 8 },
  ],
};

test('camera shake samples a deterministic damped offset and returns to the base track at both boundaries', () => {
  const result = cameraShakeOnProject(project, scene.id, {
    startFrame: 20, durationFrames: 48, amplitude: 12, rotationAmplitude: 1.5,
    frequency: 5, decay: 1.2, sampleCount: 24,
  });
  assert.equal(result.keyframes.length, 25);
  assert.equal(result.keyframes[0].frame, 20);
  assert.equal(result.keyframes.at(-1).frame, 68);
  assert.equal(result.sampleCount, 24);
  const repeated = cameraShakeOnProject(project, scene.id, {
    startFrame: 20, durationFrames: 48, amplitude: 12, rotationAmplitude: 1.5,
    frequency: 5, decay: 1.2, sampleCount: 24,
  });
  const withoutIds = keys => keys.map(({ id, ...key }) => key);
  assert.deepEqual(withoutIds(result.keyframes), withoutIds(repeated.keyframes), 'same scene and parameters must produce identical camera motion');
  const baseAt = frame => {
    const t = (frame - 1) / (scene.durationFrames - 1);
    return { x: 100 + (220 - 100) * t, y: 120 + (180 - 120) * t };
  };
  for (const frame of [result.keyframes[0], result.keyframes.at(-1)]) {
    const base = baseAt(frame.frame);
    assert.ok(Math.abs(frame.x - base.x) < 1e-8);
    assert.ok(Math.abs(frame.y - base.y) < 1e-8);
    assert.ok(Math.abs(frame.rotation - (8 * (frame.frame - 1) / (scene.durationFrames - 1))) < 1e-8);
  }
  assert.ok(result.keyframes.slice(1, -1).some(key => Math.abs(key.x - baseAt(key.frame).x) > 0.1 ||
    Math.abs(key.y - baseAt(key.frame).y) > 0.1 || Math.abs(key.rotation) > 0.01));
  assert.deepEqual(original.scenes[0].camera, undefined, 'the caller project is not mutated');
  assert.deepEqual(result.project.scenes[0].camera.keyframes.filter(key => key.frame < 20 || key.frame > 68)
    .map(key => key.id), ['camera-start', 'camera-end']);
});

test('camera shake protects existing keys, supports explicit replacement and validates bounded input', () => {
  const withCollision = structuredClone(project);
  withCollision.scenes[0].camera = {
    x: 0, y: 0, zoom: 1, rotation: 0,
    keyframes: [{ id: 'collision', frame: 30, x: 40, y: 50, zoom: 1, rotation: 0 }],
  };
  assert.throws(() => cameraShakeOnProject(withCollision, scene.id, {
    startFrame: 20, durationFrames: 48, sampleCount: 12,
  }), /replaceExisting=true/);
  const replaced = cameraShakeOnProject(withCollision, scene.id, {
    startFrame: 20, durationFrames: 48, sampleCount: 12, replaceExisting: true,
  });
  assert.equal(replaced.replacedKeyframes, 1);
  assert.ok(!replaced.project.scenes[0].camera.keyframes.some(key => key.id === 'collision'));
  assert.throws(() => cameraShakeOnProject(project, scene.id, {
    startFrame: 20, durationFrames: 1,
  }), /durationFrames/);
  assert.throws(() => cameraShakeOnProject(project, scene.id, {
    startFrame: 20, durationFrames: 48, frequency: 31,
  }), /frequency/);
  assert.throws(() => cameraShakeOnProject(project, scene.id, {
    startFrame: 20, durationFrames: 48, frequency: 13,
  }), /frequency/, '24 fps scenes must not author frequencies above the 12 Hz Nyquist limit');
  assert.throws(() => cameraShakeOnProject(project, scene.id, {
    startFrame: scene.durationFrames - 20, durationFrames: 48,
  }), /exceeds/);
});

test('camera shake samples the original cubic-bezier camera track without flattening its easing', () => {
  const withBezier = structuredClone(project);
  const scene = withBezier.scenes[0];
  scene.camera = {
    x: 100, y: 120, zoom: 1, rotation: 350,
    keyframes: [
      { id: 'bezier-start', frame: 1, x: 100, y: 120, zoom: 1, rotation: 350, easing: 'cubic-bezier(0.25,0.1,0.25,1)' },
      { id: 'bezier-end', frame: scene.durationFrames, x: 260, y: 210, zoom: 2, rotation: 10 },
    ],
  };
  const result = cameraShakeOnProject(withBezier, scene.id, {
    startFrame: 20, durationFrames: 48, amplitude: 0, rotationAmplitude: 0, sampleCount: 24,
  });
  const angularDifference = (a, b) => ((a - b + 540) % 360) - 180;
  for (const key of result.keyframes) {
    const expected = evaluateCameraSettings(scene.camera, withBezier.settings.width, withBezier.settings.height, key.frame);
    assert.ok(Math.abs(key.x - expected.x) < 1e-8);
    assert.ok(Math.abs(key.y - expected.y) < 1e-8);
    assert.ok(Math.abs(key.zoom - expected.zoom) < 1e-8);
    assert.ok(Math.abs(angularDifference(key.rotation, expected.rotation)) < 1e-8);
  }
});

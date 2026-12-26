import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeAnimationGraph } from '../src/quality/animationGraph.mjs';

const project = {
  settings: { fps: 24 },
  characters: [{
    id: 'hero', name: 'Hero',
    skeleton: { bones: [
      { id: 'root', name: 'Root', minRotation: -20, maxRotation: 20 },
      { id: 'foot', name: 'Foot', minRotation: -35, maxRotation: 35 },
    ] },
  }],
};
const scene = {
  id: 'scene-a', durationFrames: 240,
  layers: [{ id: 'layer-a', objects: [{ id: 'prop', keyframes: [
    { id: 'o1', frame: 1 }, { id: 'o2', frame: 100 }, { id: 'o3', frame: 220, easing: 'ease-in-out' },
  ] }] }],
  characters: [{
    id: 'hero-instance', characterId: 'hero',
    keyframes: [{ id: 't1', frame: 1 }, { id: 't2', frame: 240, easing: 'ease-in-out' }],
    poseKeyframes: [{ id: 'p1', frame: 12, pose: { root: 0, foot: 48 } }],
    animationLayers: [{ id: 'upper', name: 'Upper body', enabled: true, transformKeyframes: [], poseKeyframes: [
      { id: 'p2', frame: 24, pose: { foot: -42 } },
    ] }],
    constraints: [{ id: 'pin-foot', type: 'pin' }],
    mouthKeyframes: [{ id: 'm1', frame: 10, viseme: 'open' }],
  }],
  camera: { keyframes: [{ id: 'c1', frame: 1 }, { id: 'c2', frame: 240, easing: 'ease-out' }] },
};

test('summarizes authored tracks, linear segments, long interpolation spans, constraints and visemes', () => {
  const report = analyzeAnimationGraph(project, scene);
  assert.equal(report.summary.trackCount, 6);
  assert.equal(report.summary.constraints, 1);
  assert.equal(report.summary.visemeKeyframes, 1);
  assert.ok(report.summary.linearSegments >= 2);
  assert.ok(report.summary.longInterpolationSpans >= 1);
  assert.ok(report.observations.some(item => item.type === 'linear_easing'));
  assert.ok(report.observations.some(item => item.type === 'long_interpolation_span'));
});

test('detects pose keyframes that exceed the declared joint limits in base and additive tracks', () => {
  const report = analyzeAnimationGraph(project, scene);
  assert.equal(report.summary.poseLimitViolations, 2);
  assert.deepEqual(report.findings.map(item => [item.boneId, item.value, item.minimum, item.maximum]), [
    ['foot', 48, -35, 35],
    ['foot', -42, -35, 35],
  ]);
  assert.ok(report.findings.every(item => item.severity === 'high'));
});

test('reports static-analysis limitations instead of claiming foot sliding detection', () => {
  const report = analyzeAnimationGraph(project, scene);
  assert.ok(report.limitations.some(item => item.includes('Foot sliding')));
});

test('rejects missing project/scene structures rather than silently producing an empty report', () => {
  assert.throws(() => analyzeAnimationGraph(null, scene), /validated project and scene/);
  assert.throws(() => analyzeAnimationGraph(project, { durationFrames: 10 }), /validated project and scene/);
});

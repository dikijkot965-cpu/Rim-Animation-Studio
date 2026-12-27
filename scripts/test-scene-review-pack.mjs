import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSceneReviewPack } from '../src/quality/sceneReviewPack.mjs';

function rgba(value, width = 8, height = 8) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = value; data[i + 1] = value; data[i + 2] = value; data[i + 3] = 255;
  }
  return data.toString('base64');
}

test('builds a deterministic evenly spaced fallback review with source revision and sample metadata', () => {
  const seen = [];
  const scene = { id: 'scene-a', durationFrames: 100, layers: [], characters: [] };
  const report = buildSceneReviewPack({ project: { settings: { fps: 24 }, characters: [] },
    scene, sceneRevision: 'a'.repeat(64), sampleCount: 5,
    renderFrame(frame) { seen.push(frame); return { width: 8, height: 8, rgba: rgba(frame * 2), objectCount: 3 }; },
  });
  assert.deepEqual(seen, [1, 26, 51, 75, 100]);
  assert.deepEqual(report.sampleFrames, seen);
  assert.equal(report.sceneId, 'scene-a');
  assert.equal(report.sceneRevision, 'a'.repeat(64));
  assert.equal(report.frameCount, 5);
  assert.equal(report.samples[0].objectCount, 3);
  assert.equal(report.analysis, 'sampled-rendered-frames-animation-graph-and-rig-stability');
  assert.deepEqual(report.rigStability.sampleFrames, seen);
  assert.equal(report.rigStability.summary.riggedInstances, 0);
});

test('flags large temporal changes in sampled scene renders', () => {
  const report = buildSceneReviewPack({
    project: { settings: { fps: 24 }, characters: [] },
    scene: { id: 'scene-b', durationFrames: 12, layers: [], characters: [] }, sceneRevision: 'b'.repeat(64), sampleCount: 3,
    renderFrame(frame) { return { width: 8, height: 8, rgba: rgba(frame === 7 ? 250 : 10) }; },
  });
  assert.ok(report.findings.some(finding => finding.type === 'possible_flicker'));
});

test('merges authored pose joint-limit violations into the scored revision-bound review report', () => {
  const project = {
    settings: { fps: 24 },
    characters: [{ id: 'hero', name: 'Hero', skeleton: { bones: [
      { id: 'arm', name: 'Arm', minRotation: -30, maxRotation: 30 },
    ] } }],
  };
  const scene = {
    id: 'scene-pose', durationFrames: 24, layers: [],
    characters: [{ id: 'hero-instance', characterId: 'hero', keyframes: [], poseKeyframes: [
      { id: 'pose-key', frame: 12, pose: { arm: 52 } },
    ] }],
  };
  const report = buildSceneReviewPack({
    project, scene, sceneRevision: 'd'.repeat(64), sampleCount: 2,
    renderFrame: () => ({ width: 8, height: 8, rgba: rgba(90) }),
  });
  const finding = report.findings.find(item => item.type === 'pose_joint_limit_violation');
  assert.equal(finding.frame, 12);
  assert.equal(finding.boneId, 'arm');
  assert.equal(finding.value, 52);
  assert.equal(report.summary.high, 1);
  assert.ok(report.score < 100);
});

test('rejects invalid sample counts, oversized frames and malformed renderer output', () => {
  const scene = { id: 'scene-c', durationFrames: 20, layers: [], characters: [] };
  const base = { project: { settings: { fps: 24 }, characters: [] }, scene, sceneRevision: 'c'.repeat(64), renderFrame: () => ({ width: 8, height: 8, rgba: rgba(0) }) };
  assert.throws(() => buildSceneReviewPack({ ...base, sampleCount: 17 }), /2 to 16/);
  assert.throws(() => buildSceneReviewPack({ ...base, renderFrame: () => ({ width: 2049, height: 1024, rgba: '' }) }), /2,097,152/);
  assert.throws(() => buildSceneReviewPack({ ...base, renderFrame: () => ({ width: 8, height: 8, rgba: 'AA==' }) }), /canonical base64/);
  assert.throws(() => buildSceneReviewPack({ ...base, renderFrame: () => null }), /Renderer must return/);
  assert.throws(() => buildSceneReviewPack({ ...base, sceneRevision: 'not-a-hash' }), /SHA-256/);
  assert.throws(() => buildSceneReviewPack({ ...base, renderFrame: () => ({ width: -8, height: -8, rgba: rgba(0) }) }), /positive/);
  assert.throws(() => buildSceneReviewPack({ ...base, renderFrame: () => ({ width: 8, height: 8, rgba: '!!!!' }) }), /canonical base64/);
});


test('prioritizes pin-contact boundaries, authored pose keys and detected motion extrema within the sample budget', () => {
  const scene = {
    id: 'semantic-shot', durationFrames: 100, layers: [],
    characters: [{
      id: 'hero-instance', characterId: 'hero',
      keyframes: [
        { id: 'move-a', frame: 20, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 },
        { id: 'move-b', frame: 30, x: 12, y: 0, rotation: 0, scaleX: 1, scaleY: 1 },
        { id: 'move-c', frame: 40, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 },
      ],
      poseKeyframes: [
        { id: 'pose-a', frame: 45, pose: { arm: 0 } },
        { id: 'pose-peak', frame: 55, pose: { arm: 40 } },
        { id: 'pose-c', frame: 65, pose: { arm: 0 } },
      ],
      constraints: [{ id: 'foot-pin', type: 'pin', rootBoneId: 'leg', childBoneId: 'foot', target: { x: 0, y: 0 }, startFrame: 60, endFrame: 70 }],
    }],
  };
  const report = buildSceneReviewPack({
    project: { settings: { fps: 24 }, characters: [] },
    scene, sceneRevision: 'e'.repeat(64), sampleCount: 7,
    renderFrame: () => ({ width: 8, height: 8, rgba: rgba(80) }),
  });
  assert.equal(report.sampleFrames.length, 7);
  assert.ok(report.sampleFrames.includes(1) && report.sampleFrames.includes(100));
  assert.ok(report.sampleFrames.includes(30), 'turnaround extremum must be selected');
  assert.ok(report.sampleFrames.includes(55), 'pose-angle extremum must be selected');
  assert.ok(report.sampleFrames.includes(60) && report.sampleFrames.includes(70), 'pin contact boundaries must be selected');
  assert.ok(report.sampleFrameReasons[30].includes('character-transform-extreme-x'));
  assert.ok(report.sampleFrameReasons[55].includes('character-pose-extreme-arm'));
  assert.ok(report.sampleFrameReasons[60].includes('pin-contact-start'));
  assert.deepEqual(report.samples.map(sample => sample.reasons), report.sampleFrames.map(frame => report.sampleFrameReasons[frame]));
});

test('semantic review sampling is deterministic and never exceeds sixteen rendered frames', () => {
  const keys = Array.from({ length: 60 }, (_, index) => ({
    id: 'key-' + index, frame: index + 1, x: Math.sin(index) * 10, y: index,
    rotation: index * 6, scaleX: 1, scaleY: 1,
  }));
  const scene = {
    id: 'dense-shot', durationFrames: 120, layers: [],
    characters: [{ id: 'hero-instance', characterId: 'hero', keyframes: keys, poseKeyframes: [], constraints: [] }],
  };
  const render = () => ({ width: 8, height: 8, rgba: rgba(40) });
  const first = buildSceneReviewPack({ project: { settings: { fps: 24 }, characters: [] }, scene, sceneRevision: 'f'.repeat(64), sampleCount: 16, renderFrame: render });
  const second = buildSceneReviewPack({ project: { settings: { fps: 24 }, characters: [] }, scene, sceneRevision: 'f'.repeat(64), sampleCount: 16, renderFrame: render });
  assert.deepEqual(first.sampleFrames, second.sampleFrames);
  assert.equal(first.sampleFrames.length, 16);
  assert.ok(first.sampleFrames.includes(1) && first.sampleFrames.includes(120));
});

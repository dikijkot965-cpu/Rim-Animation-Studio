import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeFrameSequence, planMinimalRepairs } from '../src/quality/continuityAnalyzer.mjs';

function frame(value, width = 8, height = 8) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = value; data[i+1] = value; data[i+2] = value; data[i+3] = 255; }
  return { width, height, data };
}

test('detects temporal luminance spikes without silently classifying cuts as errors', () => {
  const report = analyzeFrameSequence([frame(20), frame(250), frame(20)]);
  assert.ok(report.findings.some(item => item.type === 'possible_flicker'));
  assert.equal(report.confidence.visual, 'heuristic');
  assert.ok(report.limitations.some(item => item.includes('intentional cuts')));
});

test('detects appearance and wardrobe signature drift independently', () => {
  const report = analyzeFrameSequence([frame(90), frame(90)], { characterTracks: [{ id: 'cat', samples: [
    { frame: 1, appearanceHash: 'face-a', clothingHash: 'coat-a', x: 2, y: 3 },
    { frame: 2, appearanceHash: 'face-b', clothingHash: 'coat-b', x: 3, y: 4 },
  ] }] });
  assert.ok(report.findings.some(item => item.type === 'appearance_drift'));
  assert.ok(report.findings.some(item => item.type === 'clothing_drift'));
});

test('flags abrupt landmark motion and creates revision-bound, approval-only proposals', () => {
  const report = analyzeFrameSequence([frame(90), frame(90), frame(90)], { characterTracks: [{ id: 'imp', samples: [
    { frame: 1, x: 0, y: 0 }, { frame: 2, x: 100, y: 0 }, { frame: 3, x: 101, y: 0 },
  ] }] });
  assert.ok(report.findings.some(item => item.type === 'motion_jump'));
  const plan = planMinimalRepairs(report, 'sha256:scene-v4');
  assert.equal(plan.automaticMutation, false);
  assert.ok(plan.proposals.every(item => item.requiresApproval));
  assert.ok(plan.proposals.every(item => item.preserve.includes('unrelated_layers') || item.preserve.includes('background') || item.preserve.includes('all_other_characters')));
});

test('rejects malformed and over-budget frame inputs', () => {
  assert.throws(() => analyzeFrameSequence([frame(1)]), /2\.\.300/);
  assert.throws(() => analyzeFrameSequence([frame(1), { width: 8, height: 8, data: new Uint8Array(3) }]), /tightly packed/);
  assert.throws(() => analyzeFrameSequence([frame(1, 32, 32), frame(2, 32, 32)], { maxPixels: 100 }), /maxPixels/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { sampleStride: 0 }), /sampleStride/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { maxFrames: 9999 }), /hard safety limit/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { characterTracks: [null] }), /character track/);
});

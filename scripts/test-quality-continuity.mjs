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

test('detects appearance drift directly from tracked pixel regions without precomputed identity hashes', () => {
  const before=frame(90), after=frame(90);
  for(let y=0;y<8;y++) for(let x=0;x<8;x++) {
    const offset=(y*8+x)*4;
    const color=y<4?[0,0,0]:[0,255,0];
    before.data[offset]=color[0];before.data[offset+1]=color[1];before.data[offset+2]=color[2];
    after.data[offset]=color[0];after.data[offset+1]=color[1];after.data[offset+2]=color[2];
    before.data[offset+3]=after.data[offset+3]=255;
  }
  for(let y=0;y<4;y++) for(let x=0;x<8;x++) {
    const offset=(y*8+x)*4;
    before.data[offset]=255;before.data[offset+1]=0;before.data[offset+2]=0;
    after.data[offset]=0;after.data[offset+1]=0;after.data[offset+2]=255;
  }
  const report=analyzeFrameSequence([before,after],{characterTracks:[{id:'kot',samples:[
    {frame:1,appearanceRegion:{x:0,y:0,width:8,height:4},clothingRegion:{x:0,y:4,width:8,height:4}},
    {frame:2,appearanceRegion:{x:0,y:0,width:8,height:4},clothingRegion:{x:0,y:4,width:8,height:4}},
  ]}]});
  assert.ok(report.findings.some(item=>item.type==='appearance_drift'));
  assert.ok(!report.findings.some(item=>item.type==='clothing_drift'));
  assert.equal(report.confidence.identity,'pixel-region-signature');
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

test('creates a narrowly scoped approval-only proposal for a joint-limit violation', () => {
  const report = { schemaVersion: 1, findings: [{
    type: 'pose_joint_limit_violation', severity: 'high', characterId: 'hero-instance',
    boneId: 'foot', frame: 48, value: 52, minimum: -35, maximum: 35,
  }] };
  const plan = planMinimalRepairs(report, 'sha256:scene-v5');
  assert.equal(plan.automaticMutation, false);
  assert.equal(plan.proposals.length, 1);
  assert.equal(plan.proposals[0].action, 'clamp_pose_rotation_to_declared_joint_limits');
  assert.equal(plan.proposals[0].scope, 'single_bone_single_keyframe');
  assert.equal(plan.proposals[0].requiresApproval, true);
  assert.ok(plan.proposals[0].preserve.includes('other_bones'));
});

test('rejects malformed and over-budget frame inputs', () => {
  assert.throws(() => analyzeFrameSequence([frame(1)]), /2\.\.300/);
  assert.throws(() => analyzeFrameSequence([frame(1), { width: 8, height: 8, data: new Uint8Array(3) }]), /tightly packed/);
  assert.throws(() => analyzeFrameSequence([frame(1, 32, 32), frame(2, 32, 32)], { maxPixels: 100 }), /maxPixels/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { sampleStride: 0 }), /sampleStride/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { maxFrames: 9999 }), /hard safety limit/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { characterTracks: [null] }), /character track/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { sampleStride: 0 }), /sampleStride/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { maxFrames: 9999 }), /hard safety limit/);
  assert.throws(() => analyzeFrameSequence([frame(1), frame(2)], { characterTracks: [null] }), /character track/);
});

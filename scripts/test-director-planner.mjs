import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDirectorPlan } from '../src/production/directorPlanner.mjs';

const project = {
  id: 'project-1', name: 'sample', updatedAt: '2026-12-07T00:00:00.000Z',
  settings: { width: 1920, height: 1080, fps: 24 },
  characters: [{ id: 'cat', name: 'Cat', locked: true, skeleton: { bones: [] } }],
  scenes: [{
    id: 'scene-1', name: 'Opening', durationFrames: 120,
    camera: { x: 960, y: 540, zoom: 1, rotation: 0 },
    layers: [{ id: 'background', visible: true, objects: [] }],
    characters: [{ id: 'instance-1', characterId: 'cat', keyframes: [{ frame: 1 }, { frame: 60 }] }],
  }],
};

test('AI Director creates a deterministic plan linked to Character and Scene Studio data', () => {
  const plan = buildDirectorPlan(project, 'scene-1');
  assert.equal(plan.mode, 'deterministic-orchestration');
  assert.equal(plan.automaticMutation, false);
  assert.equal(plan.scene.id, 'scene-1');
  assert.equal(plan.stages.find(stage => stage.name === 'character_assets').status, 'ready');
  assert.equal(plan.stages.find(stage => stage.name === 'scene_layout').status, 'ready');
  assert.equal(plan.stages.find(stage => stage.name === 'animation').status, 'ready');
  assert.deepEqual(plan.suggestedTaskStages, ['analysis','character_assets','scene_layout','animation','quality_control','repair','render','delivery']);
});

test('AI Director reports missing Character DNA and invalid scene output without mutating the project', () => {
  const broken = structuredClone(project);
  broken.scenes[0].characters[0].characterId = 'missing';
  broken.scenes[0].camera.zoom = 0;
  const before = JSON.stringify(broken);
  const plan = buildDirectorPlan(broken, 'scene-1');
  assert.equal(plan.readiness.ready, false);
  assert.ok(plan.findings.some(finding => finding.severity === 'blocker'));
  assert.equal(JSON.stringify(broken), before);
});

test('AI Director rejects unknown scenes', () => {
  assert.throws(() => buildDirectorPlan(project, 'unknown'), /Scene not found/);
});

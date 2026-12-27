import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createSceneTemplate, layoutSceneCharacters, applyPropInteraction } from '../src/animation/sceneComposition.mjs';
import { projectSchema } from '../src/core/projectSchema.mjs';

const now = '2026-12-27T00:00:00.000Z';
const makeCharacter = (id, name) => ({
  id, name, description: '', palette: [], locked: false, referenceAssetIds: [],
  proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
  appearance: { hair: '', eyes: '', clothing: '', accessories: [] }
});
function makeProject() {
  return {
    format: 'rimanim', schemaVersion: 1, id: 'project', name: 'Composition test',
    createdAt: now, updatedAt: now,
    settings: { width: 1920, height: 1080, fps: 24 },
    characters: [makeCharacter('char-a', 'A'), makeCharacter('char-b', 'B'), makeCharacter('char-c', 'C')],
    scenes: [{
      id: 'base', name: 'Base', durationFrames: 240, background: '#ffffff',
      layers: [], characters: []
    }],
    motionLibrary: []
  };
}
let idCounter = 0;
const createId = () => 'generated-' + (++idCounter);
const validate = project => {
  const result = projectSchema.safeParse(project);
  assert.equal(result.success, true, result.success ? '' : JSON.stringify(result.error.issues));
};

test('blank template creates a valid empty scene without mutating its source', () => {
  const project = makeProject();
  const result = createSceneTemplate(project, { sceneId: 'blank-1', template: 'blank' }, createId);
  validate(result.project);
  assert.equal(result.scene.layers.length, 3);
  assert.equal(result.scene.characters.length, 0);
  assert.equal(result.scene.durationFrames, 240);
  assert.equal(project.scenes.length, 1);
});

test('dialog two-shot creates two instances with opposing facing and a framed camera', () => {
  const project = makeProject();
  const result = createSceneTemplate(project, {
    sceneId: 'dialog-1', template: 'dialog-two-shot', characterIds: ['char-a', 'char-b']
  }, createId);
  validate(result.project);
  assert.equal(result.scene.characters.length, 2);
  assert.ok(result.scene.characters[0].keyframes[0].x < result.scene.characters[1].keyframes[0].x);
  assert.equal(result.scene.characters[0].keyframes[0].rotation, 0);
  assert.equal(result.scene.characters[1].keyframes[0].rotation, 180);
  assert.equal(result.scene.camera.zoom, 0.78);
});

test('walk-through template creates deterministic path endpoints within scene duration', () => {
  const project = makeProject();
  const result = createSceneTemplate(project, {
    sceneId: 'walk-1', template: 'walk-through', characterIds: ['char-a', 'char-b'], durationFrames: 120
  }, createId);
  validate(result.project);
  assert.equal(result.scene.characters.length, 2);
  for (const instance of result.scene.characters) {
    assert.equal(instance.keyframes.length, 2);
    assert.equal(instance.keyframes[0].frame, 1);
    assert.equal(instance.keyframes[1].frame, 120);
    assert.ok(instance.keyframes[1].x > instance.keyframes[0].x);
  }
});

test('room preset uses schema-valid vector geometry and named production layers', () => {
  const project = makeProject();
  const result = createSceneTemplate(project, {
    sceneId: 'room-1', template: 'room-preset', characterIds: ['char-a']
  }, createId);
  validate(result.project);
  assert.deepEqual(result.scene.layers.map(item => item.name), ['Архитектура', 'Реквизит', 'Персонажи', 'Передний план']);
  assert.equal(result.scene.layers[0].objects.length, 4);
  assert.equal(result.objectCount, 4);
});

test('layout evenly spaces instances and offsets every key without changing timing or easing', () => {
  const project = makeProject();
  const scene = project.scenes[0];
  scene.characters = ['char-a', 'char-b', 'char-c'].map((characterId, index) => ({
    id: 'instance-' + index, characterId, name: characterId,
    keyframes: [
      { id: 'k-' + index + '-1', frame: 1, x: 100 + index * 100, y: 300 + index * 10, rotation: 0, scaleX: 1, scaleY: 1, easing: 'ease-in-out' },
      { id: 'k-' + index + '-2', frame: 80, x: 200 + index * 100, y: 400 + index * 10, rotation: 10, scaleX: 1, scaleY: 1 }
    ],
    poseKeyframes: []
  }));
  const before = structuredClone(project);
  const result = layoutSceneCharacters(project, {
    sceneId: 'base', instanceIds: ['instance-0', 'instance-1', 'instance-2'],
    operation: 'space-evenly-x', margin: 100
  }, createId);
  validate(result.project);
  assert.equal(result.changedInstances, 3);
  const arranged = result.project.scenes[0].characters;
  assert.deepEqual(arranged.map(item => item.keyframes[0].x), [100, 960, 1820]);
  assert.equal(arranged[0].keyframes[0].easing, 'ease-in-out');
  assert.equal(arranged[0].keyframes[1].frame, 80);
  assert.equal(arranged[0].keyframes[1].x - arranged[0].keyframes[0].x, 100);
  assert.deepEqual(project, before);
});

test('face-each-other rotates the entire animation track by a constant offset', () => {
  const project = makeProject();
  project.scenes[0].characters = ['char-a', 'char-b'].map((characterId, index) => ({
    id: 'face-' + index, characterId, name: characterId,
    keyframes: [
      { id: 'f-' + index + '-1', frame: 1, x: 100 + index * 500, y: 300, rotation: 15, scaleX: 1, scaleY: 1 },
      { id: 'f-' + index + '-2', frame: 90, x: 200 + index * 500, y: 300, rotation: 35, scaleX: 1, scaleY: 1 }
    ], poseKeyframes: []
  }));
  const result = layoutSceneCharacters(project, {
    sceneId: 'base', instanceIds: ['face-0', 'face-1'], operation: 'face-each-other'
  }, createId);
  const [left, right] = result.project.scenes[0].characters;
  assert.equal(left.keyframes[0].rotation, 0);
  assert.equal(left.keyframes[1].rotation, 20);
  assert.equal(right.keyframes[0].rotation, 180);
  assert.equal(right.keyframes[1].rotation, 200);
});

test('keep-distance preserves pair midpoint and applies the requested separation', () => {
  const project = makeProject();
  project.scenes[0].characters = ['char-a', 'char-b'].map((characterId, index) => ({
    id: 'pair-' + index, characterId, name: characterId,
    keyframes: [{ id: 'p-' + index, frame: 1, x: 300 + index * 400, y: 500, rotation: 0, scaleX: 1, scaleY: 1 }],
    poseKeyframes: []
  }));
  const result = layoutSceneCharacters(project, {
    sceneId: 'base', instanceIds: ['pair-0', 'pair-1'], operation: 'keep-distance', distance: 600
  }, createId);
  const xs = result.project.scenes[0].characters.map(item => item.keyframes[0].x);
  assert.equal(xs[1] - xs[0], 600);
  assert.equal((xs[0] + xs[1]) / 2, 500);
});

test('align-bottom moves roots to a common baseline while preserving vertical offsets within each track', () => {
  const project = makeProject();
  project.scenes[0].characters = ['char-a', 'char-b'].map((characterId, index) => ({
    id: 'align-' + index, characterId, name: characterId,
    keyframes: [
      { id: 'a-' + index + '-1', frame: 1, x: 100 + index * 200, y: 300 + index * 100, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: 'a-' + index + '-2', frame: 20, x: 110 + index * 200, y: 350 + index * 100, rotation: 0, scaleX: 1, scaleY: 1 }
    ], poseKeyframes: []
  }));
  const result = layoutSceneCharacters(project, {
    sceneId: 'base', instanceIds: ['align-0', 'align-1'], operation: 'align-bottom'
  }, createId);
  const ys = result.project.scenes[0].characters.map(item => item.keyframes.map(key => key.y));
  assert.deepEqual(ys, [[400, 450], [400, 450]]);
});

test('empty and unsorted tracks are normalized without losing the requested layout position', () => {
  const project = makeProject();
  project.scenes[0].characters = [
    { id: 'empty', characterId: 'char-a', name: 'Empty', keyframes: [], poseKeyframes: [] },
    { id: 'unsorted', characterId: 'char-b', name: 'Unsorted', keyframes: [
      { id: 'late', frame: 60, x: 700, y: 400, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: 'early', frame: 1, x: 300, y: 400, rotation: 0, scaleX: 1, scaleY: 1 }
    ], poseKeyframes: [] }
  ];
  const result = layoutSceneCharacters(project, {
    sceneId: 'base', instanceIds: ['empty', 'unsorted'], operation: 'space-evenly-x', margin: 100
  }, createId);
  validate(result.project);
  const [empty, unsorted] = result.project.scenes[0].characters;
  assert.equal(empty.keyframes.length, 1);
  assert.equal(empty.keyframes[0].x, 1820);
  assert.equal(unsorted.keyframes.find(key => key.frame === 1).x, 100);
  assert.equal(unsorted.keyframes.find(key => key.frame === 60).x, 500);
});


test('take, put and snap-hand author bone-aware prop keys and preserve unrelated frames', () => {
  const project = makeProject();
  project.characters[0].skeleton = { bones: [{ id: 'hand' }] };
  const scene = project.scenes[0];
  scene.layers = [{
    id: 'props', name: 'Props', visible: true, locked: false, opacity: 1,
    objects: [{
      id: 'cup', kind: 'rect', x: 20, y: 30, width: 20, height: 10,
      stroke: '#000000', fill: '#ff0000', strokeWidth: 1, opacity: 1, keyframes: []
    }]
  }];
  scene.characters = [{
    id: 'actor', characterId: 'char-a', name: 'Actor',
    keyframes: [{ id: 'actor-k1', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }],
    poseKeyframes: []
  }];
  const resolveHand = (_character, _instance, frame, boneId) => {
    assert.equal(boneId, 'hand');
    return { x: frame * 10, y: 100, rotation: 45 };
  };
  const take = applyPropInteraction(project, {
    sceneId: 'base', layerId: 'props', objectId: 'cup', instanceId: 'actor', handBoneId: 'hand',
    action: 'take', startFrame: 1, endFrame: 10
  }, createId, resolveHand);
  const taken = take.project.scenes[0].layers[0].objects[0].keyframes;
  assert.equal(taken.length, 2);
  assert.deepEqual(taken.map(key => key.frame), [1, 10]);
  assert.deepEqual([taken[0].x, taken[0].y], [20, 30]);
  assert.deepEqual([taken[1].x, taken[1].y, taken[1].rotation], [90, 95, 45]);
  assert.equal(project.scenes[0].layers[0].objects[0].keyframes.length, 0);

  assert.throws(() => applyPropInteraction(take.project, {
    sceneId: 'base', layerId: 'props', objectId: 'cup', instanceId: 'actor', handBoneId: 'hand',
    action: 'put', startFrame: 10, endFrame: 20, targetX: 200, targetY: 300
  }, createId, resolveHand), /collides/);
  const put = applyPropInteraction(take.project, {
    sceneId: 'base', layerId: 'props', objectId: 'cup', instanceId: 'actor', handBoneId: 'hand',
    action: 'put', startFrame: 10, endFrame: 20, targetX: 200, targetY: 300, replaceExisting: true
  }, createId, resolveHand);
  const putKeys = put.project.scenes[0].layers[0].objects[0].keyframes;
  assert.deepEqual(putKeys.map(key => key.frame), [1, 10, 20]);
  assert.deepEqual([putKeys.at(-1).x, putKeys.at(-1).y], [190, 295]);

  const snap = applyPropInteraction(project, {
    sceneId: 'base', layerId: 'props', objectId: 'cup', instanceId: 'actor', handBoneId: 'hand',
    action: 'snap-hand', frame: 5
  }, createId, resolveHand);
  const snapKey = snap.project.scenes[0].layers[0].objects[0].keyframes[0];
  assert.deepEqual([snapKey.x, snapKey.y, snapKey.rotation], [40, 95, 45]);
});


test('hand contact centers a non-uniformly scaled prop around the bone endpoint', () => {
  const project = makeProject();
  project.characters[0].skeleton = { bones: [{ id: 'hand' }] };
  project.scenes[0].layers = [{
    id: 'props', name: 'Props', visible: true, locked: false, opacity: 1,
    objects: [{
      id: 'scaled-cup', kind: 'rect', x: 0, y: 0, width: 20, height: 10,
      stroke: '#000000', fill: '#ff0000', strokeWidth: 0, opacity: 1,
      keyframes: [{ id: 'scale-key', frame: 1, x: 0, y: 0, rotation: 30, scaleX: 2, scaleY: 0.5, opacity: 1 }]
    }]
  }];
  project.scenes[0].characters = [{
    id: 'actor', characterId: 'char-a', name: 'Actor',
    keyframes: [{ id: 'actor-key', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }]
  }];
  const result = applyPropInteraction(project, {
    sceneId: 'base', layerId: 'props', objectId: 'scaled-cup', instanceId: 'actor', handBoneId: 'hand',
    action: 'snap-hand', frame: 5
  }, createId, () => ({ x: 50, y: 100, rotation: 90 }));
  const key = result.project.scenes[0].layers[0].objects[0].keyframes.find(item => item.frame === 5);
  assert.deepEqual([key.x, key.y], [40, 95]);
  assert.equal(key.rotation, 90);
  assert.equal(key.scaleX, 2);
  assert.equal(key.scaleY, 0.5);
});

test('prop interactions reject locked layers, unknown bones and invalid frame ranges', () => {
  const project = makeProject();
  project.characters[0].skeleton = { bones: [{ id: 'hand' }] };
  project.scenes[0].layers = [{
    id: 'props', name: 'Props', visible: true, locked: true, opacity: 1,
    objects: [{ id: 'cup', kind: 'rect', x: 0, y: 0, width: 20, height: 20, stroke: '#000', fill: '#f00', strokeWidth: 0, opacity: 1 }]
  }];
  project.scenes[0].characters = [{
    id: 'actor', characterId: 'char-a', name: 'Actor',
    keyframes: [{ id: 'actor-key', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }]
  }];
  const resolver = () => ({ x: 10, y: 10, rotation: 0 });
  const args = { sceneId: 'base', layerId: 'props', objectId: 'cup', instanceId: 'actor', handBoneId: 'hand', action: 'snap-hand', frame: 1 };
  assert.throws(() => applyPropInteraction(project, args, createId, resolver), /locked layer/);
  project.scenes[0].layers[0].locked = false;
  assert.throws(() => applyPropInteraction(project, { ...args, handBoneId: 'missing' }, createId, resolver), /handBoneId/);
  assert.throws(() => applyPropInteraction(project, { ...args, frame: 241 }, createId, resolver), /inside the scene duration/);
});

test('invalid template, missing characters, duplicate scene IDs and invalid layout inputs are rejected', () => {
  const project = makeProject();
  assert.throws(() => createSceneTemplate(project, { sceneId: 'x', template: 'unknown' }, createId), /Unsupported scene template/);
  assert.throws(() => createSceneTemplate(project, { sceneId: 'x', template: 'dialog-two-shot', characterIds: ['char-a'] }, createId), /exactly two/);
  assert.throws(() => createSceneTemplate(project, { sceneId: 'base', template: 'blank' }, createId), /already exists/);
  assert.throws(() => createSceneTemplate(project, { sceneId: 'walk', template: 'walk-through', characterIds: ['char-a'], durationFrames: 24 }, createId), /at least 60/);
  assert.throws(() => createSceneTemplate(project, { sceneId: 'bad', template: 'room-preset', characterIds: ['missing'] }, createId), /Character DNA not found/);
  assert.throws(() => layoutSceneCharacters(project, { sceneId: 'base', instanceIds: ['a','b'], operation: 'keep-distance' }, createId), /Character instance not found/);
});

test('source and deployed shared bundle are byte-identical and both MCP registries expose the tools', async () => {
  const [source, shared, local, remote] = await Promise.all([
    readFile(new URL('../src/animation/sceneComposition.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/_shared/src/animation/sceneComposition.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../services/mcp-server/server.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/core.mjs', import.meta.url), 'utf8')
  ]);
  assert.equal(source, shared);
  for (const name of ['studio_create_scene_template', 'studio_layout_characters']) {
    assert.ok(local.includes("name: '" + name + "'"));
    assert.ok(remote.includes("name: '" + name + "'"));
    assert.ok(local.includes("case '" + name + "'"));
    assert.ok(remote.includes("case '" + name + "'"));
  }
});

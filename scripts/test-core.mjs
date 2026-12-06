import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(tmpdir(), 'rim-animation-core-'));
try {
  const compile = spawnSync('tsc', [join(root, 'src/core/types.ts'), join(root, 'src/animation/interpolate.ts'), join(root, 'src/animation/onionSkin.ts'), join(root, 'src/animation/geometry.ts'), join(root, 'src/animation/videoExport.ts'), join(root, 'src/core/history.ts'), join(root, 'src/core/projectMutations.ts'), '--target', 'ES2022', '--module', 'commonjs', '--outDir', out, '--strict', '--skipLibCheck'], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  const { createProject } = await import(`file://${join(out, 'core/types.js')}`);
  const { interpolateKeyframes, interpolateObjectKeyframes } = await import(`file://${join(out, 'animation/interpolate.js')}`);
  const { getOnionSkinFrames } = await import(`file://${join(out, 'animation/onionSkin.js')}`);
  const { getDrawingBounds, hitTestDrawingObject } = await import(`file://${join(out, 'animation/geometry.js')}`);
  const { renderSceneFrame, validateBrowserRenderSettings } = await import(`file://${join(out, 'animation/videoExport.js')}`);
  const renderCalls = { clear: 0, fill: 0, stroke: 0, save: 0, restore: 0 };
  const mockContext = {
    globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1,
    clearRect() { renderCalls.clear += 1; }, fillRect() { renderCalls.fill += 1; },
    strokeRect() { renderCalls.stroke += 1; }, save() { renderCalls.save += 1; },
    restore() { renderCalls.restore += 1; }, translate() {}, rotate() {}, scale() {},
    beginPath() {}, ellipse() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {},
  };
  const renderScene = createProject('Render test').scenes[0];
  renderScene.layers[0].objects.push({ id:'render-rect', kind:'rect', x:20, y:30, width:80, height:50, stroke:'#111111', fill:'#ffffff', strokeWidth:2, opacity:1 });
  renderScene.layers.push({ id:'hidden', name:'Hidden', visible:false, locked:false, opacity:1, objects:[{ id:'hidden-rect', kind:'rect', x:0, y:0, width:10, height:10, stroke:'#000000', fill:'#000000', strokeWidth:1, opacity:1 }] });
  renderSceneFrame(mockContext, renderScene, 1920, 1080, 1);
  assert.equal(renderCalls.clear, 1);
  assert.equal(renderCalls.fill, 2, 'background and visible filled object render; hidden layer is skipped');
  assert.equal(renderCalls.stroke, 1);
  assert.doesNotThrow(() => validateBrowserRenderSettings(1920, 1080, 24, 240));
  assert.throws(() => validateBrowserRenderSettings(7680, 1080, 24, 240), /3840/);
  assert.throws(() => validateBrowserRenderSettings(1920, 1080, 61, 240), /60 FPS/);
  assert.throws(() => validateBrowserRenderSettings(1920, 1080, 24, 10_801), /10 800/);
  assert.deepEqual(getOnionSkinFrames(5, 10), [{frame:4,opacity:0.2,tint:'#e07b65'},{frame:6,opacity:0.14,tint:'#69b9d0'}]);
  assert.deepEqual(getOnionSkinFrames(1, 10), [{frame:2,opacity:0.14,tint:'#69b9d0'}]);
  assert.deepEqual(getOnionSkinFrames(10, 10), [{frame:9,opacity:0.2,tint:'#e07b65'}]);
  assert.deepEqual(getOnionSkinFrames(0, 0), []);
  const { createHistory, recordHistory, undoHistory, redoHistory } = await import(`file://${join(out, 'core/history.js')}`);
  const { moveObjectAtFrame, addObjectKeyframe, setObjectKeyframeEasing, updateObjectPropertiesAtFrame, deleteObjectKeyframe, moveObjectKeyframe, updateCharacterDNA } = await import(`file://${join(out, 'core/projectMutations.js')}`);
  const project = createProject('Core smoke test');
  assert.equal(project.format, 'rimanim');
  assert.deepEqual(project.settings, { width: 1920, height: 1080, fps: 24 });
  assert.equal(project.scenes.length, 1);
  const keys = [
    { id: 'a', frame: 1, x: 0, y: 10, rotation: 0, scaleX: 1, scaleY: 1 },
    { id: 'b', frame: 11, x: 100, y: 30, rotation: 90, scaleX: 2, scaleY: 2 }
  ];
  assert.deepEqual(interpolateKeyframes(keys, 1), { x: 0, y: 10, rotation: 0, scaleX: 1, scaleY: 1 });
  assert.deepEqual(interpolateKeyframes(keys, 6), { x: 50, y: 20, rotation: 45, scaleX: 1.5, scaleY: 1.5 });
  assert.deepEqual(interpolateKeyframes(keys, 20), { x: 100, y: 30, rotation: 90, scaleX: 2, scaleY: 2 });
  assert.equal(interpolateKeyframes([], 3), null);
  const { applyEasing } = await import(`file://${join(out, 'animation/interpolate.js')}`);
  assert.equal(applyEasing(0.5, 'linear'), 0.5);
  assert.equal(applyEasing(0.5, 'ease-in'), 0.25);
  assert.equal(applyEasing(0.5, 'ease-out'), 0.75);
  assert.equal(applyEasing(0.5, 'ease-in-out'), 0.5);
  assert.equal(applyEasing(-1, 'ease-in'), 0);
  assert.equal(applyEasing(2, 'ease-out'), 1);
  const objectKeys = [
    { id: 'o1', frame: 1, x: 10, y: 20, rotation: 350, scaleX: 1, scaleY: 1, opacity: 1 },
    { id: 'o2', frame: 11, x: 110, y: 70, rotation: 10, scaleX: 2, scaleY: 0.5, opacity: 0.5 }
  ];
  assert.deepEqual(interpolateObjectKeyframes(objectKeys, 1, {x:0,y:0,rotation:0,scaleX:1,scaleY:1,opacity:1}), {x:10,y:20,rotation:350,scaleX:1,scaleY:1,opacity:1});
  const middle = interpolateObjectKeyframes(objectKeys, 6, {x:0,y:0,rotation:0,scaleX:1,scaleY:1,opacity:1});
  assert.equal(middle.x, 60); assert.equal(middle.y, 45); assert.equal(middle.rotation, 360); assert.equal(middle.scaleX, 1.5); assert.equal(middle.scaleY, 0.75); assert.equal(middle.opacity, 0.75);
  const easedKeys = [{...objectKeys[0], easing:'ease-in'}, objectKeys[1]];
  assert.equal(interpolateObjectKeyframes(easedKeys, 6, {x:0,y:0,rotation:0,scaleX:1,scaleY:1,opacity:1}).x, 35);
  let history = createHistory(2);
  history = recordHistory(history, { value: 1 });
  history = recordHistory(history, { value: 2 });
  history = recordHistory(history, { value: 3 });
  assert.equal(history.past.length, 2);
  const undone = undoHistory(history, { value: 4 });
  assert.equal(undone?.value.value, 3);
  assert.equal(undone?.history.future[0].value, 4);
  const redone = redoHistory(undone.history, { value: 3 });
  assert.equal(redone?.value.value, 4);
  assert.equal(redone?.history.past.length, 2);
  const dna = {
    id: 'character-1',
    name: 'Кот',
    description: 'Зафиксированный паспорт',
    palette: ['#123456'],
    locked: true,
    referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: 'тёмные', eyes: 'карие', clothing: 'тёмная одежда', accessories: [] },
  };
  const projectWithDNA = { ...createProject('DNA lock test'), characters: [dna] };
  assert.equal(
    updateCharacterDNA(projectWithDNA, dna.id, { name: 'Подменённый персонаж' }),
    projectWithDNA,
    'locked Character DNA must reject name changes',
  );
  assert.equal(
    updateCharacterDNA(projectWithDNA, dna.id, { referenceAssetIds: ['unexpected-asset'] }),
    projectWithDNA,
    'locked Character DNA must reject asset-reference changes',
  );
  const unlockedDNA = updateCharacterDNA(projectWithDNA, dna.id, { locked: false });
  assert.equal(unlockedDNA.characters[0].locked, false);
  const editedDNA = updateCharacterDNA(unlockedDNA, dna.id, { name: 'Кот — обновлённый паспорт' });
  assert.equal(editedDNA.characters[0].name, 'Кот — обновлённый паспорт');
  const relockedDNA = updateCharacterDNA(editedDNA, dna.id, { locked: true });
  assert.equal(relockedDNA.characters[0].locked, true);
  assert.equal(
    updateCharacterDNA(relockedDNA, dna.id, { description: 'unauthorized' }),
    relockedDNA,
    'relocking must restore the domain-level write guard',
  );

  const mutationBase = createProject('Mutation test');
  const mutationScene = mutationBase.scenes[0];
  const mutationLayer = mutationScene.layers[1];
  const drawing = { id: 'object-1', kind: 'rect', x: 10, y: 20, width: 40, height: 30, stroke: '#000000', fill: 'transparent', strokeWidth: 2, opacity: 1 };
  const withObject = { ...mutationBase, scenes: mutationBase.scenes.map((scene) => scene.id === mutationScene.id ? { ...scene, layers: scene.layers.map((layer) => layer.id === mutationLayer.id ? { ...layer, objects: [drawing] } : layer) } : scene) };
  const moved = moveObjectAtFrame(withObject, mutationScene.id, mutationLayer.id, drawing.id, 1, 5, -3);
  const movedObject = moved.scenes[0].layers[1].objects[0];
  assert.equal(movedObject.x, 15); assert.equal(movedObject.y, 17);
  const lockedProject = { ...withObject, scenes: withObject.scenes.map((scene) => scene.id === mutationScene.id ? { ...scene, layers: scene.layers.map((layer) => layer.id === mutationLayer.id ? { ...layer, locked: true } : layer) } : scene) };
  assert.equal(moveObjectAtFrame(lockedProject, mutationScene.id, mutationLayer.id, drawing.id, 1, 5, 5), lockedProject);
  assert.equal(addObjectKeyframe(lockedProject, mutationScene.id, drawing.id, 4), lockedProject);
  assert.equal(moveObjectAtFrame(withObject, mutationScene.id, mutationLayer.id, drawing.id, 0, Number.NaN, 5), withObject);
  const keyed = addObjectKeyframe(moved, mutationScene.id, drawing.id, 12);
  assert.deepEqual(keyed.scenes[0].layers[1].objects[0].keyframes?.map((key) => key.frame), [1, 12]);
  const easedProject = setObjectKeyframeEasing(keyed, mutationScene.id, drawing.id, 12, 'ease-in-out');
  assert.equal(easedProject.scenes[0].layers[1].objects[0].keyframes?.find((key) => key.frame === 12)?.easing, 'ease-in-out');
  assert.equal(setObjectKeyframeEasing(lockedProject, mutationScene.id, drawing.id, 4, 'ease-in'), lockedProject);
  const editedProps = updateObjectPropertiesAtFrame(easedProject, mutationScene.id, mutationLayer.id, drawing.id, 12, { x: 88, opacity: 0.4, width: 72, stroke: '#123456', fill: '#abcdef', strokeWidth: 4 });
  const editedObject = editedProps.scenes[0].layers[1].objects[0];
  assert.equal(editedObject.width, 72); assert.equal(editedObject.stroke, '#123456'); assert.equal(editedObject.fill, '#abcdef'); assert.equal(editedObject.strokeWidth, 4);
  assert.equal(editedObject.keyframes.find((key) => key.frame === 12).x, 88);
  assert.equal(editedObject.keyframes.find((key) => key.frame === 12).opacity, 0.4);
  const rotated = updateObjectPropertiesAtFrame(editedProps, mutationScene.id, mutationLayer.id, drawing.id, 8, { rotation: 45, scaleX: 1.5, scaleY: 0.75 });
  const insertedTransformKey = rotated.scenes[0].layers[1].objects[0].keyframes.find((key) => key.frame === 8);
  assert.equal(insertedTransformKey.rotation, 45); assert.equal(insertedTransformKey.scaleX, 1.5); assert.equal(insertedTransformKey.scaleY, 0.75);
  const clampedScale = updateObjectPropertiesAtFrame(rotated, mutationScene.id, mutationLayer.id, drawing.id, 8, { scaleX: -5 });
  assert.equal(clampedScale.scenes[0].layers[1].objects[0].keyframes.find((key) => key.frame === 8).scaleX, 0.01);
  assert.equal(rotated.scenes[0].layers[1].objects[0].keyframes.length, 3);
  // Regression: rotation/scale edits on an object without existing keyframes
  // must create persisted transform data instead of being silently discarded.
  const firstFrameTransform = updateObjectPropertiesAtFrame(
    withObject, mutationScene.id, mutationLayer.id, drawing.id, 1,
    { rotation: 35, scaleX: 1.25, scaleY: 0.75 },
  );
  const firstFrameObject = firstFrameTransform.scenes[0].layers[1].objects[0];
  assert.equal(firstFrameObject.keyframes?.length, 1);
  assert.equal(firstFrameObject.keyframes?.[0].frame, 1);
  assert.equal(firstFrameObject.keyframes?.[0].rotation, 35);
  assert.equal(firstFrameObject.keyframes?.[0].scaleX, 1.25);
  assert.equal(firstFrameObject.keyframes?.[0].scaleY, 0.75);

  // Regression: editing a later frame on a static object seeds frame 1 and
  // changes only the requested frame, preserving the original pose.
  const laterFrameTransform = updateObjectPropertiesAtFrame(
    withObject, mutationScene.id, mutationLayer.id, drawing.id, 12,
    { x: 90, y: 44, rotation: 20, opacity: 0.6 },
  );
  const laterFrameObject = laterFrameTransform.scenes[0].layers[1].objects[0];
  assert.deepEqual(laterFrameObject.keyframes?.map((key) => key.frame), [1, 12]);
  assert.equal(laterFrameObject.keyframes?.[0].x, drawing.x);
  assert.equal(laterFrameObject.keyframes?.[0].y, drawing.y);
  assert.equal(laterFrameObject.keyframes?.[1].x, 90);
  assert.equal(laterFrameObject.keyframes?.[1].y, 44);
  assert.equal(laterFrameObject.keyframes?.[1].rotation, 20);
  assert.equal(laterFrameObject.keyframes?.[1].opacity, 0.6);
  assert.equal(laterFrameObject.x, drawing.x, 'base object geometry remains unchanged');

  assert.equal(updateObjectPropertiesAtFrame(lockedProject, mutationScene.id, mutationLayer.id, drawing.id, 1, { x: 99 }), lockedProject);
  const movedKey = moveObjectKeyframe(editedProps, mutationScene.id, mutationLayer.id, drawing.id, 12, 14);
  assert.deepEqual(movedKey.scenes[0].layers[1].objects[0].keyframes.map((key) => key.frame), [1, 14]);
  assert.equal(moveObjectKeyframe(movedKey, mutationScene.id, mutationLayer.id, drawing.id, 14, 1), movedKey);
  const deletedKey = deleteObjectKeyframe(movedKey, mutationScene.id, mutationLayer.id, drawing.id, 14);
  assert.deepEqual(deletedKey.scenes[0].layers[1].objects[0].keyframes.map((key) => key.frame), [1]);
  assert.equal(deleteObjectKeyframe(lockedProject, mutationScene.id, mutationLayer.id, drawing.id, 1), lockedProject);

  const pathObject = { id: 'path-1', kind: 'path', x: 0, y: 0, width: 1, height: 1, stroke: '#000000', fill: 'transparent', strokeWidth: 3, opacity: 1, points: [{x: 20, y: 30}, {x: 180, y: 45}, {x: 60, y: 140}] };
  assert.deepEqual(getDrawingBounds(pathObject), {x:20,y:30,width:160,height:110});
  assert.equal(hitTestDrawingObject(pathObject, 1, {x:100,y:80}, 0), true);
  assert.equal(hitTestDrawingObject(pathObject, 1, {x:5,y:5}, 0), false);
  const transformedRect = {...drawing, x:100, y:100, width:80, height:40, keyframes:[{id:'r1',frame:1,x:100,y:100,rotation:90,scaleX:2,scaleY:1,opacity:1}]};
  assert.equal(hitTestDrawingObject(transformedRect, 1, {x:140,y:100}, 0), true);
  assert.equal(hitTestDrawingObject(transformedRect, 1, {x:230,y:100}, 0), false);
  assert.equal(hitTestDrawingObject(transformedRect, 1, {x:Number.NaN,y:0}, 0), false);

  console.log('PASS: project factory, keyframe interpolation, bounded history, and project mutations');
} finally { rmSync(out, { recursive: true, force: true }); }

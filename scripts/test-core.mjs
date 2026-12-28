import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { renderSceneFramePng } from '../services/mcp-server/headlessRenderer.mjs';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(root, '.rim-animation-core-'));
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}');
try {
  const compile = spawnSync('tsc', [join(root, 'src/core/types.ts'), join(root, 'src/core/starterProjects.ts'), join(root, 'src/animation/interpolate.ts'), join(root, 'src/animation/onionSkin.ts'), join(root, 'src/animation/geometry.ts'), join(root, 'src/animation/pathSmoothing.ts'), join(root, 'src/animation/rigGeometry.ts'), join(root, 'src/animation/skeleton.ts'), join(root, 'src/animation/characterSkinning.ts'), join(root, 'src/animation/meshDeformation.ts'),
    join(root, 'src/animation/meshAuthoring.ts'), join(root, 'src/animation/timeline.ts'), join(root, 'src/animation/videoExport.ts'), join(root, 'src/animation/sceneEvaluator.ts'), join(root, 'src/animation/camera.ts'), join(root, 'src/core/history.ts'), join(root, 'src/core/projectMutations.ts'), '--target', 'ES2022', '--module', 'commonjs', '--outDir', out, '--strict', '--skipLibCheck'], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  copyFileSync(join(root, 'src/core/projectSchema.mjs'), join(out, 'core/projectSchema.mjs'));
  copyFileSync(join(root, 'src/animation/constraints.mjs'), join(out, 'animation/constraints.mjs'));
  copyFileSync(join(root, 'src/animation/rigReadback.mjs'), join(out, 'animation/rigReadback.mjs'));
  copyFileSync(join(root, 'src/animation/faceAnimation.mjs'), join(out, 'animation/faceAnimation.mjs'));
  const audioOut = join(out, 'audio');
  mkdirSync(audioOut, { recursive: true });
  for (const moduleName of ['audioAutomation.mjs', 'audioRouting.mjs', 'audioEffects.mjs']) {
    copyFileSync(join(root, 'src/audio', moduleName), join(audioOut, moduleName));
  }
  const { createProject } = await import(`file://${join(out, 'core/types.js')}`);
  const schemaModule = await import(`file://${join(out, 'core/projectSchema.mjs')}`);
  const { projectSchema } = schemaModule;
  const { createStarterCharacterProject } = await import(`file://${join(out, 'core/starterProjects.js')}`);
  const starter = createStarterCharacterProject();
  assert.equal(projectSchema.safeParse(starter).success, true, 'starter project must satisfy the production .rimanim schema');
  assert.equal(starter.characters.length, 1);
  assert.equal(starter.characters[0].skeleton.bones.length, 16);
  assert.equal(starter.scenes[0].characters[0].keyframes.length, 3);
  assert.equal(starter.scenes[0].characters[0].poseKeyframes.length, 3);
  const facialProject = structuredClone(starter);
  facialProject.scenes[0].characters[0].faceKeyframes = [
    { id:'face-a', frame:1, eyeOpenLeft:1, eyeOpenRight:1, gazeX:-0.5, gazeY:0, browLeft:0.2, browRight:0, jawOpen:0, smile:-0.2 },
    { id:'face-b', frame:48, eyeOpenLeft:0.2, eyeOpenRight:1, gazeX:0.5, gazeY:0.2, browLeft:-0.2, browRight:0.3, jawOpen:0.8, smile:0.8 },
  ];
  assert.equal(projectSchema.safeParse(facialProject).success, true, 'facial keyframes must satisfy the production .rimanim schema');
  const invalidFaceTrack = structuredClone(facialProject);
  invalidFaceTrack.scenes[0].characters[0].faceKeyframes[1].frame = 1;
  assert.equal(projectSchema.safeParse(invalidFaceTrack).success, false, 'duplicate facial keyframe frames must be rejected');
  const lateFaceTrack=structuredClone(facialProject);lateFaceTrack.scenes[0].characters[0].faceKeyframes[0].frame=lateFaceTrack.scenes[0].durationFrames+1;
  assert.equal(projectSchema.safeParse(lateFaceTrack).success,false,'facial keyframes beyond scene duration must be rejected');
  const lateVisemeTrack=structuredClone(starter);lateVisemeTrack.scenes[0].characters[0].mouthKeyframes=[{id:'late-viseme',frame:lateVisemeTrack.scenes[0].durationFrames+1,viseme:'open'}];
  assert.equal(projectSchema.safeParse(lateVisemeTrack).success,false,'viseme keyframes beyond scene duration must be rejected');
  const baseFaceRender = renderSceneFramePng(starter, starter.scenes[0], 24);
  const animatedFaceRender = renderSceneFramePng(facialProject, facialProject.scenes[0], 24);
  assert.ok(animatedFaceRender.objectCount > baseFaceRender.objectCount, 'offline renderer must draw facial controls for an authored face track');

  for (const frame of [1, 24, 48]) {
    const rendered = renderSceneFramePng(starter, starter.scenes[0], frame);
    assert.ok(rendered.objectCount > 0, 'starter character must render on frame ' + frame);
    assert.ok(rendered.png.length > 100, 'starter render must produce a PNG');
  }

  copyFileSync(join(root, 'src/animation/constraints.mjs'), join(out, 'animation/constraints.mjs'));
  copyFileSync(join(root, 'src/animation/rigReadback.mjs'), join(out, 'animation/rigReadback.mjs'));
  assert.ok(readFileSync(join(out, 'animation/constraints.mjs'), 'utf8').includes('evaluateRigConstraints'), 'compiled core harness must stage the rig constraint module beside sceneEvaluator.js');
  const { sortCompositorItems, evaluateSceneFrame, isDrawingObjectVisibleAtFrame } = await import(`file://${join(out, 'animation/sceneEvaluator.js')}`);
  const { defaultCamera, resolveCamera, screenToWorldPoint, evaluateCamera } = await import(`file://${join(out, 'animation/camera.js')}`);
  const cameraDefault = defaultCamera(1920, 1080);
  assert.deepEqual(cameraDefault, { x: 960, y: 540, zoom: 1, rotation: 0 });
  const cameraRoundTrip = screenToWorldPoint({ x: 1120, y: 620 }, { x: 900, y: 500, zoom: 1.75, rotation: 32 }, 1920, 1080);
  const cameraResolved = resolveCamera({ x: 900, y: 500, zoom: 1.75, rotation: 32 }, 1920, 1080);
  const cameraAngle = -cameraResolved.rotation * Math.PI / 180;
  const cameraDx = (cameraRoundTrip.x - cameraResolved.x) * cameraResolved.zoom;
  const cameraDy = (cameraRoundTrip.y - cameraResolved.y) * cameraResolved.zoom;
  assert.ok(Math.abs(960 + cameraDx * Math.cos(cameraAngle) - cameraDy * Math.sin(cameraAngle) - 1120) < 1e-8);
  assert.ok(Math.abs(540 + cameraDx * Math.sin(cameraAngle) + cameraDy * Math.cos(cameraAngle) - 620) < 1e-8);
  assert.equal(resolveCamera({ x: 0, y: 0, zoom: 99, rotation: 999 }, 1920, 1080).zoom, 8, 'camera zoom is clamped to the supported range');
  const animatedCamera = { x: 960, y: 540, zoom: 1, rotation: 0, keyframes: [
    { id: 'camera-a', frame: 1, x: 800, y: 500, zoom: 1, rotation: 350 },
    { id: 'camera-b', frame: 9, x: 960, y: 540, zoom: 2, rotation: 10 },
  ] };
  const evaluatedCamera = evaluateCamera(animatedCamera, 1920, 1080, 5);
  assert.equal(evaluatedCamera.x, 880);
  assert.equal(evaluatedCamera.zoom, 1.5);
  assert.equal(evaluatedCamera.rotation, 360, 'camera rotation interpolates along the shortest angular path');
  const bezierCamera=evaluateCamera({...animatedCamera,keyframes:[{...animatedCamera.keyframes[0],easing:'cubic-bezier(0.25,0.1,0.25,1)'},animatedCamera.keyframes[1]]},1920,1080,5);
  assert.ok(bezierCamera.x>880&&bezierCamera.x<960,'camera evaluator supports cubic Bézier easing');

  for (const invalidEasing of ['cubic-bezier(1.01,0.1,0.25,1)', 'cubic-bezier(0.25,10.01,0.25,1)']) {
    assert.throws(() => evaluateCamera({
      ...animatedCamera,
      keyframes: [{ ...animatedCamera.keyframes[0], easing: invalidEasing }, animatedCamera.keyframes[1]],
    }, 1920, 1080, 5), /Unsupported camera keyframe easing/,
    'camera evaluator rejects invalid cubic Bézier controls before interpolation');
  }
  assert.equal(evaluateCamera(animatedCamera, 1920, 1080, 20).x, 960, 'camera holds its last keyframe after the track ends');
  const painterItems = sortCompositorItems([
    { id: 'front-character', zIndex: 30, sourceOrder: 4 },
    { id: 'middle-layer', zIndex: 20, sourceOrder: 1 },
    { id: 'back-layer', zIndex: 0, sourceOrder: 0 },
    { id: 'tie-later', zIndex: 20, sourceOrder: 3 },
    { id: 'tie-earlier', zIndex: 20, sourceOrder: 2 },
  ]);
  assert.deepEqual(painterItems.map(item => item.id), ['back-layer', 'middle-layer', 'tie-earlier', 'tie-later', 'front-character'],
    'shared compositor ordering respects z-index and stable source order for both painting and hit-testing');
  const celProject = createProject('Frame-by-frame exposure');
  const celScene = celProject.scenes[0];
  celScene.durationFrames = 6;
  const celLayer = celScene.layers[0];
  const celObject = { id: 'cel-2-4', kind: 'path', x: 0, y: 0, width: 10, height: 10,
    stroke: '#000000', fill: 'transparent', strokeWidth: 2, opacity: 1,
    points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], frameStart: 2, frameEnd: 4 };
  celLayer.objects.push(celObject);
  assert.equal(isDrawingObjectVisibleAtFrame(celObject, 1), false, 'cel is hidden before its exposure');
  assert.equal(isDrawingObjectVisibleAtFrame(celObject, 2), true, 'cel exposure includes its first frame');
  assert.equal(isDrawingObjectVisibleAtFrame(celObject, 4), true, 'cel exposure includes its final frame');
  assert.equal(isDrawingObjectVisibleAtFrame(celObject, 5), false, 'cel is hidden after its exposure');
  assert.equal(isDrawingObjectVisibleAtFrame(celObject, 0), false, 'invalid timeline positions never expose cels');
  assert.equal(evaluateSceneFrame(celScene, [], 1, 1920, 1080).items[0].objects.length, 0,
    'scene evaluator omits a cel before its exposure');
  assert.equal(evaluateSceneFrame(celScene, [], 3, 1920, 1080).items[0].objects.length, 1,
    'scene evaluator includes a cel during its exposure');
  assert.equal(evaluateSceneFrame(celScene, [], 5, 1920, 1080).items[0].objects.length, 0,
    'scene evaluator omits a cel after its exposure');
  assert.equal((await import(`file://${join(out, 'core/projectSchema.mjs')}`)).projectSchema.safeParse(celProject).success, true, 'bounded frame exposure passes the project schema');
  const reversedCel = { ...celProject, scenes: [{ ...celScene, layers: [{ ...celLayer, objects: [{ ...celObject, frameStart: 5, frameEnd: 4 }] }] }] };
  assert.equal(schemaModule.projectSchema.safeParse(reversedCel).success, false, 'reversed cel exposure ranges are rejected');
  const overflowCel = { ...celProject, scenes: [{ ...celScene, layers: [{ ...celLayer, objects: [{ ...celObject, frameEnd: 7 }] }] }] };
  assert.equal(schemaModule.projectSchema.safeParse(overflowCel).success, false, 'cel exposure beyond scene duration is rejected');
  const legacyCelProject = createProject('Legacy full-duration object');
  legacyCelProject.scenes[0].layers[0].objects.push({ ...celObject, id: 'legacy-cel', frameStart: undefined, frameEnd: undefined });
  assert.equal(schemaModule.projectSchema.safeParse(legacyCelProject).success, true, 'legacy drawing objects without exposure metadata remain valid');
  const { setSceneLayerZIndex, setSceneCharacterZIndex } = await import(`file://${join(out, 'core/projectMutations.js')}`);
  const firstCartoonFixture = JSON.parse(readFileSync(join(root, 'fixtures/first-test-cartoon.rimanim'), 'utf8'));
  assert.equal(projectSchema.safeParse(firstCartoonFixture).success, true, 'first test cartoon fixture passes the current schema-v1 project validator');
  const highResolutionFixture = JSON.parse(readFileSync(join(root, 'fixtures/pixel-diff-1920x1080.rimanim'), 'utf8'));
  assert.deepEqual(highResolutionFixture.settings, { width: 1920, height: 1080, fps: 24 }, 'high-resolution parity fixture retains native 1080p project settings');
  assert.equal(projectSchema.safeParse(highResolutionFixture).success, true, '1920×1080 parity fixture passes the shared schema-v1 project validator');
  assert.equal(highResolutionFixture.characters[0].mesh.vertices.length, 76, 'native 1080p fixture exercises 76 weighted mesh vertices');
  assert.equal(highResolutionFixture.characters[0].mesh.polygons.length, 16, 'native 1080p fixture exercises weighted mesh polygons');
  assert.equal(highResolutionFixture.scenes[0].camera.keyframes.length, 3, 'native 1080p fixture exercises animated camera tracks');

  const importedImageFixture = JSON.parse(readFileSync(join(root, 'fixtures/pixel-diff-image-import.rimanim'), 'utf8'));
  assert.equal(projectSchema.safeParse(importedImageFixture).success, true,
    'imported PNG fixture with a mirrored negative-scale image keyframe passes the shared project schema');
  assert.equal(importedImageFixture.assets[0].bytes, 991, 'imported PNG fixture declares the exact source byte length');
  assert.equal(importedImageFixture.scenes.length, 1, 'imported PNG parity fixture contains one explicitly sampled scene');
  assert.equal(importedImageFixture.scenes[0].layers.length, 1, 'imported PNG parity fixture isolates one image layer');
  assert.equal(importedImageFixture.scenes[0].layers[0].objects.length, 1, 'imported PNG parity fixture contains no unrelated vector primitives');
  assert.ok(importedImageFixture.scenes[0].layers.some(layer => layer.objects.some(object =>
    object.kind === 'image' && object.assetId === importedImageFixture.assets[0].id)),
  'imported PNG fixture references its embedded image asset from a drawing object');
  const importedImageRender = renderSceneFramePng(importedImageFixture, importedImageFixture.scenes[0], 1);
  assert.ok(importedImageRender.png.length > 100, 'Node renderer produces a PNG for the imported and mirrored image fixture');
  const zProject = createProject('Z-order');
  const zScene = zProject.scenes[0];
  const zCharacter = { id: 'z-instance', characterId: 'not-resolved-here', name: 'Z', keyframes: [] };
  zScene.characters.push(zCharacter);
  const changedLayerZ = setSceneLayerZIndex(zProject, zScene.id, zScene.layers[0].id, -20);
  assert.equal(changedLayerZ.scenes[0].layers[0].zIndex, -20);
  assert.equal(zProject.scenes[0].layers[0].zIndex, undefined, 'z-index mutations are immutable');
  assert.equal(setSceneLayerZIndex(zProject, zScene.id, zScene.layers[0].id, 100_001), zProject, 'out-of-range z-index is rejected');
  const changedCharacterZ = setSceneCharacterZIndex(zProject, zScene.id, zCharacter.id, 25);
  assert.equal(changedCharacterZ.scenes[0].characters[0].zIndex, 25);
  assert.equal(changedCharacterZ.scenes[0].characters[0].keyframes, zCharacter.keyframes, 'changing compositor depth preserves animation keys');
  assert.equal(setSceneCharacterZIndex(zProject, zScene.id, zCharacter.id, Number.NaN), zProject);
  const schemaZProject = createProject('Schema z-index');
  const schemaZScene = schemaZProject.scenes[0];
  const schemaWithZ = setSceneLayerZIndex(schemaZProject, schemaZScene.id, schemaZScene.layers[0].id, -20);
  assert.equal(projectSchema.safeParse(schemaWithZ).success, true, 'optional compositor metadata remains valid in schema v1');
  assert.equal(projectSchema.safeParse({ ...schemaWithZ, scenes: [{ ...schemaWithZ.scenes[0], camera: { x: 960, y: 540, zoom: 2, rotation: 15 } }] }).success, true, 'camera metadata is valid and backwards-compatible in schema v1');
  assert.equal(projectSchema.safeParse({ ...schemaWithZ, scenes: [{ ...schemaWithZ.scenes[0], camera: { x: 960, y: 540, zoom: 0, rotation: 0 } }] }).success, false, 'camera zoom below the supported minimum is rejected');
  assert.equal(projectSchema.safeParse({ ...schemaWithZ, scenes: [{ ...schemaWithZ.scenes[0], camera: { x: 960, y: 540, zoom: 1, rotation: 0, keyframes: [{ id: 'cam-a', frame: 1, x: 960, y: 540, zoom: 1, rotation: 0 }, { id: 'cam-b', frame: 1, x: 900, y: 540, zoom: 2, rotation: 0 }] } }] }).success, false, 'duplicate camera keyframe frames are rejected');
  assert.equal(projectSchema.safeParse({ ...schemaWithZ, scenes: [{ ...schemaWithZ.scenes[0], durationFrames: 10, camera: { x: 960, y: 540, zoom: 1, rotation: 0, keyframes: [{ id: 'cam-late', frame: 11, x: 960, y: 540, zoom: 1, rotation: 0 }] } }] }).success, false, 'camera keyframes beyond scene duration are rejected');

  const invalidBezierCameraProject = structuredClone(starter);
  invalidBezierCameraProject.scenes[0].camera = {
    x: 320, y: 180, zoom: 1, rotation: 0,
    keyframes: [{ id: 'invalid-bezier-camera', frame: 1, x: 320, y: 180, zoom: 1, rotation: 0, easing: 'cubic-bezier(1.01,0.1,0.25,1)' }],
  };
  assert.equal(projectSchema.safeParse(invalidBezierCameraProject).success, false,
    'project schema rejects cubic Bézier x controls outside [0,1] before the editor or renderer receives the project');
  const invalidBezierCharacterProject = structuredClone(starter);
  invalidBezierCharacterProject.scenes[0].characters[0].keyframes[0].easing = 'cubic-bezier(0.25,10.01,0.25,1)';
  assert.equal(projectSchema.safeParse(invalidBezierCharacterProject).success, false,
    'project schema rejects cubic Bézier y controls outside [-10,10] on character tracks');
  const invalidBezierPoseProject = structuredClone(starter);
  invalidBezierPoseProject.scenes[0].characters[0].poseKeyframes[0].easing = 'cubic-bezier(0.25,0.1,0.25,-10.01)';
  assert.equal(projectSchema.safeParse(invalidBezierPoseProject).success, false,
    'project schema rejects out-of-range cubic Bézier y controls on pose tracks');

  const invalidBezierObjectProject = structuredClone(starter);
  invalidBezierObjectProject.scenes[0].layers[0].objects.push({
    id: 'invalid-bezier-object', kind: 'rect', x: 0, y: 0, width: 20, height: 20,
    stroke: '#000000', fill: '#ffffff', strokeWidth: 1, opacity: 1,
    keyframes: [{ id: 'invalid-bezier-object-key', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, easing: 'cubic-bezier(0.25,0.1,1.01,1)' }],
  });
  assert.equal(projectSchema.safeParse(invalidBezierObjectProject).success, false,
    'project schema rejects out-of-range cubic Bézier controls on drawing-object tracks');
  assert.equal(projectSchema.safeParse({ ...schemaWithZ, scenes: [{ ...schemaWithZ.scenes[0], layers: schemaWithZ.scenes[0].layers.map((layer, index) => index === 0 ? { ...layer, zIndex: 100_001 } : layer) }] }).success, false, 'compositor depth is bounded by the project schema');

  const { interpolateKeyframes, interpolateObjectKeyframes, parseCubicBezier } = await import(`file://${join(out, 'animation/interpolate.js')}`);

  assert.deepEqual(parseCubicBezier('cubic-bezier(0.25,0.1,0.25,1)'), [0.25, 0.1, 0.25, 1]);
  for (const invalidEasing of ['cubic-bezier(-0.01,0.1,0.25,1)', 'cubic-bezier(0.25,10.01,0.25,1)', 'cubic-bezier(0.25,0.1,1.01,1)', 'cubic-bezier(0.25,0.1,0.25,-10.01)']) {
    assert.equal(parseCubicBezier(invalidEasing), null, 'browser easing parser rejects out-of-range controls: ' + invalidEasing);
  }
  assert.throws(() => interpolateKeyframes([
    { id: 'invalid-bezier', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, easing: 'cubic-bezier(1.01,0.1,0.25,1)' },
  ], 1), /invalid or out-of-range transform values/,
  'character evaluator rejects malformed easing even when the requested frame is at the key');
  const { getOnionSkinFrames } = await import(`file://${join(out, 'animation/onionSkin.js')}`);
  const { frameFromTimelinePosition, stepTimelineFrame } = await import(`file://${join(out, 'animation/timeline.js')}`);
  assert.equal(frameFromTimelinePosition(0, 0, 100, 101), 1, 'timeline pointer maps left edge to first frame');
  assert.equal(frameFromTimelinePosition(100, 0, 100, 101), 101, 'timeline pointer maps right edge to last frame');
  assert.equal(frameFromTimelinePosition(50, 0, 100, 101), 51, 'timeline pointer maps midpoint to midpoint frame');
  assert.equal(frameFromTimelinePosition(-20, 0, 100, 101), 1, 'timeline pointer clamps before lane');
  assert.equal(frameFromTimelinePosition(120, 0, 100, 101), 101, 'timeline pointer clamps after lane');
  assert.equal(frameFromTimelinePosition(50, 0, 0, 101), 1, 'zero-width timeline lane is safe');
  assert.equal(frameFromTimelinePosition(50, 0, 100, 1), 1, 'single-frame scene stays at frame one');
  assert.equal(stepTimelineFrame(1, -1, 10), 1, 'keyboard navigation clamps at scene start');
  assert.equal(stepTimelineFrame(10, 1, 10), 10, 'keyboard navigation clamps at scene end');
  assert.equal(stepTimelineFrame(5, 2, 10), 7, 'keyboard navigation advances by requested delta');

  const { getDrawingBounds, hitTestDrawingObject } = await import(`file://${join(out, 'animation/geometry.js')}`);
  const { smoothFreehandPath } = await import(`file://${join(out, 'animation/pathSmoothing.js')}`);
  const { screenPointToRigLocal, rigLocalHitTolerance, worldVectorToRigLocal } = await import(`file://${join(out, 'animation/rigGeometry.js')}`);
  const rigOrigin = { x: 100, y: 80 };
  const rigLocalPoint = { x: 130, y: 110 };
  const rigRotation = 30, rigScaleX = -2, rigScaleY = 0.5;
  const rigAngle = rigRotation * Math.PI / 180;
  const rigDx = (rigLocalPoint.x - rigOrigin.x) * rigScaleX;
  const rigDy = (rigLocalPoint.y - rigOrigin.y) * rigScaleY;
  const rigWorldPoint = {
    x: rigOrigin.x + rigDx * Math.cos(rigAngle) - rigDy * Math.sin(rigAngle),
    y: rigOrigin.y + rigDx * Math.sin(rigAngle) + rigDy * Math.cos(rigAngle),
  };
  const recoveredRigPoint = screenPointToRigLocal(rigWorldPoint, rigOrigin, rigRotation, rigScaleX, rigScaleY);
  assert.ok(recoveredRigPoint && Math.abs(recoveredRigPoint.x - rigLocalPoint.x) < 1e-9, 'mirrored rig inverse transform recovers local X');
  assert.ok(recoveredRigPoint && Math.abs(recoveredRigPoint.y - rigLocalPoint.y) < 1e-9, 'mirrored rig inverse transform recovers local Y');
  assert.equal(screenPointToRigLocal(rigWorldPoint, rigOrigin, rigRotation, 0, 1), null, 'singular rig transforms fail closed');
  assert.equal(screenPointToRigLocal({ x: Number.NaN, y: 0 }, rigOrigin, 0, 1, 1), null, 'non-finite rig pointers fail closed');
  assert.equal(rigLocalHitTolerance(12, -2, 0.5, 2), 12, 'hit tolerance uses absolute scale magnitudes and camera zoom');
  assert.equal(rigLocalHitTolerance(12, 0, 1, 1), null, 'singular rig hit tolerance is rejected');
  const expectedLocalDelta = { x: 30, y: -20 };
  const signedScaleX = -2, signedScaleY = 0.5;
  const signedWorldX = expectedLocalDelta.x * signedScaleX;
  const signedWorldY = expectedLocalDelta.y * signedScaleY;
  const signedWorldDelta = {
    x: signedWorldX * Math.cos(rigAngle) - signedWorldY * Math.sin(rigAngle),
    y: signedWorldX * Math.sin(rigAngle) + signedWorldY * Math.cos(rigAngle),
  };
  const recoveredWorldDelta = worldVectorToRigLocal(signedWorldDelta, rigRotation, signedScaleX, signedScaleY);
  assert.ok(recoveredWorldDelta && Math.abs(recoveredWorldDelta.x - expectedLocalDelta.x) < 1e-9,
    'IK inverse transform preserves negative horizontal scale');
  assert.ok(recoveredWorldDelta && Math.abs(recoveredWorldDelta.y - expectedLocalDelta.y) < 1e-9,
    'IK inverse transform preserves non-uniform vertical scale');
  const localFootDirection = worldVectorToRigLocal({ x: 1, y: 0 }, rigRotation, signedScaleX, signedScaleY);
  assert.ok(localFootDirection, 'foot-plant world-horizontal direction has a valid local inverse');
  const reconstructedFootX = localFootDirection.x * signedScaleX * Math.cos(rigAngle) -
    localFootDirection.y * signedScaleY * Math.sin(rigAngle);
  const reconstructedFootY = localFootDirection.x * signedScaleX * Math.sin(rigAngle) +
    localFootDirection.y * signedScaleY * Math.cos(rigAngle);
  assert.ok(Math.abs(reconstructedFootX - 1) < 1e-9 && Math.abs(reconstructedFootY) < 1e-9,
    'foot planting preserves a world-horizontal foot under mirrored, rotated and non-uniform transforms');
  assert.equal(worldVectorToRigLocal({ x: 1, y: 0 }, 0, 0, 1), null,
    'IK rejects a singular mirrored transform instead of amplifying its target');
  assert.equal(worldVectorToRigLocal({ x: Number.NaN, y: 0 }, 0, 1, 1), null,
    'IK rejects non-finite world-space targets');
  assert.deepEqual(smoothFreehandPath([]), [], 'empty freehand input remains empty');
  assert.deepEqual(smoothFreehandPath([{ x: 3, y: 4 }]), [{ x: 3, y: 4 }], 'single-point input is preserved');
  assert.deepEqual(smoothFreehandPath([{ x: 0, y: 0 }, { x: 10, y: 0 }]), [{ x: 0, y: 0 }, { x: 10, y: 0 }], 'two-point strokes remain straight');
  const rawStroke = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
  const smoothStroke = smoothFreehandPath(rawStroke);
  assert.deepEqual(smoothStroke[0], rawStroke[0], 'smoothing preserves the gesture start exactly');
  assert.deepEqual(smoothStroke.at(-1), rawStroke.at(-1), 'smoothing preserves the gesture end exactly');
  assert.ok(smoothStroke.length > rawStroke.length, 'corners are converted into sampled quadratic curves');
  assert.ok(smoothStroke.every(point => Number.isFinite(point.x) && Number.isFinite(point.y)), 'smoothing emits only finite coordinates');
  assert.deepEqual(smoothFreehandPath(rawStroke), smoothStroke, 'smoothing is deterministic');
  assert.deepEqual(smoothFreehandPath([{ x: 0, y: 0 }, { x: 0.1, y: 0.1 }, { x: 5, y: 0 }]), [{ x: 0, y: 0 }, { x: 5, y: 0 }], 'sub-pixel pointer jitter is filtered');
  const shortTail = smoothFreehandPath([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10.1, y: 0 }]);
  assert.deepEqual(shortTail.at(-1), { x: 10.1, y: 0 }, 'jitter filtering never moves the final gesture endpoint');
  const noisyStroke = smoothFreehandPath([{ x: 0, y: 0 }, { x: Number.NaN, y: 1 }, { x: 10, y: 0 }], { minDistance: 0 });
  assert.deepEqual(noisyStroke, [{ x: 0, y: 0 }, { x: 10, y: 0 }], 'non-finite pointer samples are ignored');
  const oversizedStroke = smoothFreehandPath(Array.from({ length: 5000 }, (_, index) => ({ x: index, y: Math.sin(index / 10) })), { minDistance: 0 });
  assert.ok(oversizedStroke.length <= 16_379, 'smoothing bounds source samples before curve expansion');
  assert.deepEqual(oversizedStroke[0], { x: 0, y: 0 }, 'bounded sampling retains first endpoint');
  assert.deepEqual(oversizedStroke.at(-1), { x: 4999, y: Math.sin(4999 / 10) }, 'bounded sampling retains final endpoint');
  const hitBase = { id: 'hit', x: 10, y: 20, width: 100, height: 80, stroke: '#000000', fill: '#ffffff', strokeWidth: 4, opacity: 1 };
  const ellipseHit = { ...hitBase, kind: 'ellipse' };
  assert.equal(hitTestDrawingObject(ellipseHit, 1, { x: 60, y: 60 }), true, 'filled ellipse accepts points inside its contour');
  assert.equal(hitTestDrawingObject(ellipseHit, 1, { x: 11, y: 21 }), false, 'ellipse hit-testing rejects bounding-box corners outside the rendered ellipse');
  assert.equal(hitTestDrawingObject({ ...ellipseHit, fill: 'transparent' }, 1, { x: 60, y: 60 }), false, 'transparent ellipse interior is not selectable away from its stroke');
  assert.equal(hitTestDrawingObject({ ...ellipseHit, fill: 'transparent' }, 1, { x: 110, y: 60 }), true, 'transparent ellipse remains selectable on its visible outline');
  const rectHit = { ...hitBase, kind: 'rect', fill: 'transparent' };
  assert.equal(hitTestDrawingObject(rectHit, 1, { x: 60, y: 60 }), false, 'transparent rectangle interior is not a visible hit target');
  assert.equal(hitTestDrawingObject(rectHit, 1, { x: 10, y: 60 }), true, 'rectangle outline is selectable');
  assert.equal(hitTestDrawingObject({ ...rectHit, fill: '#ffffff' }, 1, { x: 60, y: 60 }), true, 'filled rectangle interior is selectable');
  const pathHit = { ...hitBase, kind: 'path', points: [{ x: 10, y: 20 }, { x: 110, y: 20 }, { x: 110, y: 100 }] };
  assert.equal(hitTestDrawingObject(pathHit, 1, { x: 60, y: 20 }), true, 'freehand segment is selectable');
  assert.equal(hitTestDrawingObject(pathHit, 1, { x: 60, y: 80 }), false, 'freehand bounding-box empty space is not selectable');
  assert.equal(hitTestDrawingObject(pathHit, 1, { x: 60, y: 21.5 }), true, 'stroke width contributes to the selectable path area');
  assert.equal(hitTestDrawingObject({ ...pathHit, stroke: 'transparent' }, 1, { x: 60, y: 20 }), false, 'invisible path strokes are not hit targets');
  const transformedPath = { ...pathHit, x: 0, y: 0, width: 100, height: 100, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }], keyframes: [
    { id: 'hit-a', frame: 1, x: 200, y: 300, rotation: 90, scaleX: 2, scaleY: 0.5, opacity: 1 },
  ] };
  assert.equal(hitTestDrawingObject(transformedPath, 1, { x: 275, y: 350 }), true, 'hit-testing inverses rotation and non-uniform scale in render order');
  assert.equal(hitTestDrawingObject(transformedPath, 1, { x: 250, y: 350 }), false, 'transformed path does not select empty local-space geometry');
  const mirroredPath = { ...transformedPath, keyframes: [{ id: 'hit-mirror', frame: 1, x: 200, y: 300, rotation: 0, scaleX: -1, scaleY: 1, opacity: 1 }] };
  assert.equal(hitTestDrawingObject(mirroredPath, 1, { x: 250, y: 300 }), true, 'negative object scale is inverted with its sign preserved');
  assert.equal(hitTestDrawingObject(pathHit, 1, { x: Number.NaN, y: 0 }), false, 'non-finite pointer coordinates are rejected');

  const { createHumanoidSkeleton, validateSkeleton, evaluateSkeleton, solveTwoBoneIK, solveFootPlant, evaluateSecondaryMotion, interpolateSkeletonPose, evaluatePoseKeyframes, SkeletonValidationError } = await import(`file://${join(out, 'animation/skeleton.js')}`);
  const { evaluateObjectTransform } = await import(`file://${join(root, 'services/mcp-server/headlessRenderer.mjs')}`);
  const { evaluateCharacterPose } = await import(`file://${join(root, 'services/mcp-server/headlessCharacterRenderer.mjs')}`);
  const rasterCelProject = createProject('Raster cel parity');
  rasterCelProject.settings = { width: 64, height: 64, fps: 24 };
  const rasterCelScene = rasterCelProject.scenes[0];
  rasterCelScene.durationFrames = 3;
  rasterCelScene.background = '#000000';
  rasterCelScene.camera = { x: 32, y: 32, zoom: 1, rotation: 0 };
  rasterCelScene.layers[0].objects.push({ id: 'single-exposure', kind: 'rect', x: 16, y: 16, width: 32, height: 32,
    stroke: '#ffffff', fill: '#ffffff', strokeWidth: 0, opacity: 1, frameStart: 2, frameEnd: 2 });
  const celBefore = renderSceneFramePng(rasterCelProject, rasterCelScene, 1);
  const celMiddle = renderSceneFramePng(rasterCelProject, rasterCelScene, 2);
  const celAfter = renderSceneFramePng(rasterCelProject, rasterCelScene, 3);
  assert.equal(celBefore.objectCount, 0, 'headless PNG renderer excludes a cel before its exposure');
  assert.equal(celMiddle.objectCount, 1, 'headless PNG renderer includes a cel on its exposure frame');
  assert.equal(celAfter.objectCount, 0, 'headless PNG renderer excludes a cel after its exposure');
  assert.deepEqual(celBefore.png, celAfter.png, 'headless output is identical outside the cel exposure');
  assert.notDeepEqual(celBefore.png, celMiddle.png, 'headless output changes only when the cel is exposed');

  const animationEasings = ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'cubic-bezier(0.25,0.1,0.25,1)', 'cubic-bezier(0.42,0,0.58,1)'];
  const anglePairs = [[350, 10], [10, 350], [170, -170], [-170, 170], [15, 275]];
  for (const easing of animationEasings) {
    for (const [from, to] of anglePairs) {
      const keys = [
        { id: 'parity-a', frame: 1, x: 12, y: 24, rotation: from, scaleX: 0.75, scaleY: 1.25, opacity: 0.9, easing },
        { id: 'parity-b', frame: 13, x: 84, y: 96, rotation: to, scaleX: 1.5, scaleY: 0.5, opacity: 0.3 },
      ];
      const object = { x: 12, y: 24, opacity: 0.9, keyframes: keys };
      for (const frame of [2, 4, 7, 10, 12]) {
        const browser = interpolateObjectKeyframes(keys, frame, { x: 12, y: 24, rotation: 0, scaleX: 1, scaleY: 1, opacity: 0.9 });
        const headless = evaluateObjectTransform(object, frame);
        for (const field of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity']) {
          assert.ok(Math.abs(browser[field] - headless[field]) < 1e-10,
            `object renderer parity failed for ${field}, ${from}°→${to}°, ${easing}, frame ${frame}`);
        }
      }
      const poseKeys = [
        { id: 'pose-a', frame: 1, pose: { arm: from, leg: -from }, easing },
        { id: 'pose-b', frame: 13, pose: { arm: to, leg: -to } },
      ];
      for (const frame of [2, 4, 7, 10, 12]) {
        assert.deepEqual(evaluateCharacterPose(poseKeys, frame), evaluatePoseKeyframes(poseKeys, frame),
          `character pose renderer parity failed for ${from}°→${to}°, ${easing}, frame ${frame}`);
      }
    }
  }

  const characterRotationKeys = (from, to) => [
    { id: 'rotation-a', frame: 1, x: 0, y: 0, rotation: from, scaleX: 1, scaleY: 1 },
    { id: 'rotation-b', frame: 11, x: 10, y: 20, rotation: to, scaleX: 2, scaleY: 3 },
  ];
  assert.equal(interpolateKeyframes(characterRotationKeys(350, 10), 6).rotation, 360,
    'browser character transforms use the same shortest angular path as headless rendering');
  assert.equal(interpolateKeyframes(characterRotationKeys(10, 350), 6).rotation, 0);
  assert.equal(interpolateKeyframes(characterRotationKeys(170, -170), 6).rotation, 180);

  const { renderSceneFrame, validateBrowserRenderSettings } = await import(`file://${join(out, 'animation/videoExport.js')}`);
  const { evaluateDrawingObject } = await import(`file://${join(out, 'animation/sceneEvaluator.js')}`);
  const { drawCharacter, evaluateCharacterSkeleton } = await import(`file://${join(out, 'animation/characterSkinning.js')}`);
  const { deformCharacterMesh, SkinningError } = await import(`file://${join(out, 'animation/meshDeformation.js')}`);
  const { createHumanoidMesh, addMeshVertex, moveMeshVertex, deleteMeshVertex, setMeshVertexWeight, addMeshPolygon, inspectCharacterMesh } = await import(`file://${join(out, 'animation/meshAuthoring.js')}`);
  const evaluatedObject = evaluateDrawingObject({
    id: 'animated-eval', kind: 'rect', x: 0, y: 0, width: 20, height: 10, stroke: '#000000', fill: '#ffffff', strokeWidth: 1, opacity: 1,
    keyframes: [
      { id: 'a', frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
      { id: 'b', frame: 11, x: 110, y: 220, rotation: 90, scaleX: 2, scaleY: 3, opacity: 0.5 },
    ],
  }, 6);
  assert.deepEqual(evaluatedObject.transform, { x: 60, y: 120, rotation: 45, scaleX: 1.5, scaleY: 2, opacity: 0.75 });

  const renderCalls = { clear: 0, fill: 0, stroke: 0, save: 0, restore: 0 };
  const mockContext = {
    globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1,
    clearRect() { renderCalls.clear += 1; }, fillRect() { renderCalls.fill += 1; },
    strokeRect() { renderCalls.stroke += 1; }, save() { renderCalls.save += 1; },
    restore() { renderCalls.restore += 1; }, translate() {}, rotate() {}, scale() {},
    beginPath() {}, ellipse() {}, arc() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {},
  };
  const renderScene = createProject('Render test').scenes[0];
  renderScene.layers[0].objects.push({ id:'render-rect', kind:'rect', x:20, y:30, width:80, height:50, stroke:'#111111', fill:'#ffffff', strokeWidth:2, opacity:1 });
  renderScene.layers.push({ id:'hidden', name:'Hidden', visible:false, locked:false, opacity:1, objects:[{ id:'hidden-rect', kind:'rect', x:0, y:0, width:10, height:10, stroke:'#000000', fill:'#000000', strokeWidth:1, opacity:1 }] });
  renderSceneFrame(mockContext, renderScene, 1920, 1080, 1);
  assert.equal(renderCalls.clear, 1);
  assert.equal(renderCalls.fill, 2, 'background and visible filled object render; hidden layer is skipped');
  assert.equal(renderCalls.stroke, 1);
  const renderRigDNA = {
    id: 'render-character',
    name: 'Render character',
    description: '',
    palette: [],
    locked: true,
    referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: createHumanoidSkeleton(),
  };
  const compositorScene = createProject('Compositor order').scenes[0];
  compositorScene.layers[0].zIndex = 0;
  compositorScene.layers[1].zIndex = 20;
  compositorScene.layers[2].zIndex = 40;
  const compositorCharacter = { ...renderRigDNA, id: 'compositor-character' };
  compositorScene.characters = [
    { id: 'behind', characterId: compositorCharacter.id, name: 'Behind', keyframes: [], zIndex: 10 },
    { id: 'front', characterId: compositorCharacter.id, name: 'Front', keyframes: [], zIndex: 30 },
  ];
  const evaluatedCompositor = evaluateSceneFrame(compositorScene, [compositorCharacter], 1, 1920, 1080);
  assert.deepEqual(evaluatedCompositor.items.map(item => item.id), [compositorScene.layers[0].id, 'behind', compositorScene.layers[1].id, 'front', compositorScene.layers[2].id],
    'characters can be composited between background, middle and foreground layers');
  compositorScene.layers[0].objects.push({ id: 'background-shape', kind: 'rect', x: 0, y: 0, width: 10, height: 10, stroke: 'transparent', fill: '#111111', strokeWidth: 0, opacity: 1 });
  compositorScene.layers[2].objects.push({ id: 'foreground-shape', kind: 'rect', x: 0, y: 0, width: 10, height: 10, stroke: 'transparent', fill: '#333333', strokeWidth: 0, opacity: 1 });
  compositorCharacter.mesh = {
    vertices: [
      { id: 'mesh-a', x: 0, y: 0, weights: { pelvis: 1 } },
      { id: 'mesh-b', x: 12, y: 0, weights: { pelvis: 1 } },
      { id: 'mesh-c', x: 0, y: 12, weights: { pelvis: 1 } },
    ],
    polygons: [{ id: 'mesh-poly', vertexIds: ['mesh-a', 'mesh-b', 'mesh-c'], fill: '#222222', stroke: 'transparent', strokeWidth: 0, layer: 0 }],
  };
  const compositePaintOrder = [];
  const compositeContext = {
    ...mockContext,
    fillRect() { compositePaintOrder.push(this.fillStyle); },
    fill() { compositePaintOrder.push(this.fillStyle); },
    stroke() {}, ellipse() {}, arc() {}, quadraticCurveTo() {}, closePath() {},
  };
  renderSceneFrame(compositeContext, { ...compositorScene, characters: [compositorScene.characters[1]] }, 1920, 1080, 1, [compositorCharacter]);
  assert.deepEqual(compositePaintOrder.filter(color => ['#111111', '#222222', '#333333'].includes(color)), ['#111111', '#222222', '#333333'],
    'the real frame renderer paints character artwork between the correct scene layers');
  assert.equal(evaluateSceneFrame(compositorScene, [compositorCharacter], 0, 1920, 1080).frame, 1);
  assert.equal(evaluateSceneFrame(compositorScene, [compositorCharacter], 999, 1920, 1080).frame, compositorScene.durationFrames);
  assert.throws(() => evaluateSceneFrame(compositorScene, [compositorCharacter], Number.NaN, 1920, 1080), /finite/);
  const renderRigScene = {
    ...renderScene,
    characters: [{ id: 'render-instance', characterId: renderRigDNA.id, name: renderRigDNA.name, keyframes: [{ id: 'instance-transform', frame: 1, x: 500, y: 400, rotation: 90, scaleX: 1.5, scaleY: 0.75 }] }],
  };
  const rigRenderCalls = { stroke: 0, arc: 0, fill: 0, ellipse: 0, quadratic: 0, rotations: [], scales: [] };
  const rigRenderContext = {
    ...mockContext,
    stroke() { rigRenderCalls.stroke += 1; },
    arc() { rigRenderCalls.arc += 1; },
    fill() { rigRenderCalls.fill += 1; },
    ellipse() { rigRenderCalls.ellipse += 1; },
    quadraticCurveTo() { rigRenderCalls.quadratic += 1; }, closePath() {},
    rotate(value) { rigRenderCalls.rotations.push(value); },
    scale(x, y) { rigRenderCalls.scales.push([x, y]); },
  };
  renderSceneFrame(rigRenderContext, renderRigScene, 1920, 1080, 1, [renderRigDNA]);
  assert.ok(rigRenderCalls.stroke >= 14, 'the export renderer draws connected vector body parts');
  assert.ok(rigRenderCalls.fill > 0, 'the export renderer fills skin, hair and footwear shapes');
  assert.ok(rigRenderCalls.ellipse >= 3, 'the export renderer draws head, hands and footwear');
  assert.ok(rigRenderCalls.rotations.some(value => Math.abs(value - Math.PI / 2) < 1e-10), 'character instance rotation is applied during export');
  assert.ok(rigRenderCalls.scales.some(([x, y]) => x === 1.5 && y === 0.75), 'character instance scale is applied during export');
  assert.doesNotThrow(() => drawCharacter(rigRenderContext, renderRigDNA, { x: 400, y: 300 }, { 'upper-arm-left': 35 }));
  const beforeRestBaseline = rigRenderCalls.ellipse;
  drawCharacter(rigRenderContext, renderRigDNA, { x: 400, y: 300 }, {}, 'rest');
  const restEllipseDelta = rigRenderCalls.ellipse - beforeRestBaseline;
  const beforeOpen = rigRenderCalls.ellipse;
  drawCharacter(rigRenderContext, renderRigDNA, { x: 400, y: 300 }, {}, 'open');
  assert.equal(rigRenderCalls.ellipse - beforeOpen, restEllipseDelta + 1, 'open viseme adds exactly one mouth ellipse beyond the normal character geometry');
  const beforeRestAgain = rigRenderCalls.ellipse;
  drawCharacter(rigRenderContext, renderRigDNA, { x: 400, y: 300 }, {}, 'rest');
  assert.equal(rigRenderCalls.ellipse - beforeRestAgain, restEllipseDelta, 'rest viseme adds no mouth ellipse beyond normal character geometry');
  drawCharacter(rigRenderContext, renderRigDNA, { x: 400, y: 300 }, {}, 'teeth');
  drawCharacter(rigRenderContext, renderRigDNA, { x: 400, y: 300 }, {}, 'tongue');
  const scaledCharacter = { ...renderRigDNA, proportions: { headScale: 1.5, torsoScale: 0.8, limbScale: 1.1 } };
  const baselineCharacterBones = evaluateCharacterSkeleton(renderRigDNA, { x: 0, y: 0 });
  const scaledCharacterBones = evaluateCharacterSkeleton(scaledCharacter, { x: 0, y: 0 });
  assert.equal(scaledCharacterBones.length, 16);
  const endpoint = (bones, id) => bones.find(bone => bone.boneId === id).end;
  assert.notDeepEqual(endpoint(scaledCharacterBones, 'head'), endpoint(baselineCharacterBones, 'head'), 'headScale changes the rendered head bone endpoint');
  assert.notDeepEqual(endpoint(scaledCharacterBones, 'torso'), endpoint(baselineCharacterBones, 'torso'), 'torsoScale changes the rendered torso bone endpoint');
  assert.notDeepEqual(endpoint(scaledCharacterBones, 'foot-left'), endpoint(baselineCharacterBones, 'foot-left'), 'limbScale changes the rendered limb chain endpoint');
  assert.doesNotThrow(() => drawCharacter(rigRenderContext, scaledCharacter, { x: 400, y: 300 }));

  assert.doesNotThrow(() => validateBrowserRenderSettings(1920, 1080, 24, 240));
  assert.throws(() => validateBrowserRenderSettings(7680, 1080, 24, 240), /3840/);
  assert.throws(() => validateBrowserRenderSettings(1920, 1080, 61, 240), /60 FPS/);
  assert.throws(() => validateBrowserRenderSettings(1920, 1080, 24, 10_801), /10 800/);
  assert.deepEqual(getOnionSkinFrames(5, 10), [{frame:4,opacity:0.2,tint:'#e07b65'},{frame:6,opacity:0.14,tint:'#69b9d0'}]);
  assert.deepEqual(getOnionSkinFrames(1, 10), [{frame:2,opacity:0.14,tint:'#69b9d0'}]);
  assert.deepEqual(getOnionSkinFrames(10, 10), [{frame:9,opacity:0.2,tint:'#e07b65'}]);
  assert.deepEqual(getOnionSkinFrames(0, 0), []);

  assert.deepEqual(getOnionSkinFrames(5, 10, { beforeFrames: 2, afterFrames: 2, opacity: 0.3 }), [
    { frame: 3, opacity: 0.165, tint: '#e07b65' },
    { frame: 4, opacity: 0.3, tint: '#e07b65' },
    { frame: 6, opacity: 0.21, tint: '#69b9d0' },
    { frame: 7, opacity: 0.1155, tint: '#69b9d0' },
  ], 'multi-frame onion skin fades older and future frames by distance');
  assert.deepEqual(getOnionSkinFrames(1, 10, { beforeFrames: 4, afterFrames: 3 }).map(item => item.frame), [2, 3, 4],
    'onion skin omits previous guides at the scene start');
  assert.deepEqual(getOnionSkinFrames(10, 10, { beforeFrames: 3, afterFrames: 4 }).map(item => item.frame), [7, 8, 9],
    'onion skin omits future guides at the scene end');
  assert.deepEqual(getOnionSkinFrames(5, 10, { beforeFrames: 0, afterFrames: 0 }), [],
    'zero onion skin range disables all ghost frames');
  assert.deepEqual(getOnionSkinFrames(5, 10, { beforeFrames: 99, afterFrames: 99 }).map(item => item.frame), [1, 2, 3, 4, 6, 7, 8, 9, 10],
    'onion skin range is capped to eight frames per direction');
  const { createHistory, recordHistory, undoHistory, redoHistory } = await import(`file://${join(out, 'core/history.js')}`);
  const { moveObjectAtFrame, addObjectKeyframe, setObjectKeyframeEasing, updateObjectPropertiesAtFrame, deleteObjectKeyframe, moveObjectKeyframe, updateCharacterDNA, setCharacterTransformAtFrame, deleteCharacterTransformKeyframe, moveCharacterTransformKeyframe, setCharacterPoseAtFrame, setCharacterPoseEasing, deleteCharacterPoseKeyframe, moveCharacterPoseKeyframe } = await import(`file://${join(out, 'core/projectMutations.js')}`);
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
  const schemaKey = { id: 'schema-key', frame: 2, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 };
  const duplicateObjectKeyProject = { ...withObject, scenes: withObject.scenes.map(scene => ({ ...scene, layers: scene.layers.map(layer => layer.id === mutationLayer.id ? { ...layer, objects: [{ ...drawing, keyframes: [schemaKey, { ...schemaKey, id: 'schema-key-2' }] }] } : layer) })) };
  assert.equal(projectSchema.safeParse(duplicateObjectKeyProject).success, false, 'project import rejects duplicate object keyframe frames');

  const duplicateSceneIdProject = { ...withObject, scenes: [...withObject.scenes, { ...withObject.scenes[0] }] };
  assert.equal(projectSchema.safeParse(duplicateSceneIdProject).success, false, 'project import rejects duplicate scene identifiers');
  const duplicateLayerIdProject = { ...withObject, scenes: withObject.scenes.map(scene => ({ ...scene, layers: [...scene.layers, { ...scene.layers[0] }] })) };
  assert.equal(projectSchema.safeParse(duplicateLayerIdProject).success, false, 'project import rejects duplicate layer identifiers within a scene');
  const duplicateObjectIdProject = { ...withObject, scenes: withObject.scenes.map(scene => ({ ...scene, layers: scene.layers.map(layer => layer.id === mutationLayer.id ? { ...layer, objects: [drawing, { ...drawing, id: drawing.id }] } : layer) })) };
  assert.equal(projectSchema.safeParse(duplicateObjectIdProject).success, false, 'project import rejects duplicate drawing object identifiers within a scene');
  const outOfRangeObjectKeyProject = { ...withObject, scenes: withObject.scenes.map(scene => ({ ...scene, layers: scene.layers.map(layer => layer.id === mutationLayer.id ? { ...layer, objects: [{ ...drawing, keyframes: [{ ...schemaKey, frame: scene.durationFrames + 1 }] }] } : layer) })) };
  assert.equal(projectSchema.safeParse(outOfRangeObjectKeyProject).success, false, 'project import rejects object keys beyond scene duration');
  const invalidObjectScaleProject = { ...withObject, scenes: withObject.scenes.map(scene => ({
    ...scene, layers: scene.layers.map(layer => layer.id === mutationLayer.id ? { ...layer,
      objects: [{ ...drawing, keyframes: [{ ...schemaKey, scaleX: 0 }] }],
    } : layer),
  })) };
  assert.equal(projectSchema.safeParse(invalidObjectScaleProject).success, false,
    'project import rejects zero object keyframe scale');
  const oversizedObjectTrackProject = { ...withObject, scenes: withObject.scenes.map(scene => ({
    ...scene, durationFrames: 2000,
    layers: scene.layers.map(layer => layer.id === mutationLayer.id ? { ...layer, objects: [{
      ...drawing, keyframes: Array.from({ length: 1001 }, (_, index) => ({ ...schemaKey, id: 'object-key-' + index, frame: index + 1 })),
    }] } : layer),
  })) };
  assert.equal(projectSchema.safeParse(oversizedObjectTrackProject).success, false,
    'project import rejects object tracks exceeding 1,000 keyframes');
  assert.equal(projectSchema.safeParse({ ...mutationBase, scenes: [{ ...mutationScene, durationFrames: 10_801 }] }).success, false,
    'project import rejects scene durations beyond the renderer limit');
  assert.equal(addObjectKeyframe(withObject, mutationScene.id, drawing.id, mutationScene.durationFrames + 1), withObject, 'object key creation is bounded by scene duration');
  assert.equal(updateObjectPropertiesAtFrame(withObject, mutationScene.id, mutationLayer.id, drawing.id, mutationScene.durationFrames + 1, { x: 99 }), withObject, 'object edits cannot create out-of-range keys');
  assert.equal(moveObjectAtFrame(withObject, mutationScene.id, mutationLayer.id, drawing.id, mutationScene.durationFrames + 1, 1, 1), withObject, 'object movement cannot create out-of-range keys');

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

  const transformSceneCharacter = {
    id: 'scene-character-1', characterId: dna.id, name: dna.name,
    keyframes: [
      { id: 'character-key-1', frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: 'character-key-2', frame: 10, x: 90, y: 40, rotation: 30, scaleX: 1.5, scaleY: 0.75 },
    ],
  };
  const characterTransformProject = {
    ...mutationBase,
    characters: [dna],
    scenes: mutationBase.scenes.map(scene => scene.id === mutationScene.id
      ? { ...scene, characters: [transformSceneCharacter] }
      : scene),
  };
  const movedCharacterTransform = moveCharacterTransformKeyframe(
    characterTransformProject, mutationScene.id, transformSceneCharacter.id, 10, 18,
  );
  assert.deepEqual(movedCharacterTransform.scenes[0].characters[0].keyframes.map(key => key.frame), [1, 18]);
  assert.equal(movedCharacterTransform.scenes[0].characters[0].keyframes[1].x, 90,
    'moving a character transform key preserves its animated values');
  assert.equal(moveCharacterTransformKeyframe(characterTransformProject, mutationScene.id, transformSceneCharacter.id, 10, 1), characterTransformProject,
    'character transform keys cannot overwrite occupied frames');
  assert.equal(moveCharacterTransformKeyframe(characterTransformProject, mutationScene.id, transformSceneCharacter.id, 10, mutationScene.durationFrames + 1), characterTransformProject,
    'character transform keys cannot move beyond the scene duration');
  assert.equal(moveCharacterTransformKeyframe(characterTransformProject, mutationScene.id, transformSceneCharacter.id, 10, 10), characterTransformProject,
    'moving a character transform key to its current frame is a no-op');
  assert.equal(projectSchema.safeParse(movedCharacterTransform).success, true,
    'moving a character transform key keeps the project schema-valid');


  const pathObject = { id: 'path-1', kind: 'path', x: 0, y: 0, width: 1, height: 1, stroke: '#000000', fill: 'transparent', strokeWidth: 3, opacity: 1, points: [{x: 20, y: 30}, {x: 180, y: 45}, {x: 60, y: 140}] };
  assert.deepEqual(getDrawingBounds(pathObject), {x:20,y:30,width:160,height:110});
  assert.equal(hitTestDrawingObject(pathObject, 1, {x:100,y:37.5}, 0), true, 'path hit-testing requires proximity to a real segment');
  assert.equal(hitTestDrawingObject(pathObject, 1, {x:5,y:5}, 0), false);
  const transformedRect = {...drawing, x:100, y:100, width:80, height:40, keyframes:[{id:'r1',frame:1,x:100,y:100,rotation:90,scaleX:2,scaleY:1,opacity:1}]};
  assert.equal(hitTestDrawingObject(transformedRect, 1, {x:140,y:100}, 0), false, 'transparent transformed rectangle does not select its empty interior');
  assert.equal(hitTestDrawingObject(transformedRect, 1, {x:140,y:40}, 0), true, 'rotated and non-uniformly scaled rectangle outline remains selectable');
  assert.equal(hitTestDrawingObject(transformedRect, 1, {x:230,y:100}, 0), false);
  assert.equal(hitTestDrawingObject(transformedRect, 1, {x:Number.NaN,y:0}, 0), false);

  // Skeleton Engine: topology validation, parent-first FK, pose interpolation and two-bone IK.
  const humanoid = createHumanoidSkeleton();
  assert.equal(humanoid.bones.length, 16);
  assert.deepEqual(validateSkeleton(humanoid), []);
  assert.ok(validateSkeleton({ rootBoneId: 'pelvis', bones: [null] }).some(issue => issue.includes('object')),
    'malformed imported bone records are reported instead of throwing');
  assert.ok(validateSkeleton({ rootBoneId: 'pelvis', bones: Array(257).fill(humanoid.bones[0]) }).some(issue => issue.includes('256')),
    'rig validation enforces a bounded bone count before recursive traversal');
  assert.ok(validateSkeleton({ rootBoneId: 'pelvis', bones: [{ ...humanoid.bones[0], id: 'b'.repeat(129) }] }).length > 0,
    'rig validation rejects oversized bone identifiers');
  assert.throws(() => evaluateSkeleton(humanoid, null), /rootPosition/,
    'invalid root positions produce a domain error instead of a property-access exception');
  assert.throws(() => evaluateSkeleton(humanoid, { x: 0, y: 0 },
    Object.fromEntries(Array.from({ length: 257 }, (_, index) => [`bone-${index}`, 0]))), /pose must not exceed/,
    'pose evaluation enforces a bounded number of bone rotations');
  const humanoidWorld = evaluateSkeleton(humanoid, { x: 500, y: 300 });
  assert.equal(humanoidWorld.length, 16);
  const deepRigBones = Array.from({ length: 256 }, (_, index) => ({
    id: 'deep-' + index, name: 'Deep ' + index, parentId: index === 0 ? null : 'deep-' + (index - 1),
    length: 1, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180,
  })).reverse();
  const deepRig = { rootBoneId: 'deep-0', bones: deepRigBones };
  const deepWorld = evaluateSkeleton(deepRig, { x: 0, y: 0 });
  assert.equal(deepWorld.length, 256, 'maximum-size reversed hierarchies evaluate without quadratic parent searches');
  assert.deepEqual(deepWorld.find((bone) => bone.boneId === 'deep-255').end, { x: 256, y: 0 },
    'deep parent-first evaluation remains geometrically deterministic regardless of source array order');
  assert.deepEqual(deepRig.bones.map((bone) => bone.id), deepRigBones.map((bone) => bone.id),
    'evaluation never mutates imported bone ordering');
  const pelvisWorld = humanoidWorld.find((bone) => bone.boneId === 'pelvis');
  const torsoWorld = humanoidWorld.find((bone) => bone.boneId === 'torso');
  assert.deepEqual(pelvisWorld.start, { x: 500, y: 300 });
  assert.equal(torsoWorld.start.x, 523, 'torso attachment is evaluated at 50% of the pelvis segment');
  assert.equal(torsoWorld.start.y, 300);
  assert.ok(torsoWorld.end.y < torsoWorld.start.y, 'negative rest angle points upward in canvas coordinates');
  const raisedArm = evaluateSkeleton(humanoid, { x: 500, y: 300 }, { 'upper-arm-right': 45 });
  assert.notDeepEqual(
    raisedArm.find((bone) => bone.boneId === 'forearm-right').end,
    humanoidWorld.find((bone) => bone.boneId === 'forearm-right').end,
  );
  const clampedPose = evaluateSkeleton(humanoid, { x: 0, y: 0 }, { pelvis: 999 });
  assert.equal(clampedPose.find((bone) => bone.boneId === 'pelvis').localRotation, -20, 'wrapped 999-degree input normalizes to -81 and clamps at the negative joint limit');
  assert.throws(() => evaluateSkeleton(humanoid, { x: 0, y: 0 }, { unknown: 10 }), /unknown bone/);

  const twoBoneRig = {
    rootBoneId: 'upper',
    // Deliberately reverse the array to verify parent-first evaluation is topology-based.
    bones: [
      { id: 'lower', name: 'Lower', parentId: 'upper', length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
      { id: 'upper', name: 'Upper', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
    ],
  };
  assert.deepEqual(validateSkeleton(twoBoneRig), []);
  const wrappedRotation = evaluateSkeleton(twoBoneRig, { x: 0, y: 0 }, { upper: 360 });
  assert.equal(wrappedRotation.find((bone) => bone.boneId === 'upper').localRotation, 0, '360 degrees is equivalent to zero before joint clamping');
  const wrappedNegative = evaluateSkeleton(twoBoneRig, { x: 0, y: 0 }, { upper: 350 });
  assert.equal(wrappedNegative.find((bone) => bone.boneId === 'upper').localRotation, -10);
  const fk = evaluateSkeleton(twoBoneRig, { x: 0, y: 0 }, { upper: 90 });
  assert.ok(Math.abs(fk.find((bone) => bone.boneId === 'upper').end.x) < 1e-8);
  assert.ok(Math.abs(fk.find((bone) => bone.boneId === 'lower').end.y - 20) < 1e-8);
  const ik = solveTwoBoneIK(twoBoneRig, 'upper', 'lower', { x: 0, y: 0 }, { x: 10, y: 10 });
  assert.equal(ik.reachable, true);
  assert.ok(ik.error < 0.01, `reachable IK target error: ${ik.error}`);
  assert.ok(Math.abs(ik.actualEnd.x - 10) < 0.01);
  assert.ok(Math.abs(ik.actualEnd.y - 10) < 0.01);
  const footRig={...twoBoneRig,bones:[...twoBoneRig.bones,{id:'foot',name:'Foot',parentId:'lower',length:5,restAngle:0,rotation:0,minRotation:-180,maxRotation:180}]};
  const planted=solveFootPlant(footRig,'upper','lower','foot',{x:0,y:0},{x:10,y:10});
  assert.equal(planted.reachable,true,'foot plant keeps a reachable endpoint on the requested ground target');
  assert.ok(planted.error<.01,'foot plant reports sub-pixel endpoint error');

  const unreachableIK = solveTwoBoneIK(twoBoneRig, 'upper', 'lower', { x: 0, y: 0 }, { x: 50, y: 0 });
  assert.equal(unreachableIK.reachable, false);
  assert.ok(unreachableIK.error > 20);
  const alternateIK = solveTwoBoneIK(twoBoneRig, 'upper', 'lower', { x: 0, y: 0 }, { x: 10, y: 10 }, {}, -1);
  assert.equal(alternateIK.reachable, true);
  assert.notEqual(alternateIK.pose.upper, ik.pose.upper, 'bend direction selects the alternate elbow solution');
  const limitedRig = {
    ...twoBoneRig,
    bones: twoBoneRig.bones.map((bone) => bone.id === 'upper' ? { ...bone, maxRotation: 10 } : bone),
  };
  const limitedIK = solveTwoBoneIK(limitedRig, 'upper', 'lower', { x: 0, y: 0 }, { x: 0, y: 20 });
  assert.ok(limitedIK.pose.upper <= 10);

  const rigDNA = { ...dna, id: 'rig-character', locked: true, skeleton: humanoid };
  const layeredInstance={id:'layered-instance',characterId:'rig-character',name:'Layered',keyframes:[{id:'base-a',frame:1,x:10,y:20,rotation:0,scaleX:1,scaleY:1}],poseKeyframes:[{id:'base-p',frame:1,pose:{torso:0}}],animationLayers:[{id:'layer-add',name:'Additive',mode:'additive',weight:.5,enabled:true,transformKeyframes:[{id:'layer-a',frame:1,x:20,y:0,rotation:0,scaleX:1,scaleY:1}],poseKeyframes:[{id:'layer-p',frame:1,pose:{torso:10}}]}],secondaryMotion:[{type:'breathing',amplitude:2,frequency:.25,boneIds:['torso']}]};
  const layeredFrame=evaluateSceneFrame({id:'layer-scene',name:'Layer scene',durationFrames:12,background:'#000',layers:[],characters:[layeredInstance]},[rigDNA],1,100,100);
  assert.equal(layeredFrame.items[0].transform.x,20,'additive layer adds weighted transform offsets');
  const poseOnlyInstance={...layeredInstance,animationLayers:[{id:'pose-only',name:'Pose only',mode:'override',weight:.5,enabled:true,transformKeyframes:[],poseKeyframes:[{id:'pose-only-key',frame:1,pose:{torso:10}}]}]};
  const poseOnlyFrame=evaluateSceneFrame({id:'pose-only-scene',name:'Pose only',durationFrames:1,background:'#000',layers:[],characters:[poseOnlyInstance]},[rigDNA],1,100,100).items[0];
  assert.equal(poseOnlyFrame.transform.x,10,'pose-only layer does not alter the character transform');

  assert.equal(layeredFrame.items[0].pose.torso,5,'additive layer adds weighted pose offsets before secondary motion');
  const angleDNA={...rigDNA,id:'angle-rig',skeleton:{rootBoneId:'root',bones:[{id:'root',name:'Root',parentId:null,length:10,restAngle:0,rotation:0,minRotation:-180,maxRotation:180}]}};
  const angleInstance={id:'angle-instance',characterId:'angle-rig',name:'Angle',keyframes:[],poseKeyframes:[{id:'angle-base',frame:1,pose:{root:179}}],animationLayers:[{id:'angle-override',name:'Angle override',mode:'override',weight:.5,enabled:true,transformKeyframes:[],poseKeyframes:[{id:'angle-layer',frame:1,pose:{root:-179}}]}]};
  const angleFrame=evaluateSceneFrame({id:'angle-scene',name:'Angle scene',durationFrames:1,background:'#000',layers:[],characters:[angleInstance]},[angleDNA],1,100,100).items[0];
  assert.ok(Math.abs(Math.abs(angleFrame.pose.root)-180)<1e-6,'override pose layers interpolate over the shortest angular path');

  assert.throws(()=>evaluateSecondaryMotion(humanoid,{},1,24,[{type:'idle',amplitude:99,frequency:1}]),/amplitude/);
  const layeredProject=createProject('Animation layer schema and diff');layeredProject.characters=[rigDNA];layeredProject.scenes[0].durationFrames=12;layeredProject.scenes[0].characters=[layeredInstance];
  assert.equal(projectSchema.safeParse(layeredProject).success,true,'animation layers and secondary motion validate in a complete project');
  const lateLayerProject=structuredClone(layeredProject);lateLayerProject.scenes[0].characters[0].animationLayers[0].transformKeyframes[0].frame=13;
  assert.equal(projectSchema.safeParse(lateLayerProject).success,false,'animation-layer keyframes beyond scene duration are rejected');
  const badLayerBoneProject=structuredClone(layeredProject);badLayerBoneProject.scenes[0].characters[0].animationLayers[0].poseKeyframes[0].pose={ghost:10};
  assert.equal(projectSchema.safeParse(badLayerBoneProject).success,false,'unknown bones in animation-layer poses are rejected');
  const badSecondaryBoneProject=structuredClone(layeredProject);badSecondaryBoneProject.scenes[0].characters[0].secondaryMotion[0].boneIds=['ghost'];
  assert.equal(projectSchema.safeParse(badSecondaryBoneProject).success,false,'unknown bones in secondary motion are rejected');
  const duplicateSecondaryBones=structuredClone(layeredProject);duplicateSecondaryBones.scenes[0].characters[0].secondaryMotion[0].boneIds=['torso','torso'];
  assert.equal(projectSchema.safeParse(duplicateSecondaryBones).success,false,'duplicate secondary-motion bone IDs are rejected');
  const nonFiniteSecondaryPhase=structuredClone(layeredProject);nonFiniteSecondaryPhase.scenes[0].characters[0].secondaryMotion[0].phase=Number.NaN;
  assert.equal(projectSchema.safeParse(nonFiniteSecondaryPhase).success,false,'non-finite secondary-motion phase is rejected');


  const {diffSceneFrames}=await import(`file://${join(root,'src/animation/sceneDiff.mjs')}`);
  const layerDiff=diffSceneFrames(layeredProject,layeredProject.scenes[0],1,2);
  assert.ok(layerDiff.summary.characters>0,'scene diff reports effective secondary motion across frames');


  const layeredInstanceSecondary={id:'layered-instance',characterId:'rig-character',name:'Layered',keyframes:[{id:'base-a',frame:1,x:10,y:20,rotation:0,scaleX:1,scaleY:1}],poseKeyframes:[{id:'base-p',frame:1,pose:{torso:0}}],animationLayers:[{id:'layer-add',name:'Additive',mode:'additive',weight:.5,enabled:true,transformKeyframes:[{id:'layer-a',frame:1,x:20,y:0,rotation:0,scaleX:1.21,scaleY:1}],poseKeyframes:[{id:'layer-p',frame:1,pose:{torso:10}}]}],secondaryMotion:[{type:'breathing',amplitude:2,frequency:.25,boneIds:['torso']}]};
  const layeredFrameSecondary=evaluateSceneFrame({id:'layer-scene',name:'Layer scene',durationFrames:12,background:'#000',layers:[],characters:[layeredInstanceSecondary]},[rigDNA],1,100,100);
  assert.equal(layeredFrame.items[0].transform.x,20,'additive layer adds weighted transform offsets');
  assert.equal(layeredFrameSecondary.items[0].pose.torso,5,'additive layer adds weighted pose offsets before deterministic secondary motion');
  assert.equal(evaluateSecondaryMotion(humanoid,{},7,24,[{type:'breathing',amplitude:4,frequency:.25}]).torso,
    evaluateSecondaryMotion(humanoid,{},7,24,[{type:'breathing',amplitude:4,frequency:.25}]).torso,'secondary motion is deterministic for an absolute frame');
  assert.throws(()=>evaluateSecondaryMotion(humanoid,{},1,24,[{type:'idle',amplitude:99,frequency:1}]),/amplitude/,'secondary motion rejects out-of-range amplitude');

  const meshCharacter = {
    ...rigDNA,
    mesh: {
      vertices: [
        { id: 'v0', x: 0, y: 0, weights: { pelvis: 0.5 } },
        { id: 'v1', x: 20, y: 0, weights: { pelvis: 1 } },
        { id: 'v2', x: 0, y: 20, weights: { pelvis: 1 } },
      ],
      polygons: [{ id: 'body', vertexIds: ['v0', 'v1', 'v2'], fill: '#35594e', stroke: '#202020', strokeWidth: 2, layer: 0 }],
    },
  };
  const emptyMeshProject = createProject('Empty mesh roundtrip');
  emptyMeshProject.characters.push({ ...meshCharacter, mesh: { vertices: [], polygons: [] } });
  assert.equal(projectSchema.safeParse(emptyMeshProject).success, true, 'an intentionally cleared mesh remains saveable and reloadable');
  assert.equal(projectSchema.safeParse({ ...emptyMeshProject, characters: [{ ...meshCharacter, mesh: { vertices: [], polygons: [{ id: 'bad', vertexIds: ['missing', 'missing-2', 'missing-3'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] } }] }).success, false, 'polygons still cannot reference absent vertices');
  const baseHead = evaluateSkeleton(meshCharacter.skeleton, { x: 0, y: 0 }).find(bone => bone.boneId === 'head');
  const headMesh = {
    ...meshCharacter,
    mesh: {
      vertices: [
        { id: 'head-tip', x: baseHead.end.x, y: baseHead.end.y, weights: { head: 1 } },
        { id: 'head-side-a', x: baseHead.end.x + 4, y: baseHead.end.y, weights: { head: 1 } },
        { id: 'head-side-b', x: baseHead.end.x, y: baseHead.end.y + 4, weights: { head: 1 } },
      ],
      polygons: [{ id: 'head-triangle', vertexIds: ['head-tip', 'head-side-a', 'head-side-b'], fill: '#ffffff', stroke: '#000000', strokeWidth: 1, layer: 0 }],
    },
  };
  const enlargedHead = { ...headMesh, proportions: { ...headMesh.proportions, headScale: 1.5 } };
  const enlargedHeadMesh = deformCharacterMesh(enlargedHead, { x: 0, y: 0 });
  const expectedHeadTip = evaluateCharacterSkeleton(enlargedHead, { x: 0, y: 0 }).find(bone => bone.boneId === 'head').end;
  assert.ok(Math.abs(enlargedHeadMesh.vertices[0].x - expectedHeadTip.x) < 1e-8, 'mesh head tip follows headScale along the head bone');
  assert.ok(Math.abs(enlargedHeadMesh.vertices[0].y - expectedHeadTip.y) < 1e-8, 'mesh head tip follows headScale along the head bone');
  const assertMeshBoneEndFollowsProportion = (boneId, proportionKey) => {
    const bindBone = evaluateSkeleton(meshCharacter.skeleton, { x: 0, y: 0 }).find(bone => bone.boneId === boneId);
    const fixture = {
      ...meshCharacter,
      mesh: {
        vertices: [
          { id: `${boneId}-tip`, x: bindBone.end.x, y: bindBone.end.y, weights: { [boneId]: 1 } },
          { id: `${boneId}-side-a`, x: bindBone.end.x + 4, y: bindBone.end.y, weights: { [boneId]: 1 } },
          { id: `${boneId}-side-b`, x: bindBone.end.x, y: bindBone.end.y + 4, weights: { [boneId]: 1 } },
        ],
        polygons: [{ id: `${boneId}-triangle`, vertexIds: [`${boneId}-tip`, `${boneId}-side-a`, `${boneId}-side-b`], fill: '#ffffff', stroke: '#000000', strokeWidth: 1, layer: 0 }],
      },
      proportions: { ...meshCharacter.proportions, [proportionKey]: 1.5 },
    };
    const actual = deformCharacterMesh(fixture, { x: 0, y: 0 }).vertices[0];
    const expected = evaluateCharacterSkeleton(fixture, { x: 0, y: 0 }).find(bone => bone.boneId === boneId).end;
    assert.ok(Math.abs(actual.x - expected.x) < 1e-8, `${boneId} mesh endpoint follows ${proportionKey} on X`);
    assert.ok(Math.abs(actual.y - expected.y) < 1e-8, `${boneId} mesh endpoint follows ${proportionKey} on Y`);
  };
  assertMeshBoneEndFollowsProportion('torso', 'torsoScale');
  assertMeshBoneEndFollowsProportion('thigh-left', 'limbScale');
  const deformedMesh = deformCharacterMesh(meshCharacter, { x: 100, y: 50 }, { pelvis: 20 });
  assert.equal(deformedMesh.vertices.length, 3);
  assert.ok(Math.abs(deformedMesh.vertices[0].x - 100) < 1e-8);
  assert.ok(Math.abs(deformedMesh.vertices[0].y - 50) < 1e-8);
  assert.ok(Math.abs(deformedMesh.vertices[1].x - (100 + 20 * Math.cos(Math.PI / 9))) < 1e-8, 'weighted mesh vertices rotate around their influencing bone');
  assert.ok(Math.abs(deformedMesh.vertices[1].y - (50 + 20 * Math.sin(Math.PI / 9))) < 1e-8);
  assert.equal(deformedMesh.polygons[0].id, 'body');
  const meshProject = { ...createProject('Mesh schema'), characters: [meshCharacter] };
  assert.equal(projectSchema.safeParse(meshProject).success, true, 'weighted character mesh passes schema validation');
  const unknownInfluence = { ...meshProject, characters: [{ ...meshCharacter, mesh: { ...meshCharacter.mesh, vertices: [{ ...meshCharacter.mesh.vertices[0], weights: { missingBone: 1 } }, ...meshCharacter.mesh.vertices.slice(1)] } }] };
  assert.equal(projectSchema.safeParse(unknownInfluence).success, false, 'mesh import rejects unknown bone influences');
  const unknownVertex = { ...meshProject, characters: [{ ...meshCharacter, mesh: { ...meshCharacter.mesh, polygons: [{ ...meshCharacter.mesh.polygons[0], vertexIds: ['v0', 'v1', 'missing'] }] } }] };
  assert.equal(projectSchema.safeParse(unknownVertex).success, false, 'mesh import rejects polygons with unknown vertices');
  assert.throws(() => deformCharacterMesh({ ...meshCharacter, mesh: { ...meshCharacter.mesh, vertices: [{ id: 'bad', x: 0, y: 0, weights: { missingBone: 1 } }], polygons: [] } }, { x: 0, y: 0 }), SkinningError);
  const meshRenderCalls = { fill: 0, stroke: 0, paths: 0 };
  const meshRenderContext = { ...rigRenderContext, fill() { meshRenderCalls.fill += 1; }, stroke() { meshRenderCalls.stroke += 1; }, closePath() { meshRenderCalls.paths += 1; } };
  const meshRenderScene = { ...renderRigScene, characters: renderRigScene.characters.map(instance => ({ ...instance, characterId: meshCharacter.id })) };
  renderSceneFrame(meshRenderContext, meshRenderScene, 1920, 1080, 1, [meshCharacter]);
  assert.ok(meshRenderCalls.fill > 0, 'mesh polygons render as filled character artwork');
  assert.ok(meshRenderCalls.stroke > 0, 'mesh polygon outlines render');
  assert.ok(meshRenderCalls.paths > 0, 'mesh polygons close their contours');

  const authoredMesh = createHumanoidMesh(renderRigDNA);
  assert.ok(authoredMesh.vertices.length >= 40 && authoredMesh.polygons.length >= 12, 'humanoid mesh template creates editable geometry');
  assert.deepEqual(inspectCharacterMesh({ ...renderRigDNA, mesh: authoredMesh }), [], 'generated template passes mesh QC');
  const authoredFirst = authoredMesh.vertices[0];
  const movedMesh = moveMeshVertex(authoredMesh, authoredFirst.id, authoredFirst.x + 5, authoredFirst.y + 8);
  assert.equal(movedMesh.vertices[0].x, authoredFirst.x + 5);
  assert.equal(authoredMesh.vertices[0].x, authoredFirst.x, 'mesh edits are immutable');
  const weightedMesh = setMeshVertexWeight(authoredMesh, authoredFirst.id, 'torso', 0.25);
  assert.ok(Math.abs(Object.values(weightedMesh.vertices[0].weights).reduce((sum, value) => sum + value, 0) - 1) < 1e-9, 'bone weights normalize after painting');
  assert.equal(weightedMesh.vertices[0].weights.torso, 0.25, 'weight painting preserves the exact requested influence share');
  const extendedMesh = addMeshVertex(authoredMesh, { id: 'extra-vertex', x: 1, y: 2, weights: { pelvis: 2 } });
  assert.equal(extendedMesh.vertices.at(-1).weights.pelvis, 1);
  const polygonMesh = addMeshPolygon(extendedMesh, { id: 'extra-polygon', vertexIds: authoredMesh.vertices.slice(0, 3).map(vertex => vertex.id), fill: '#ffffff', stroke: '#000000', strokeWidth: 1, layer: 30 });
  assert.equal(polygonMesh.polygons.length, authoredMesh.polygons.length + 1);
  assert.equal(deleteMeshVertex(polygonMesh, 'extra-vertex').vertices.some(vertex => vertex.id === 'extra-vertex'), false);
  assert.ok(inspectCharacterMesh({ ...renderRigDNA, mesh: { ...authoredMesh, vertices: [{ ...authoredFirst, weights: { ghost: 1 } }] } }).some(issue => issue.code === 'bone-missing'), 'mesh QC detects missing bone references');
  const meshVisemeCalls = { quadratic: 0, ellipse: 0, restY: 0, openY: 0 };
  const meshVisemeContext = {
    ...rigRenderContext,
    moveTo(x, y) { meshVisemeCalls.restY = y; },
    quadraticCurveTo() { meshVisemeCalls.quadratic += 1; },
    ellipse(x, y) { meshVisemeCalls.ellipse += 1; meshVisemeCalls.openY = y; },
  };
  const meshVisemeCharacter = { ...renderRigDNA, mesh: authoredMesh };
  drawCharacter(meshVisemeContext, meshVisemeCharacter, { x: 400, y: 300 }, {}, 'rest');
  assert.equal(meshVisemeCalls.quadratic, 1, 'mesh characters render the resting mouth curve');
  assert.ok(meshVisemeCalls.restY < 0 && meshVisemeCalls.restY > -22 * 0.3, 'mesh resting mouth is positioned slightly below the face centre');
  drawCharacter(meshVisemeContext, meshVisemeCharacter, { x: 400, y: 300 }, {}, 'open');
  assert.equal(meshVisemeCalls.ellipse, 1, 'mesh characters render the open mouth ellipse');
  assert.ok(meshVisemeCalls.openY < 0 && meshVisemeCalls.openY > -22 * 0.3, 'mesh open mouth is positioned slightly below the face centre');

  const rigProjectBase = createProject('Pose mutation test');
  const rigScene = {
    ...rigProjectBase.scenes[0],
    characters: [{ id: 'scene-character-1', characterId: rigDNA.id, name: 'Кот', keyframes: [] }],
  };
  const rigProject = { ...rigProjectBase, characters: [rigDNA], scenes: [rigScene] };
  const transformProject = setCharacterTransformAtFrame(rigProject, rigScene.id, rigScene.characters[0].id, 12, { x: 640, y: 420, rotation: 35, scaleX: 1.25, scaleY: 0.8 });
  const transformKeys = transformProject.scenes[0].characters[0].keyframes;
  assert.deepEqual(transformKeys.map(key => key.frame), [1, 12], 'first character transform key seeds a baseline and requested frame');
  assert.equal(transformKeys[1].x, 640);
  assert.equal(transformKeys[1].rotation, 35);
  assert.equal(setCharacterTransformAtFrame(rigProject, rigScene.id, rigScene.characters[0].id, rigScene.durationFrames + 1, { x: 1, y: 1, rotation: 0, scaleX: 1, scaleY: 1 }), rigProject, 'character transform key creation is bounded by scene duration');
  assert.equal(setCharacterTransformAtFrame(rigProject, rigScene.id, rigScene.characters[0].id, 2, { x: 1, y: 1, rotation: 0, scaleX: 0, scaleY: 1 }), rigProject, 'character transform scales must stay positive');
  const withoutTransformKey = deleteCharacterTransformKeyframe(transformProject, rigScene.id, rigScene.characters[0].id, 12);
  assert.deepEqual(withoutTransformKey.scenes[0].characters[0].keyframes.map(key => key.frame), [1], 'character transform key can be deleted without removing baseline');

  const duplicateCharacterKeys = { ...rigProject, scenes: [{ ...rigScene, characters: [{ ...rigScene.characters[0], keyframes: [{ id: 'a', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }, { id: 'b', frame: 1, x: 1, y: 1, rotation: 0, scaleX: 1, scaleY: 1 }] }] }] };
  assert.equal(projectSchema.safeParse(duplicateCharacterKeys).success, false, 'project import rejects duplicate character transform frames');
  const oversizedCharacterTrack = Array.from({ length: 1001 }, (_, index) => ({
    id: 'character-key-' + index, frame: index + 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1,
  }));
  const oversizedCharacterProject = { ...rigProject, scenes: [{ ...rigScene, durationFrames: 2000,
    characters: [{ ...rigScene.characters[0], keyframes: oversizedCharacterTrack }] }] };
  assert.equal(projectSchema.safeParse(oversizedCharacterProject).success, false,
    'project import rejects character transform tracks exceeding 1,000 keyframes');
  const oversizedPoseProject = { ...rigProject, scenes: [{ ...rigScene, durationFrames: 2000,
    characters: [{ ...rigScene.characters[0], poseKeyframes: Array.from({ length: 1001 }, (_, index) => ({
      id: 'pose-key-' + index, frame: index + 1, pose: {},
    })) }] }] };
  assert.equal(projectSchema.safeParse(oversizedPoseProject).success, false,
    'project import rejects character pose tracks exceeding 1,000 keyframes');
  const oversizedPoseMap = { ...rigProject, scenes: [{ ...rigScene, characters: [{
    ...rigScene.characters[0], poseKeyframes: [{ id: 'too-many-bones', frame: 1,
      pose: Object.fromEntries(Array.from({ length: 257 }, (_, index) => ['bone-' + index, 0])) }],
  }] }] };
  const oversizedPoseMapResult = projectSchema.safeParse(oversizedPoseMap);
  assert.equal(oversizedPoseMapResult.success, false,
    'project import rejects pose maps exceeding 256 bone rotations');
  assert.ok(!oversizedPoseMapResult.success && oversizedPoseMapResult.error.issues.some(issue =>
    issue.message === 'A pose keyframe cannot exceed 256 bone rotations'),
  'pose map rejection must come from the explicit 256-entry bound');
  const outOfRangeCharacterKeys = { ...rigProject, scenes: [{ ...rigScene, characters: [{ ...rigScene.characters[0], keyframes: [{ id: 'a', frame: rigScene.durationFrames + 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }] }] }] };
  assert.equal(projectSchema.safeParse(outOfRangeCharacterKeys).success, false, 'project import rejects character transform keys beyond scene duration');
  assert.equal(projectSchema.safeParse(createProject('Legacy schema-v1 project')).success, true, 'older projects without skeleton fields remain valid');
  assert.equal(projectSchema.safeParse(rigProject).success, true, 'a valid skeleton and scene instance pass project validation');

  const poseSceneId = rigScene.id;
  const poseInstanceId = 'scene-character-1';
  const firstPose = setCharacterPoseAtFrame(rigProject, poseSceneId, poseInstanceId, 10, { 'upper-arm-right': 50 });
  let poseKeys = firstPose.scenes[0].characters[0].poseKeyframes;
  assert.deepEqual(poseKeys.map((key) => key.frame), [1, 10], 'later pose edits must seed a rest-pose baseline');
  assert.deepEqual(poseKeys[0].pose, {});
  assert.ok(Math.abs(evaluatePoseKeyframes(poseKeys, 5)['upper-arm-right'] - (200 / 9)) < 1e-10, 'pose interpolation uses the exact frame interval');
  const legacyPoseProject = {
    ...rigProject,
    scenes: [{
      ...rigScene,
      characters: [{
        ...rigScene.characters[0],
        poseKeyframes: [{ id: 'legacy-pose', frame: 10, pose: { 'upper-arm-right': 50 } }],
      }],
    }],
  };
  const editedLegacyPose = setCharacterPoseAtFrame(legacyPoseProject, poseSceneId, poseInstanceId, 5, { 'forearm-right': -20 });
  const legacyKeys = editedLegacyPose.scenes[0].characters[0].poseKeyframes;
  assert.deepEqual(legacyKeys.map((key) => key.frame), [1, 5, 10]);
  assert.deepEqual(legacyKeys[0].pose, {}, 'an imported sparse timeline receives an explicit rest-pose baseline');
  assert.ok(Math.abs(legacyKeys[1].pose['upper-arm-right'] - (200 / 9)) < 1e-10);
  assert.equal(legacyKeys[1].pose['forearm-right'], -20);
  assert.equal(legacyKeys[2].pose['upper-arm-right'], 50, 'editing an earlier frame preserves later pose keys');
  const secondPose = setCharacterPoseAtFrame(firstPose, poseSceneId, poseInstanceId, 10, { 'forearm-right': -40 });
  poseKeys = secondPose.scenes[0].characters[0].poseKeyframes;
  assert.equal(poseKeys[1].pose['upper-arm-right'], 50, 'partial bone edits preserve the other animated joints');
  assert.equal(poseKeys[1].pose['forearm-right'], -40);
  assert.equal(setCharacterPoseAtFrame(secondPose, poseSceneId, poseInstanceId, 10, { unknownBone: 20 }), secondPose);
  assert.equal(setCharacterPoseAtFrame(secondPose, poseSceneId, poseInstanceId, 999, { 'upper-arm-right': 20 }), secondPose);
  const easedPose = setCharacterPoseEasing(secondPose, poseSceneId, poseInstanceId, 10, 'ease-in');
  assert.equal(easedPose.scenes[0].characters[0].poseKeyframes[1].easing, 'ease-in');
  const movedPose = moveCharacterPoseKeyframe(easedPose, poseSceneId, poseInstanceId, 10, 12);
  assert.deepEqual(movedPose.scenes[0].characters[0].poseKeyframes.map((key) => key.frame), [1, 12]);
  assert.equal(moveCharacterPoseKeyframe(movedPose, poseSceneId, poseInstanceId, 12, 1), movedPose);
  const deletedPose = deleteCharacterPoseKeyframe(movedPose, poseSceneId, poseInstanceId, 12);
  assert.deepEqual(deletedPose.scenes[0].characters[0].poseKeyframes.map((key) => key.frame), [1]);
  assert.equal(deleteCharacterPoseKeyframe(deletedPose, poseSceneId, poseInstanceId, 1).scenes[0].characters[0].poseKeyframes, undefined);
  const normalizedPose = setCharacterPoseAtFrame(rigProject, poseSceneId, poseInstanceId, 1, { 'upper-arm-right': 999 });
  assert.equal(normalizedPose.scenes[0].characters[0].poseKeyframes[0].pose['upper-arm-right'], -81, 'pose mutation normalizes angles and applies the joint limit');
  const shortestPath = interpolateSkeletonPose({ head: 350 }, { head: 10, arm: 40 }, 0.5);
  assert.equal(shortestPath.head, 360);
  assert.equal(shortestPath.arm, 20, 'missing starting bone rotation defaults to zero');
  assert.equal(interpolateSkeletonPose({ arm: 0 }, { arm: 90 }, 0.5, 'ease-in').arm, 22.5);
  const poseKeyframeFixtures = [
    { id: 'pose-a', frame: 1, pose: { arm: 350 } },
    { id: 'pose-b', frame: 11, pose: { arm: 10, head: 20 }, easing: 'linear' },
  ];
  assert.deepEqual(evaluatePoseKeyframes(poseKeyframeFixtures, 1), { arm: 350 });
  assert.deepEqual(evaluatePoseKeyframes(poseKeyframeFixtures, 11), { arm: 10, head: 20 });
  assert.deepEqual(evaluatePoseKeyframes(poseKeyframeFixtures, 6), { arm: 360, head: 10 });
  assert.deepEqual(evaluatePoseKeyframes(undefined, 6), {});
  assert.throws(() => evaluatePoseKeyframes([
    { id: 'a', frame: 4, pose: {} },
    { id: 'b', frame: 4, pose: {} },
  ], 4), /unique positive integer frames/);

  const cyclicRig = {
    rootBoneId: 'a',
    bones: [
      { id: 'a', name: 'A', parentId: 'b', length: 1, restAngle: 0, rotation: 0, minRotation: -1, maxRotation: 1 },
      { id: 'b', name: 'B', parentId: 'a', length: 1, restAngle: 0, rotation: 0, minRotation: -1, maxRotation: 1 },
    ],
  };
  const invalidRigProject = { ...rigProject, characters: [{ ...rigDNA, skeleton: cyclicRig }] };
  assert.equal(projectSchema.safeParse(invalidRigProject).success, false, 'project import rejects cyclic rig hierarchies');
  const unknownPoseProject = {
    ...rigProject,
    scenes: [{
      ...rigScene,
      characters: [{
        ...rigScene.characters[0],
        poseKeyframes: [{ id: 'bad-pose', frame: 1, pose: { unknownBone: 20 } }],
      }],
    }],
  };
  assert.equal(projectSchema.safeParse(unknownPoseProject).success, false, 'project import rejects pose references to unknown bones');
  const duplicatePoseProject = {
    ...rigProject,
    scenes: [{
      ...rigScene,
      characters: [{
        ...rigScene.characters[0],
        poseKeyframes: [{ id: 'a', frame: 1, pose: {} }, { id: 'b', frame: 1, pose: {} }],
      }],
    }],
  };
  assert.equal(projectSchema.safeParse(duplicatePoseProject).success, false, 'project import rejects duplicate pose frame numbers');
  assert.ok(validateSkeleton(cyclicRig).some((issue) => issue.includes('cycle detected')));
  assert.throws(() => evaluateSkeleton(cyclicRig, { x: 0, y: 0 }), SkeletonValidationError);
  assert.ok(validateSkeleton({ ...twoBoneRig, bones: [...twoBoneRig.bones, { ...twoBoneRig.bones[0] }] }).some((issue) => issue.includes('duplicate bone id')));
  assert.throws(() => evaluateSkeleton(twoBoneRig, { x: Number.NaN, y: 0 }), /finite x\/y/);

  console.log('PASS: project core, drawing geometry, skeleton FK/IK, weighted mesh deformation/rendering and authoring, mesh QC, vector fallback, pose interpolation, and project mutations');
} finally { rmSync(out, { recursive: true, force: true }); }

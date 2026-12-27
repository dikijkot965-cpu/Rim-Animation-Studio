import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(root, '.rim-camera-test-'));
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}');
try {
  const sources = [
    'src/core/types.ts',
    'src/animation/interpolate.ts',
    'src/animation/skeleton.ts',
    'src/animation/camera.ts',
    'src/animation/timeline.ts',
    'src/animation/sceneEvaluator.ts',
    'src/core/projectMutations.ts',
  ].map(path => join(root, path));
  const compile = spawnSync('tsc', [
    ...sources, '--target', 'ES2022', '--module', 'commonjs',
    '--outDir', out, '--strict', '--skipLibCheck',
  ], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  copyFileSync(join(root, 'src/animation/constraints.mjs'), join(out, 'animation/constraints.mjs'));
  copyFileSync(join(root, 'src/animation/rigReadback.mjs'), join(out, 'animation/rigReadback.mjs'));
  copyFileSync(join(root, 'src/animation/faceAnimation.mjs'), join(out, 'animation/faceAnimation.mjs'));

  const { defaultCamera, resolveCamera, evaluateCamera, screenToWorldPoint, applyCameraTransform } =
    await import(`file://${join(out, 'animation/camera.js')}`);
  const { frameFromTimelinePosition, stepTimelineFrame, getTimelineVirtualWindow, getTimelineViewportState } =
    await import(`file://${join(out, 'animation/timeline.js')}`);
  const { evaluateSceneFrame, sortCompositorItems } = await import(`file://${join(out, 'animation/sceneEvaluator.js')}`);
  const { evaluatePoseKeyframes } = await import(`file://${join(out, 'animation/skeleton.js')}`);
  const { interpolateKeyframes, interpolateObjectKeyframes, applyEasing } = await import(`file://${join(out, 'animation/interpolate.js')}`);
  const { evaluateCameraSettings, evaluateObjectTransform, evaluateCharacterTransform } =
    await import(`file://${join(root, 'services/mcp-server/headlessRenderer.mjs')}`);
  const { evaluateCharacterPose } = await import(`file://${join(root, 'services/mcp-server/headlessCharacterRenderer.mjs')}`);
  const { moveCameraKeyframe } = await import(`file://${join(out, 'core/projectMutations.js')}`);
  const { createProject } = await import(`file://${join(out, 'core/types.js')}`);
  const width = 1920, height = 1080;
  assert.deepEqual(defaultCamera(width, height), { x: 960, y: 540, zoom: 1, rotation: 0 });
  assert.throws(() => evaluateCamera({ x: 0, y: 0, zoom: 1, rotation: 0,
    keyframes: [{ frame: 1, x: 0, y: 0, zoom: 1, rotation: 0, easing: 'bounce' }] }, width, height, 1),
  /Unsupported camera keyframe easing/);
  assert.deepEqual(resolveCamera({ x: Infinity, y: NaN, zoom: 99, rotation: -999 }, width, height),
    { x: 960, y: 540, zoom: 8, rotation: -360 });

  const camera = {
    x: 960, y: 540, zoom: 1, rotation: 0,
    keyframes: [
      { id: 'start', frame: 1, x: 100, y: 200, zoom: 1, rotation: 350, easing: 'ease-in-out' },
      { id: 'end', frame: 101, x: 300, y: 400, zoom: 3, rotation: 10 },
    ],
  };
  const middle = evaluateCamera(camera, width, height, 51);
  const linearCamera = {
    x: 0, y: 0, zoom: 1, rotation: 0,
    keyframes: [
      { id: 'linear-start', frame: 1, x: 0, y: 10, zoom: 1, rotation: 0 },
      { id: 'linear-end', frame: 11, x: 100, y: 30, zoom: 2, rotation: 20 },
    ],
  };
  const linearCameraMiddle = evaluateCamera(linearCamera, width, height, 6);
  assert.deepEqual(
    [linearCameraMiddle.x, linearCameraMiddle.y, linearCameraMiddle.zoom, linearCameraMiddle.rotation],
    [50, 20, 1.5, 10],
    'camera keyframes without explicit easing use linear interpolation',
  );
  const linearCameraHeadless = evaluateCameraSettings(linearCamera, width, height, 6);
  for (const field of ['x', 'y', 'zoom', 'rotation']) {
    assert.equal(linearCameraHeadless[field], linearCameraMiddle[field],
      'browser and Node camera evaluators agree when easing is omitted for ' + field);
  }
  for (const field of ['x', 'y', 'zoom', 'rotation']) {
    assert.equal(evaluateCameraSettings(camera, width, height, 51)[field], middle[field],
      'browser and Node camera evaluators must agree for ' + field);
    assert.equal(evaluateCameraSettings(camera, width, height, Number.NaN)[field],
      evaluateCamera(camera, width, height, Number.NaN)[field],
      'browser and Node camera evaluators normalize non-finite frame requests identically');
  }
  assert.equal(middle.x, 200);
  assert.equal(middle.y, 300);
  assert.equal(middle.zoom, 2);
  assert.ok(Math.abs(middle.rotation - 360) < 1e-10, 'camera rotation interpolates over the shortest angular path');
  assert.deepEqual(evaluateCamera(camera, width, height, 1), { x: 100, y: 200, zoom: 1, rotation: 350, keyframes: camera.keyframes });
  assert.equal(evaluateCamera(camera, width, height, 101).rotation, 10);
  assert.equal(evaluateCamera(camera, width, height, 1000).zoom, 3);

  const cubicCamera = {
    x: 960, y: 540, zoom: 1, rotation: 350,
    keyframes: [
      { id: 'cubic-start', frame: 1, x: 100, y: 120, zoom: 1, rotation: 350, easing: 'cubic-bezier(0.25, 0.1, 0.25, 1)' },
      { id: 'cubic-end', frame: 101, x: 300, y: 400, zoom: 2, rotation: 10 },
    ],
  };
  const cubicBrowser = evaluateCamera(cubicCamera, width, height, 51);
  const cubicHeadless = evaluateCameraSettings(cubicCamera, width, height, 51);
  for (const field of ['x', 'y', 'zoom', 'rotation']) {
    assert.ok(Math.abs(cubicBrowser[field] - cubicHeadless[field]) < 1e-8,
      'browser and Node camera evaluators must agree on cubic-bezier easing for ' + field);
  }
  assert.notEqual(cubicBrowser.x, 200, 'cubic-bezier easing must not silently fall back to linear interpolation');

  const duplicateCamera = { x: 0, y: 0, zoom: 1, rotation: 0, keyframes: [
    { id: 'later', frame: 10, x: 100, y: 100, zoom: 2, rotation: 90 },
    { id: 'first', frame: 1, x: 0, y: 0, zoom: 1, rotation: 0 },
    { id: 'duplicate', frame: 10, x: 200, y: 200, zoom: 3, rotation: 180 },
  ] };
  assert.throws(() => evaluateCamera(duplicateCamera, width, height, 10), /unique positive integers/);
  assert.throws(() => evaluateCameraSettings(duplicateCamera, width, height, 10), /unique positive integers/);
  assert.throws(() => evaluateCamera({ ...duplicateCamera, keyframes: [
    { id: 'invalid', frame: 1, x: Number.NaN, y: 0, zoom: 1, rotation: 0 },
  ] }, width, height, 1), /finite/);
  assert.equal(evaluateCamera(camera, width, height, Number.NaN).x, 100,
    'a non-finite requested frame resolves to the first valid camera key');
  assert.deepEqual(defaultCamera(Number.NaN, 0), { x: 0.5, y: 0.5, zoom: 1, rotation: 0 });

  const baseTransform = { x: 7, y: 8, rotation: 9, scaleX: 1, scaleY: 1, opacity: 1 };

  const mirroredObjectTrack = [
    { id: 'mirror-start', frame: 1, x: 10, y: 20, rotation: 0, scaleX: -1, scaleY: 1, opacity: 1 },
    { id: 'mirror-end', frame: 11, x: 30, y: 40, rotation: 45, scaleX: -2, scaleY: 0.5, opacity: 0.5 },
  ];
  const browserMirrored = interpolateObjectKeyframes(mirroredObjectTrack, 6, baseTransform);
  const nodeMirrored = evaluateObjectTransform({ x: 0, y: 0, opacity: 1, keyframes: mirroredObjectTrack }, 6);
  for (const field of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity']) {
    assert.equal(nodeMirrored[field], browserMirrored[field],
      'browser and Node object evaluators must agree for signed/mirrored ' + field);
  }
  assert.ok(nodeMirrored.scaleX < 0, 'negative object scale remains a supported mirror transform in Node rendering');
  assert.throws(() => evaluateObjectTransform({ x: 0, y: 0, opacity: 1, keyframes: [
    { id: 'zero-scale', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 1, opacity: 1 },
  ] }, 1), /Keyframe scaleX/,
  'Node evaluator continues rejecting singular near-zero object scales');
  const duplicateObjectTrack = [
    { id: 'start', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
    { id: 'end', frame: 10, x: 100, y: 100, rotation: 180, scaleX: 2, scaleY: 2, opacity: 0.5 },
    { id: 'duplicate', frame: 10, x: 200, y: 200, rotation: 270, scaleX: 3, scaleY: 3, opacity: 0.25 },
  ];
  assert.throws(() => interpolateObjectKeyframes(duplicateObjectTrack, 5.5, baseTransform), /Duplicate animation keyframe/);
  assert.throws(() => evaluateObjectTransform({ x: 0, y: 0, opacity: 1, keyframes: duplicateObjectTrack }, 5.5),
    /unique positive integer frames/);
  assert.throws(() => interpolateObjectKeyframes([
    { id: 'invalid', frame: 1, x: Number.NaN, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
  ], 1, baseTransform), /invalid or out-of-range transform/);
  assert.throws(() => interpolateObjectKeyframes([
    { id: 'invalid-frame', frame: 1.5, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
  ], 1, baseTransform), /positive integer frames/);
  assert.throws(() => interpolateObjectKeyframes([
    { id: 'invalid-opacity', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 2 },
  ], 1, baseTransform), /invalid or out-of-range transform/);
  const unsupportedEasingTrack = [
    { id: 'invalid-easing', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, easing: 'bounce' },
  ];
  assert.throws(() => interpolateObjectKeyframes(unsupportedEasingTrack, 1, baseTransform), /invalid or out-of-range transform/);
  assert.throws(() => evaluateObjectTransform({ x: 0, y: 0, opacity: 1, keyframes: unsupportedEasingTrack }, 1), /Unsupported keyframe easing/);
  const invalidObjectScale = [{ id: 'zero-scale', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 1, opacity: 1 }];
  assert.throws(() => interpolateObjectKeyframes(invalidObjectScale, 1, baseTransform), /invalid or out-of-range transform/);
  assert.throws(() => evaluateObjectTransform({ x: 0, y: 0, opacity: 1, keyframes: invalidObjectScale }, 1), /Keyframe scaleX/);

  const objectTrack = [
    { id: 'start', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
    { id: 'end', frame: 10, x: 100, y: 100, rotation: 180, scaleX: 2, scaleY: 2, opacity: 0.5 },
  ];
  assert.equal(interpolateObjectKeyframes(objectTrack, 5.5, baseTransform).x, 50);
  const headlessObject = evaluateObjectTransform({ x: 0, y: 0, opacity: 1, keyframes: objectTrack }, 5.5);
  const browserObject = interpolateObjectKeyframes(objectTrack, 5.5, baseTransform);
  for (const field of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity']) {
    assert.equal(headlessObject[field], browserObject[field],
      'browser and Node object evaluators must agree for ' + field);
  }
  assert.equal(interpolateObjectKeyframes(objectTrack, Number.NaN, baseTransform).x, 0);
  assert.equal(evaluateObjectTransform({ x: 0, y: 0, opacity: 1, keyframes: objectTrack }, Number.NaN).x, 0,
    'browser and Node evaluators normalize non-finite frame requests identically');
  assert.equal(interpolateObjectKeyframes([], 1, baseTransform), baseTransform);

  const characterTrack = [
    { id: 'start', frame: 1, x: 0, y: 0, rotation: 10, scaleX: 1, scaleY: 1 },
    { id: 'end', frame: 20, x: 20, y: 40, rotation: 350, scaleX: 2, scaleY: 2 },
  ];
  assert.equal(interpolateKeyframes(characterTrack, 20).x, 20);
  assert.equal(interpolateKeyframes(characterTrack, Number.NaN).x, 0);
  const characterFallback = { x: 8, y: 9, rotation: 0, scaleX: 1, scaleY: 1 };
  const easedCharacterTrack = [
    { id: 'ease-start', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, easing: 'ease-in' },
    { id: 'ease-end', frame: 11, x: 20, y: 10, rotation: 0, scaleX: 1, scaleY: 1 },
  ];
  const easedBrowser = interpolateKeyframes(easedCharacterTrack, 6);
  const easedNode = evaluateCharacterTransform({ keyframes: easedCharacterTrack }, 6, characterFallback);
  assert.equal(easedBrowser.x, 5, 'character ease-in applies to the segment leaving its start key');
  assert.deepEqual(easedNode, easedBrowser, 'browser and Node character evaluators share easing semantics');
  assert.throws(() => interpolateKeyframes([{ ...easedCharacterTrack[0], easing: 'bounce' }], 1), /invalid or out-of-range/);
  assert.throws(() => evaluateCharacterTransform({ keyframes: [{ ...easedCharacterTrack[0], easing: 'bounce' }] }, 1, characterFallback), /Unsupported character keyframe easing/);
  assert.equal(interpolateKeyframes([], 1), null);
  assert.equal(applyEasing(Number.NaN), 0);
  assert.throws(() => interpolateKeyframes([
    ...characterTrack, { ...characterTrack[1], id: 'duplicate' },
  ], 5), /Duplicate animation keyframe/);

  const characterInstance = { keyframes: characterTrack };
  for (const sampleFrame of [1, 5, 10.5, 20, Number.NaN]) {
    const browserTransform = interpolateKeyframes(characterTrack, sampleFrame);
    const nodeTransform = evaluateCharacterTransform(characterInstance, sampleFrame, characterFallback);
    assert.deepEqual(nodeTransform, browserTransform,
      'browser and Node character transform evaluators agree at frame ' + sampleFrame);
  }
  assert.deepEqual(evaluateCharacterTransform({ keyframes: [] }, 8, characterFallback), characterFallback);
  assert.throws(() => evaluateCharacterTransform({ keyframes: [
    ...characterTrack, { ...characterTrack[1], id: 'duplicate' },
  ] }, 5, characterFallback), /unique positive integer frames/);
  assert.throws(() => evaluateCharacterTransform({ keyframes: [
    { ...characterTrack[0], frame: 0 },
  ] }, 5, characterFallback), /unique positive integer frames/);
  assert.throws(() => evaluateCharacterTransform({ keyframes: [
    { ...characterTrack[0], x: Number.NaN },
  ] }, 5, characterFallback), /outside the rasterizer limits/);
  assert.throws(() => evaluateCharacterTransform({ keyframes: Array.from({ length: 1001 }, (_, index) => ({
    ...characterTrack[0], id: 'key-' + index, frame: index + 1,
  })) }, 5, characterFallback), /1,000 entries/);
  assert.throws(() => evaluateCameraSettings({
    x: 0, y: 0, zoom: 1, rotation: 0,
    keyframes: [{ frame: 1, x: 0, y: 0, zoom: 1, rotation: 0, easing: 'bounce' }],
  }, width, height, 1), /Unsupported camera keyframe easing/);
  const invalidUnselectedCameraTrack = [
    { frame: 1, x: 0, y: 0, zoom: 1, rotation: 0 },
    { frame: 5, x: Number.NaN, y: 0, zoom: 1, rotation: 0 },
    { frame: 10, x: 10, y: 0, zoom: 1, rotation: 0 },
  ];
  assert.throws(() => evaluateCamera({ x: 0, y: 0, zoom: 1, rotation: 0,
    keyframes: invalidUnselectedCameraTrack }, width, height, 1), /Camera keyframe values must be finite/);
  assert.throws(() => evaluateCameraSettings({ x: 0, y: 0, zoom: 1, rotation: 0,
    keyframes: invalidUnselectedCameraTrack }, width, height, 1), /Camera keyframe x/);

  const poseTrack = [
    { id: 'pose-a', frame: 1, pose: { root: 10, arm: 30 }, easing: 'ease-in-out' },
    { id: 'pose-b', frame: 20, pose: { root: 350, arm: -30 } },
  ];
  for (const sampleFrame of [1, 5, 10.5, 20]) {
    assert.deepEqual(evaluateCharacterPose(poseTrack, sampleFrame), evaluatePoseKeyframes(poseTrack, sampleFrame),
      'browser and Node pose evaluators agree at frame ' + sampleFrame);
  }
  assert.throws(() => evaluatePoseKeyframes([{ id: 'bad', frame: 0, pose: {} }], 1), /unique positive integer frames/);
  assert.throws(() => evaluatePoseKeyframes([{ id: 'bad', frame: 1, pose: { root: Number.NaN } }], 1), /invalid bone identifier or rotation/);
  assert.throws(() => evaluatePoseKeyframes([{ id: 'bad', frame: 1, pose: {}, easing: 'bounce' }], 1), /Unsupported pose keyframe easing/);
  assert.throws(() => evaluateCharacterPose([{ id: 'bad', frame: 1, pose: { root: Number.NaN } }], 1), /invalid bone identifier or rotation/);
  assert.throws(() => evaluateCharacterPose([{ id: 'bad', frame: 1, pose: {} }], Number.NaN), /frame must be finite/);
  assert.throws(() => evaluatePoseKeyframes(Array.from({ length: 1001 }, (_, index) => ({
    id: 'pose-' + index, frame: index + 1, pose: {},
  })), 1), /1,000 entries/);

  const world = { x: 1234.5, y: 678.25 };
  const screen = { x: 960 + (world.x - middle.x) * middle.zoom, y: 540 + (world.y - middle.y) * middle.zoom };
  const recovered = screenToWorldPoint(screen, camera, width, height, 51);
  assert.ok(Math.abs(recovered.x - world.x) < 1e-9);
  assert.ok(Math.abs(recovered.y - world.y) < 1e-9, 'screen-to-world is the inverse camera mapping');
  const rotatedCamera = { x: 200, y: 300, zoom: 1.75, rotation: 37 };
  const dx = (world.x - rotatedCamera.x) * rotatedCamera.zoom;
  const dy = (world.y - rotatedCamera.y) * rotatedCamera.zoom;
  const angle = -rotatedCamera.rotation * Math.PI / 180;
  const rotatedScreen = {
    x: 960 + dx * Math.cos(angle) - dy * Math.sin(angle),
    y: 540 + dx * Math.sin(angle) + dy * Math.cos(angle),
  };
  const rotatedRecovered = screenToWorldPoint(rotatedScreen, rotatedCamera, width, height);
  assert.ok(Math.abs(rotatedRecovered.x - world.x) < 1e-9);
  assert.ok(Math.abs(rotatedRecovered.y - world.y) < 1e-9, 'camera inverse remains correct under non-zero rotation and non-unit zoom');
  const calls = [];
  const context = {
    translate: (...args) => calls.push(['translate', ...args]),
    rotate: (...args) => calls.push(['rotate', ...args]),
    scale: (...args) => calls.push(['scale', ...args]),
  };
  applyCameraTransform(context, camera, width, height, 51);
  assert.deepEqual(calls.map(call => call[0]), ['translate', 'rotate', 'scale', 'translate']);
  assert.deepEqual(calls[0], ['translate', 960, 540]);
  assert.deepEqual(calls[2], ['scale', 2, 2]);

  assert.equal(frameFromTimelinePosition(100, 100, 800, 240), 1);
  assert.equal(frameFromTimelinePosition(900, 100, 800, 240), 240);
  assert.equal(frameFromTimelinePosition(500, 100, 800, 240), 121, 'halfway between frames 120 and 121 rounds to the nearest one-based frame');
  assert.equal(frameFromTimelinePosition(999, 100, 0, 240), 1);
  assert.equal(frameFromTimelinePosition(Number.NaN, 100, 800, 240), 1);
  assert.equal(stepTimelineFrame(1, -1, 240), 1);
  assert.equal(stepTimelineFrame(240, 1, 240), 240);
  assert.equal(stepTimelineFrame(100, 10, 240), 110);
  assert.equal(stepTimelineFrame(Number.NaN, 1, Number.NaN), 1);
  assert.deepEqual(sortCompositorItems([
    { id: 'later', zIndex: 2, sourceOrder: 0 },
    { id: 'nan-depth', zIndex: Number.NaN, sourceOrder: 2 },
    { id: 'zero-depth', zIndex: 0, sourceOrder: 1 },
  ]).map(item => item.id), ['zero-depth', 'later', 'nan-depth'],
    'non-finite compositor depths use a stable zero-depth fallback');

  const virtualWindow = getTimelineVirtualWindow(1000, 2500, 250, 25, 4);
  assert.deepEqual(virtualWindow, { start: 96, end: 114, topSpacer: 2400, bottomSpacer: 22150 });
  assert.ok(virtualWindow.end - virtualWindow.start < 25, 'a 1,000-track timeline mounts only the visible window plus overscan');
  assert.deepEqual(getTimelineVirtualWindow(0, 0, 250), { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 });
  assert.deepEqual(getTimelineVirtualWindow(10, Number.NaN, Number.NaN), { start: 0, end: 8, topSpacer: 0, bottomSpacer: 50 });
  assert.deepEqual(getTimelineViewportState(2500, 250, 3000), { top: 2500, height: 250 });
  assert.deepEqual(getTimelineViewportState(2500, 1000, 3000), { top: 2000, height: 1000 },
    'a taller viewport clamps the stale scroll offset to the new maximum');
  assert.deepEqual(getTimelineViewportState(2500, 1000, 500), { top: 0, height: 1000 },
    'shrinking content cannot leave the virtual timeline beyond its final row');
  assert.deepEqual(getTimelineViewportState(Number.NaN, Number.NaN, Number.NaN), { top: 0, height: 0 });
  assert.deepEqual(getTimelineViewportState(-50, 300, 1000), { top: 0, height: 300 },
    'negative browser scroll offsets are normalized');
  assert.deepEqual(getTimelineViewportState(5000, 300, 1000), { top: 700, height: 300 },
    'overscrolled offsets are clamped to the last available row');
  const resizedWindow = getTimelineVirtualWindow(120, getTimelineViewportState(2500, 1000, 3000).top, 1000, 25, 4);
  assert.equal(resizedWindow.start, 76, 'virtualized rows follow the resized viewport scroll position');


  const cameraProject = createProject('Camera timeline mutation');
  const cameraSceneId = cameraProject.scenes[0].id;
  cameraProject.scenes[0].durationFrames = 120;
  cameraProject.scenes[0].camera = {
    x: 960, y: 540, zoom: 1, rotation: 0,
    keyframes: [
      { id: 'camera-a', frame: 1, x: 960, y: 540, zoom: 1, rotation: 0 },
      { id: 'camera-b', frame: 60, x: 1000, y: 560, zoom: 1.5, rotation: 20 },
      { id: 'camera-c', frame: 120, x: 1100, y: 600, zoom: 2, rotation: 40 },
    ],
  };
  const movedCamera = moveCameraKeyframe(cameraProject, cameraSceneId, 60, 72);
  assert.deepEqual(movedCamera.scenes[0].camera.keyframes.map(key => key.frame), [1, 72, 120]);
  assert.equal(movedCamera.scenes[0].camera.keyframes[1].id, 'camera-b');
  assert.equal(moveCameraKeyframe(movedCamera, cameraSceneId, 72, 120), movedCamera,
    'camera keyframe cannot overwrite an occupied frame');
  assert.equal(moveCameraKeyframe(movedCamera, cameraSceneId, 72, 121), movedCamera,
    'camera keyframe cannot move beyond scene duration');
  assert.equal(moveCameraKeyframe(movedCamera, cameraSceneId, 72, 72), movedCamera);


  // Large-scene evaluator regression: many vector tracks and character tracks
  // are evaluated deterministically over a representative 120-frame window.
  const objects = Array.from({ length: 5000 }, (_, index) => ({
    id: 'object-' + index, kind: 'rect', x: index % width, y: index % height,
    width: 12, height: 12, stroke: '#000', fill: '#fff', strokeWidth: 1, opacity: 1,
    keyframes: [
      { id: 'o-' + index + '-a', frame: 1, x: index % width, y: index % height, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
      { id: 'o-' + index + '-b', frame: 120, x: (index + 90) % width, y: (index + 45) % height, rotation: 90, scaleX: 1.2, scaleY: 0.8, opacity: 0.7 },
    ],
  }));
  const layer = { id: 'bulk', name: 'Bulk', visible: true, locked: false, opacity: 1, objects };
  const character = {
    id: 'actor-dna', name: 'Actor', description: '', palette: [], locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: { rootBoneId: 'root', bones: [{ id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 }] },
  };
  const characters = Array.from({ length: 100 }, (_, index) => ({
    id: 'instance-' + index, characterId: character.id, name: 'Actor ' + index,
    zIndex: index + 1,
    keyframes: [
      { id: 'c-' + index + '-a', frame: 1, x: index * 2, y: 500, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: 'c-' + index + '-b', frame: 120, x: index * 2 + 40, y: 520, rotation: 30, scaleX: 1, scaleY: 1 },
    ],
  }));
  const scene = {
    id: 'large-scene', name: 'Large scene', durationFrames: 120, background: '#fff',
    layers: [layer], characters,
  };
  const start = process.hrtime.bigint();
  let evaluated = 0;
  for (let frame = 1; frame <= 120; frame += 1) {
    const result = evaluateSceneFrame(scene, [character], frame, width, height);
    assert.equal(result.items.length, 101);
    assert.equal(result.items[0].kind, 'layer');
    assert.equal(result.items[0].objects.length, 5000);
    assert.equal(result.items.at(-1).kind, 'character');
    evaluated += result.items[0].objects.length;
  }
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(evaluated, 600000);
  assert.throws(() => evaluateSceneFrame({ ...scene, durationFrames: 0 }, [character], 99, width, height), /duration must be an integer/);
  assert.throws(() => evaluateSceneFrame({ ...scene, durationFrames: Number.NaN }, [character], 99, width, height), /duration must be an integer/);
  assert.throws(() => evaluateSceneFrame({ ...scene, durationFrames: 10_801 }, [character], 99, width, height), /duration must be an integer/);


  assert.ok(elapsedMs < 15000, `600,000 object evaluations should complete under the 15s CI budget (actual ${elapsedMs.toFixed(1)}ms)`);
  console.log(`PASS: camera/keyframe inversion, timeline bounds and 600,000 large-scene object evaluations (${elapsedMs.toFixed(1)}ms)`);
} finally {
  rmSync(out, { recursive: true, force: true });
}

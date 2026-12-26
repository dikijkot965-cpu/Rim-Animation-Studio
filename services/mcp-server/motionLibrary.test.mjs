import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMotionClipToProject, deleteMotionClip, saveMotionClip, validateMotionClip, animateTransformOnProject, cameraFollowOnProject, cameraMoveOnProject, generateCharacterCycleOnProject } from '../../src/animation/motionLibrary.mjs';
import { projectSchema } from '../../src/core/projectSchema.mjs';

const now = '2026-12-08T00:00:00.000Z';
function fixture() {
  return {
    format: 'rimanim', schemaVersion: 1, id: 'motion-project', name: 'Motion test',
    createdAt: now, updatedAt: now, settings: { width: 1920, height: 1080, fps: 24 },
    characters: [{
      id: 'character-kot', name: 'Кот', description: 'test', palette: ['#111111'],
      locked: true, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
      appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
      skeleton: { rootBoneId: 'root', bones: [
        { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -45, maxRotation: 45 },
      ] },
    }],
    motionLibrary: [],
    scenes: [{
      id: 'scene-1', name: 'Scene', durationFrames: 48, background: '#ffffff', layers: [],
      characters: [{
        id: 'instance-1', characterId: 'character-kot', name: 'Кот',
        keyframes: [
          { id: 'base-1', frame: 1, x: 100, y: 200, rotation: 0, scaleX: 1, scaleY: 1 },
          { id: 'base-4', frame: 4, x: 100, y: 200, rotation: 0, scaleX: 1, scaleY: 1 },
          { id: 'after-40', frame: 40, x: 200, y: 200, rotation: 0, scaleX: 1, scaleY: 1 },
        ],
        poseKeyframes: [
          { id: 'pose-before', frame: 1, pose: { root: 5 } },
          { id: 'pose-after', frame: 40, pose: { root: 10 } },
        ],
      }],
    }],
  };
}
const walkClip = () => ({
  id: 'walk-cycle', name: 'Walk cycle', description: 'Reusable 12-frame walk cycle',
  durationFrames: 12, loopable: true,
  transformKeyframes: [
    { id: 'walk-transform-1', frame: 1, dx: 0, dy: 0, rotation: 0, scaleX: 1, scaleY: 1 },
    { id: 'walk-transform-12', frame: 12, dx: 20, dy: 5, rotation: 15, scaleX: 1, scaleY: 1 },
  ],
  poseKeyframes: [
    { id: 'walk-pose-1', frame: 1, pose: { root: 0 } },
    { id: 'walk-pose-12', frame: 12, pose: { root: 15 }, easing: 'ease-in-out' },
  ],
});

test('motion clips validate bounded tracks and reject duplicate or out-of-range frames', () => {
  assert.equal(validateMotionClip(walkClip()).id, 'walk-cycle');
  const duplicate = walkClip();
  duplicate.transformKeyframes.push({ ...duplicate.transformKeyframes[0], id: 'duplicate-frame' });
  assert.throws(() => validateMotionClip(duplicate), /Duplicate motion transform frame/);
  const outside = walkClip();
  outside.poseKeyframes[1].frame = 13;
  assert.throws(() => validateMotionClip(outside), /exceeds clip duration/);
  const missingStart = walkClip();
  missingStart.transformKeyframes[0].frame = 2;
  assert.throws(() => validateMotionClip(missingStart), /must start at frame 1/);
});

test('motion clip is saved in project library and applied repeatedly without touching outside frames', () => {
  const original = fixture();
  const saved = saveMotionClip(original, walkClip());
  assert.equal(original.motionLibrary.length, 0, 'saving a clip is immutable');
  assert.equal(saved.motionLibrary.length, 1);
  assert.equal(projectSchema.safeParse(saved).success, true);

  const applied = applyMotionClipToProject(saved, 'scene-1', 'instance-1', 'walk-cycle', 5, { loopCount: 2 });
  const instance = applied.scenes[0].characters[0];
  assert.deepEqual(instance.keyframes.map(key => key.frame), [1, 4, 5, 16, 17, 28, 40]);
  assert.equal(instance.keyframes.find(key => key.frame === 5).x, 100);
  assert.equal(instance.keyframes.find(key => key.frame === 16).x, 120);
  assert.equal(instance.keyframes.find(key => key.frame === 17).x, 120);
  assert.equal(instance.keyframes.find(key => key.frame === 28).x, 140);
  assert.deepEqual(instance.poseKeyframes.map(key => key.frame), [1, 5, 16, 17, 28, 40]);
  assert.equal(instance.poseKeyframes.find(key => key.frame === 28).pose.root, 15);
  assert.equal(instance.poseKeyframes.find(key => key.frame === 40).pose.root, 10);
  assert.equal(projectSchema.safeParse(applied).success, true);
});

test('motion application rejects collisions unless replacement is explicit and preserves other tracks', () => {
  const saved = saveMotionClip(fixture(), walkClip());
  const first = applyMotionClipToProject(saved, 'scene-1', 'instance-1', 'walk-cycle', 5);
  assert.throws(() => applyMotionClipToProject(first, 'scene-1', 'instance-1', 'walk-cycle', 5), /already contains keyframes/);
  const replaced = applyMotionClipToProject(first, 'scene-1', 'instance-1', 'walk-cycle', 5, { replaceExisting: true });
  const instance = replaced.scenes[0].characters[0];
  assert.equal(instance.keyframes.filter(key => key.frame === 5).length, 1);
  assert.equal(instance.poseKeyframes.filter(key => key.frame === 5).length, 1);
  assert.ok(instance.keyframes.some(key => key.id === 'base-1'));
  assert.ok(instance.keyframes.some(key => key.id === 'after-40'));
});

test('motion application enforces skeleton compatibility, loopability and scene bounds', () => {
  const saved = saveMotionClip(fixture(), walkClip());
  const unknownBone = walkClip();
  unknownBone.id = 'bad-bone';
  unknownBone.name = 'Bad bone';
  unknownBone.poseKeyframes[0].pose = { missing: 10 };
  const withBad = saveMotionClip(saved, unknownBone);
  assert.throws(() => applyMotionClipToProject(withBad, 'scene-1', 'instance-1', 'bad-bone', 5), /unknown skeleton bone/);
  const oneShot = walkClip();
  oneShot.id = 'one-shot';
  oneShot.name = 'One shot';
  oneShot.loopable = false;
  const withOneShot = saveMotionClip(saved, oneShot);
  assert.throws(() => applyMotionClipToProject(withOneShot, 'scene-1', 'instance-1', 'one-shot', 5, { loopCount: 2 }), /not marked as loopable/);
  assert.throws(() => applyMotionClipToProject(saved, 'scene-1', 'instance-1', 'walk-cycle', 40), /scene duration/);
});

test('deleting a motion clip leaves already-applied animation intact', () => {
  const saved = saveMotionClip(fixture(), walkClip());
  const applied = applyMotionClipToProject(saved, 'scene-1', 'instance-1', 'walk-cycle', 5);
  const deleted = deleteMotionClip(applied, 'walk-cycle');
  assert.deepEqual(deleted.motionLibrary, []);
  assert.ok(deleted.scenes[0].characters[0].keyframes.some(key => key.frame === 5));
  assert.throws(() => deleteMotionClip(deleted, 'walk-cycle'), /not found/);
});

test('animateTransformOnProject creates a bounded deterministic transform block and protects existing ranges', () => {
  const original = fixture();
  const result = animateTransformOnProject(original, 'scene-1', 'instance-1', {
    startFrame: 5, durationFrames: 12,
    from: { x: 100, y: 200, rotation: 0, scaleX: 1, scaleY: 1 },
    to: { x: 220, y: 260, rotation: 90, scaleX: 1.5, scaleY: 1 },
    easing: 'ease-in-out',
  });
  assert.equal(original.scenes[0].characters[0].keyframes.length, 3, 'input project remains immutable');
  const keys = result.project.scenes[0].characters[0].keyframes;
  assert.deepEqual(keys.map(key => key.frame), [1, 4, 5, 17, 40]);
  assert.equal(keys.find(key => key.frame === 5).easing, 'ease-in-out');
  assert.equal(keys.find(key => key.frame === 17).x, 220);
  assert.equal(result.endFrame, 17);
  assert.equal(result.replacedKeyframes, 0);
  assert.throws(() => animateTransformOnProject(result.project, 'scene-1', 'instance-1', {
    startFrame: 5, durationFrames: 12,
    from: { x: 1, y: 1, rotation: 0, scaleX: 1, scaleY: 1 },
    to: { x: 2, y: 2, rotation: 0, scaleX: 1, scaleY: 1 },
  }), /already contains keyframes/);
  const replaced = animateTransformOnProject(result.project, 'scene-1', 'instance-1', {
    startFrame: 5, durationFrames: 12,
    from: { x: 1, y: 1, rotation: 0, scaleX: 1, scaleY: 1 },
    to: { x: 2, y: 2, rotation: 0, scaleX: 1, scaleY: 1 },
    replaceExisting: true,
  });
  assert.equal(replaced.replacedKeyframes, 2);
  assert.deepEqual(replaced.project.scenes[0].characters[0].keyframes.map(key => key.frame), [1, 4, 5, 17, 40]);
  assert.throws(() => animateTransformOnProject(original, 'scene-1', 'instance-1', {
    startFrame: 40, durationFrames: 9,
    from: { x: 1, y: 1, rotation: 0, scaleX: 1, scaleY: 1 },
    to: { x: 2, y: 2, rotation: 0, scaleX: 1, scaleY: 1 },
  }), /exceeds the target scene duration/);
  assert.throws(() => animateTransformOnProject(original, 'scene-1', 'instance-1', {
    startFrame: 5, durationFrames: 1,
    from: { x: NaN, y: 1, rotation: 0, scaleX: 1, scaleY: 1 },
    to: { x: 2, y: 2, rotation: 0, scaleX: 1, scaleY: 1 },
  }), /finite number/);
});

test('cameraFollowOnProject samples character transform boundaries, preserves outside keys and protects collisions', () => {
  const original = fixture();
  const followed = cameraFollowOnProject(original, 'scene-1', 'instance-1', { startFrame: 4, endFrame: 40, zoom: 1.5 });
  assert.equal(original.scenes[0].camera, undefined, 'input project remains immutable');
  const camera = followed.project.scenes[0].camera;
  assert.deepEqual(camera.keyframes.map(key => key.frame), [4, 40]);
  assert.equal(camera.keyframes[0].x, 100);
  assert.equal(camera.keyframes[1].x, 200);
  assert.equal(camera.keyframes[0].zoom, 1.5);
  assert.equal(followed.replacedKeyframes, 0);
  assert.throws(() => cameraFollowOnProject(followed.project, 'scene-1', 'instance-1', { startFrame: 4, endFrame: 40 }), /already contains keyframes/);
  const replaced = cameraFollowOnProject(followed.project, 'scene-1', 'instance-1', { startFrame: 4, endFrame: 40, replaceExisting: true });
  assert.equal(replaced.replacedKeyframes, 2);
  assert.deepEqual(replaced.project.scenes[0].camera.keyframes.map(key => key.frame), [4, 40]);
  assert.throws(() => cameraFollowOnProject(original, 'scene-1', 'instance-1', { startFrame: 40, endFrame: 49 }), /exceeds the target scene duration/);
});


test('cameraMoveOnProject authors pan, dolly and orbit moves with collision safety and immutable input', () => {
  const original = fixture();
  const pan = cameraMoveOnProject(original, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'pan', amount: 120 });
  assert.equal(original.scenes[0].camera, undefined, 'input project remains immutable');
  assert.equal(pan.from.x, 960);
  assert.equal(pan.to.x, 1080);
  assert.deepEqual(pan.keyframes.map(key => key.frame), [5, 17]);
  assert.throws(() => cameraMoveOnProject(pan.project, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'pan', amount: 20 }), /already contains keyframes/);
  const easedProject = fixture();
  easedProject.scenes[0].camera = { x: 960, y: 540, zoom: 1, rotation: 0, keyframes: [
    { id: 'camera-a', frame: 1, x: 0, y: 0, zoom: 1, rotation: 0, easing: 'ease-in' },
    { id: 'camera-b', frame: 21, x: 100, y: 0, zoom: 1, rotation: 0 },
  ] };
  const easedMove = cameraMoveOnProject(easedProject, 'scene-1', { startFrame: 11, endFrame: 17, moveType: 'pan', amount: 10 });
  assert.equal(easedMove.from.x, 25, 'camera move start state respects the preceding keyframe easing');
  const bezierProject = fixture();
  bezierProject.scenes[0].camera = { x: 960, y: 540, zoom: 1, rotation: 0, keyframes: [
    { id: 'bezier-a', frame: 1, x: 0, y: 0, zoom: 1, rotation: 0, easing: 'cubic-bezier(0.42, 0, 1, 1)' },
    { id: 'bezier-b', frame: 21, x: 100, y: 0, zoom: 1, rotation: 0 },
  ] };
  const bezierMove = cameraMoveOnProject(bezierProject, 'scene-1', { startFrame: 11, endFrame: 17, moveType: 'pan', amount: 10 });
  assert.ok(bezierMove.from.x > 25 && bezierMove.from.x < 50, 'camera move start state evaluates cubic-bezier camera easing');
  const dolly = cameraMoveOnProject(original, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'dolly', amount: 1.5 });
  assert.equal(dolly.to.zoom, 1.5);
  const orbit = cameraMoveOnProject(original, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'orbit', amount: 90, focusX: 0, focusY: 0 });
  assert.ok(Math.abs(orbit.to.x + 540) < 1e-8);
  assert.ok(Math.abs(orbit.to.y - 960) < 1e-8);
  assert.equal(orbit.to.rotation, 90);
  const replaced = cameraMoveOnProject(pan.project, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'tilt', amount: 45, replaceExisting: true });
  assert.equal(replaced.replacedKeyframes, 2);
  assert.deepEqual(replaced.project.scenes[0].camera.keyframes.map(key => key.frame), [5, 17]);
  assert.throws(() => cameraMoveOnProject(original, 'scene-1', { startFrame: 40, endFrame: 49, moveType: 'pan', amount: 10 }), /exceeds the target scene duration/);
  assert.throws(() => cameraMoveOnProject(original, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'dolly', amount: 0 }), /outside supported bounds/);
  assert.throws(() => cameraMoveOnProject(original, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'orbit', amount: 270, focusX: 0, focusY: 0 }), /outside supported bounds/);
  assert.throws(() => cameraMoveOnProject(original, 'scene-1', { startFrame: 5, endFrame: 17, moveType: 'orbit', amount: 30 }), /focusX/);
});


test('procedural walk/run/idle cycles create bounded transform and pose keys deterministically', () => {
  const original = fixture();
  const result = generateCharacterCycleOnProject(original, 'scene-1', 'instance-1', {
    startFrame: 5, durationFrames: 24, cycleType: 'walk', speed: 1, stride: 40,
    bodyBob: 4, armSwing: 20, kneeBend: 30, sampleCount: 12, boneIds: { leftHip: 'root' },
  });
  assert.equal(original.scenes[0].characters[0].keyframes.length, 3, 'cycle generation is immutable');
  assert.equal(result.keyframes.length, 13);
  assert.equal(result.keyframes[0].frame, 5);
  assert.equal(result.keyframes.at(-1).frame, 29);
  assert.ok(Math.abs(result.keyframes.at(-1).x - result.keyframes[0].x - 40) < 1e-8);
  assert.equal(result.poseKeyframes.length, 13);
  assert.ok(result.poseKeyframes.some(key => key.pose.root > 10));
  assert.equal(projectSchema.safeParse(result.project).success, true);
  assert.throws(() => generateCharacterCycleOnProject(result.project, 'scene-1', 'instance-1', {
    startFrame: 5, durationFrames: 24, cycleType: 'walk', boneIds: { leftHip: 'missing' },
  }), /unknown bone/);
  assert.throws(() => generateCharacterCycleOnProject(result.project, 'scene-1', 'instance-1', {
    startFrame: 5, durationFrames: 24, cycleType: 'walk', boneIds: { leftHip: 'root' },
  }), /already contains/);
});

import { motionClipSchema, projectSchema } from '../core/projectSchema.mjs';

const easing = (progress, mode = 'linear') => {
  const t = Math.max(0, Math.min(1, progress));
  if (mode === 'ease-in') return t * t;
  if (mode === 'ease-out') return 1 - (1 - t) * (1 - t);
  if (mode === 'ease-in-out') return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
  return t;
};
const createId = () => globalThis.crypto?.randomUUID?.() ?? 'motion-' + Date.now() + '-' + Math.random().toString(16).slice(2);
const assertFinite = (value, label, min, max) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside supported bounds');
  return value;
};
const validateProject = project => {
  const parsed = projectSchema.safeParse(project);
  if (!parsed.success) throw new Error('Motion project validation failed: ' + parsed.error.issues.slice(0, 6).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  return parsed.data;
};

export function validateMotionClip(value) {
  const parsed = motionClipSchema.safeParse(value);
  if (!parsed.success) throw new Error('Motion clip validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  return { ...parsed.data, name: parsed.data.name.trim() };
}

export function saveMotionClip(project, value) {
  const current = validateProject(project);
  const clip = validateMotionClip(value);
  const library = current.motionLibrary ?? [];
  const existingIndex = library.findIndex(item => item.id === clip.id);
  const nextLibrary = existingIndex < 0
    ? [...library, clip]
    : library.map((item, index) => index === existingIndex ? clip : item);
  return validateProject({ ...current, updatedAt: new Date().toISOString(), motionLibrary: nextLibrary });
}

export function deleteMotionClip(project, clipId) {
  const current = validateProject(project);
  const library = current.motionLibrary ?? [];
  if (!library.some(item => item.id === clipId)) throw new Error('Motion clip not found');
  return validateProject({ ...current, updatedAt: new Date().toISOString(), motionLibrary: library.filter(item => item.id !== clipId) });
}

function evaluateTransform(keys, frame, fallback) {
  if (!keys?.length) return fallback;
  const ordered = [...keys].sort((a, b) => a.frame - b.frame);
  const safe = key => ({ x: key.x, y: key.y, rotation: key.rotation, scaleX: key.scaleX, scaleY: key.scaleY });
  if (frame <= ordered[0].frame) return safe(ordered[0]);
  const last = ordered[ordered.length - 1];
  if (frame >= last.frame) return safe(last);
  const rightIndex = ordered.findIndex(key => key.frame >= frame);
  const a = ordered[rightIndex - 1];
  const b = ordered[rightIndex];
  const progress = (frame - a.frame) / (b.frame - a.frame);
    const bezier = /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(a.easing ?? '');
    let t = easing(progress, a.easing ?? 'linear');
    if (bezier) {
      const [x1, y1, x2, y2] = bezier.slice(1).map(Number);
      const sample = (p1, p2, value) => 3 * (1 - value) ** 2 * value * p1 + 3 * (1 - value) * value ** 2 * p2 + value ** 3;
      let low = 0, high = 1;
      for (let iteration = 0; iteration < 24; iteration += 1) {
        const middle = (low + high) / 2;
        if (sample(x1, x2, middle) < progress) low = middle;
        else high = middle;
      }
      t = sample(y1, y2, (low + high) / 2);
    }
  let rotationDelta = (b.rotation - a.rotation) % 360;
  if (rotationDelta > 180) rotationDelta -= 360;
  if (rotationDelta < -180) rotationDelta += 360;
  const lerp = (x, y) => x + (y - x) * t;
  return {
    x: lerp(a.x, b.x), y: lerp(a.y, b.y),
    rotation: a.rotation + rotationDelta * t,
    scaleX: lerp(a.scaleX, b.scaleX), scaleY: lerp(a.scaleY, b.scaleY),
  };
}

export function applyMotionClipToProject(project, sceneId, instanceId, clipId, startFrame, options = {}) {
  const current = validateProject(project);
  const clip = (current.motionLibrary ?? []).find(item => item.id === clipId);
  if (!clip) throw new Error('Motion clip not found');
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Motion start frame must be an integer from 1 to 10,800');
  const loopCount = options.loopCount ?? 1;
  if (!Number.isInteger(loopCount) || loopCount < 1 || loopCount > 100) throw new Error('Motion loop count must be an integer from 1 to 100');
  if (loopCount > 1 && !clip.loopable) throw new Error('This motion clip is not marked as loopable');
  const replaceExisting = options.replaceExisting === true;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  const instance = scene.characters.find(item => item.id === instanceId);
  if (!instance) throw new Error('Character instance not found in the target scene');
  const character = current.characters.find(item => item.id === instance.characterId);
  if (!character) throw new Error('Character DNA not found for the target instance');
  const endFrame = startFrame + clip.durationFrames * loopCount - 1;
  if (endFrame > scene.durationFrames) throw new Error('Motion clip exceeds the target scene duration');

  const poseTrack = clip.poseKeyframes;
  const transformTrack = clip.transformKeyframes;
  if (poseTrack.length && !character.skeleton) throw new Error('Pose motion requires a Character DNA skeleton');
  if (poseTrack.length) {
    const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
    for (const key of poseTrack) for (const [boneId, angle] of Object.entries(key.pose)) {
      const bone = bones.get(boneId);
      if (!bone) throw new Error('Motion clip references unknown skeleton bone: ' + boneId);
      if (angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Motion pose exceeds joint limits for bone: ' + boneId);
    }
  }

  const existingTransform = instance.keyframes ?? [];
  const existingPose = instance.poseKeyframes ?? [];
  const inRange = key => key.frame >= startFrame && key.frame <= endFrame;
  if (transformTrack.length && !replaceExisting && existingTransform.some(inRange)) throw new Error('Character transform track already contains keyframes in the requested motion range');
  if (poseTrack.length && !replaceExisting && existingPose.some(inRange)) throw new Error('Character pose track already contains keyframes in the requested motion range');

  const baselineFrame = startFrame === 1 ? 1 : startFrame - 1;
  const baseline = evaluateTransform(existingTransform, baselineFrame, {
    x: current.settings.width / 2, y: current.settings.height / 2, rotation: 0, scaleX: 1, scaleY: 1,
  });
  const nextTransform = transformTrack.length
    ? existingTransform.filter(key => !inRange(key))
    : existingTransform.slice();
  const nextPose = poseTrack.length
    ? existingPose.filter(key => !inRange(key))
    : existingPose.slice();

  if (transformTrack.length && nextTransform.length + transformTrack.length * loopCount > 1000) throw new Error('Applied transform track would exceed the 1,000-keyframe limit');
  if (poseTrack.length && nextPose.length + poseTrack.length * loopCount > 1000) throw new Error('Applied pose track would exceed the 1,000-keyframe limit');

  if (transformTrack.length) {
    const ordered = [...transformTrack].sort((a, b) => a.frame - b.frame);
    const loopEnd = ordered[ordered.length - 1];
    for (let loop = 0; loop < loopCount; loop += 1) {
      const originX = baseline.x + loop * loopEnd.dx;
      const originY = baseline.y + loop * loopEnd.dy;
      const originRotation = baseline.rotation + loop * loopEnd.rotation;
      const originScaleX = baseline.scaleX * Math.pow(loopEnd.scaleX, loop);
      const originScaleY = baseline.scaleY * Math.pow(loopEnd.scaleY, loop);
      for (const key of ordered) {
        nextTransform.push({
          id: createId(), frame: startFrame + loop * clip.durationFrames + key.frame - 1,
          x: assertFinite(originX + key.dx, 'Motion x', -100000, 100000),
          y: assertFinite(originY + key.dy, 'Motion y', -100000, 100000),
          rotation: assertFinite(originRotation + key.rotation, 'Motion rotation', -360000, 360000),
          scaleX: assertFinite(originScaleX * key.scaleX, 'Motion scaleX', 0.01, 100),
          scaleY: assertFinite(originScaleY * key.scaleY, 'Motion scaleY', 0.01, 100),
          ...(key.easing ? { easing: key.easing } : {}),
        });
      }
    }
  }

  if (poseTrack.length) {
    const ordered = [...poseTrack].sort((a, b) => a.frame - b.frame);
    for (let loop = 0; loop < loopCount; loop += 1) {
      for (const key of ordered) {
        nextPose.push({
          id: createId(), frame: startFrame + loop * clip.durationFrames + key.frame - 1,
          pose: { ...key.pose }, ...(key.easing ? { easing: key.easing } : {}),
        });
      }
    }
  }

  instance.keyframes = nextTransform.sort((a, b) => a.frame - b.frame);
  if (poseTrack.length) instance.poseKeyframes = nextPose.sort((a, b) => a.frame - b.frame);
  return validateProject({ ...current, updatedAt: new Date().toISOString() });
}

/**
 * Author a sampled pose transition from two named Character DNA poses.
 * Frames are one-based; the inclusive segment ends at startFrame + durationFrames.
 * Sampling uses the shortest angular path and clamps every sample to joint limits.
 */
export function animatePoseClipOnProject(project, sceneId, instanceId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Pose clip options must be an object');
  const { characterId, fromPoseName, toPoseName, startFrame, durationFrames } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Pose clip startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(durationFrames) || durationFrames < 1 || durationFrames > 10800) throw new Error('Pose clip durationFrames must be an integer from 1 to 10,800');
  const endFrame = startFrame + durationFrames;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Pose clip end frame exceeds the target scene duration');
  const instance = scene.characters.find(item => item.id === instanceId);
  if (!instance) throw new Error('Character instance not found in the target scene');
  if (instance.characterId !== characterId) throw new Error('Target instance does not use the requested Character DNA');
  const character = current.characters.find(item => item.id === characterId);
  if (!character?.skeleton?.bones?.length) throw new Error('Character DNA has no skeleton rig');
  const findPose = name => {
    if (typeof name !== 'string' || !name.trim()) throw new Error('Pose names must be non-empty strings');
    return (character.poseLibrary ?? []).find(item => item.name.toLocaleLowerCase('en-US') === name.trim().toLocaleLowerCase('en-US'));
  };
  const from = findPose(fromPoseName), to = findPose(toPoseName);
  if (!from) throw new Error('Source named pose not found: ' + fromPoseName);
  if (!to) throw new Error('Destination named pose not found: ' + toPoseName);
  const bones = character.skeleton.bones;
  const byId = new Map(bones.map(bone => [bone.id, bone]));
  const normalize = (record, label) => {
    for (const id of Object.keys(record.pose ?? {})) if (!byId.has(id)) throw new Error(label + ' pose references unknown bone: ' + id);
    return Object.fromEntries(bones.map(bone => {
      const angle = record.pose?.[bone.id] ?? bone.rotation;
      if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) {
        throw new Error(label + ' pose exceeds joint limits for bone: ' + bone.id);
      }
      return [bone.id, angle];
    }));
  };
  const fromPose = normalize(from, 'Source'), toPose = normalize(to, 'Destination');
  const easingMode = options.easing ?? 'linear';
  if (!['linear','ease-in','ease-out','ease-in-out'].includes(easingMode)) throw new Error('Unsupported pose clip easing');
  const sampleCount = options.sampleCount ?? Math.min(durationFrames, 24);
  if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 999 || sampleCount > durationFrames) {
    throw new Error('sampleCount must be an integer from 1 to min(durationFrames, 999)');
  }
  const existing = instance.poseKeyframes ?? [];
  const inRange = key => key.frame >= startFrame && key.frame <= endFrame;
  const collisions = existing.filter(inRange);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Character pose track already contains keyframes in the requested pose clip range; set replaceExisting=true to replace them');
  const retained = existing.filter(key => !inRange(key));
  if (retained.length + sampleCount + 1 > 1000) throw new Error('Pose clip would exceed the 1,000-keyframe limit');
  const easeProgress = value => {
    if (easingMode === 'ease-in') return value * value;
    if (easingMode === 'ease-out') return 1 - (1 - value) * (1 - value);
    if (easingMode === 'ease-in-out') return value < .5 ? 2 * value * value : 1 - ((-2 * value + 2) ** 2) / 2;
    return value;
  };
  const keyframes = [];
  for (let index = 0; index <= sampleCount; index += 1) {
    const linear = index / sampleCount, t = easeProgress(linear);
    const frame = startFrame + Math.round(linear * durationFrames);
    const pose = {};
    for (const bone of bones) {
      const a = fromPose[bone.id], b = toPose[bone.id];
      const delta = ((b - a + 540) % 360) - 180;
      pose[bone.id] = Math.max(bone.minRotation, Math.min(bone.maxRotation, a + delta * t));
    }
    keyframes.push({ id: createId(), frame, pose, ...(index < sampleCount ? { easing: 'linear' } : {}) });
  }
  if (new Set(keyframes.map(key => key.frame)).size !== keyframes.length) throw new Error('Pose clip sampling produced duplicate frame positions');
  instance.poseKeyframes = [...retained, ...keyframes].sort((a,b) => a.frame - b.frame);
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, instanceId, characterId, fromPoseName: from.name, toPoseName: to.name,
    startFrame, endFrame, durationFrames, easing: easingMode, sampleCount, keyframes, replacedKeyframes: collisions.length };
}

/**
 * Create a deterministic two-key transform block for one character instance.
 * Frames are one-based; durationFrames is the distance from the start key to
 * the end key, so a duration of 24 occupies [startFrame, startFrame + 24].
 */
export function animateTransformOnProject(project, sceneId, instanceId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Transform animation options must be an object');
  const { startFrame, durationFrames, from, to } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Transform startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(durationFrames) || durationFrames < 1 || durationFrames > 10800) throw new Error('Transform durationFrames must be an integer from 1 to 10,800');
  const endFrame = startFrame + durationFrames;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Transform animation end frame exceeds the target scene duration');
  const instance = scene.characters.find(item => item.id === instanceId);
  if (!instance) throw new Error('Character instance not found in the target scene');
  if (!current.characters.some(item => item.id === instance.characterId)) throw new Error('Character DNA not found for the target instance');
  const easingModes = ['linear', 'ease-in', 'ease-out', 'ease-in-out'];
  const easingMode = options.easing ?? 'linear';
  if (!easingModes.includes(easingMode)) throw new Error('Unsupported transform easing; use linear, ease-in, ease-out or ease-in-out');
  const normalize = (value, label) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + ' must be a transform object');
    const allowed = ['x', 'y', 'rotation', 'scaleX', 'scaleY'];
    for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(label + ' contains unsupported field: ' + key);
    for (const key of allowed) if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) throw new Error(label + '.' + key + ' must be a finite number');
    return {
      x: assertFinite(value.x, label + '.x', -100000, 100000),
      y: assertFinite(value.y, label + '.y', -100000, 100000),
      rotation: assertFinite(value.rotation, label + '.rotation', -360000, 360000),
      scaleX: assertFinite(value.scaleX, label + '.scaleX', -100, 100),
      scaleY: assertFinite(value.scaleY, label + '.scaleY', -100, 100),
    };
  };
  const fromTransform = normalize(from, 'from');
  const toTransform = normalize(to, 'to');
  const existing = instance.keyframes ?? [];
  const inRange = key => key.frame >= startFrame && key.frame <= endFrame;
  const collisions = existing.filter(inRange);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Character transform track already contains keyframes in the requested animation range; set replaceExisting=true to replace them');
  const retained = existing.filter(key => !inRange(key));
  if (retained.length + 2 > 1000) throw new Error('Animated transform track would exceed the 1,000-keyframe limit');
  const startKey = { id: createId(), frame: startFrame, ...fromTransform, easing: easingMode };
  const endKey = { id: createId(), frame: endFrame, ...toTransform };
  instance.keyframes = [...retained, startKey, endKey].sort((a, b) => a.frame - b.frame);
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, instanceId, startFrame, endFrame, durationFrames, easing: easingMode, keyframes: [startKey, endKey], replacedKeyframes: collisions.length };
}

/**
 * Build a camera track that follows one character at transform-key boundaries.
 */
export function cameraFollowOnProject(project, sceneId, instanceId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Camera follow options must be an object');
  const { startFrame, endFrame } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Camera follow startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(endFrame) || endFrame <= startFrame || endFrame > 10800) throw new Error('Camera follow endFrame must be an integer greater than startFrame and no greater than 10,800');
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Camera follow endFrame exceeds the target scene duration');
  const instanceIndex = scene.characters.findIndex(item => item.id === instanceId);
  if (instanceIndex < 0) throw new Error('Character instance not found in the target scene');
  if (!current.characters.some(item => item.id === scene.characters[instanceIndex].characterId)) throw new Error('Character DNA not found for the target instance');
  const instance = scene.characters[instanceIndex];
  const camera = scene.camera ?? { x: current.settings.width / 2, y: current.settings.height / 2, zoom: 1, rotation: 0 };
  const zoom = assertFinite(options.zoom ?? camera.zoom ?? 1, 'Camera follow zoom', 0.1, 8);
  const rotation = assertFinite(options.rotation ?? camera.rotation ?? 0, 'Camera follow rotation', -360, 360);
  const easingModes = ['linear', 'ease-in', 'ease-out', 'ease-in-out'];
  if (options.easing !== undefined && !easingModes.includes(options.easing)) throw new Error('Unsupported camera follow easing');
  const sourceKeys = [...(instance.keyframes ?? [])].sort((a, b) => a.frame - b.frame);
  const sampleFrames = [...new Set([startFrame, ...sourceKeys.filter(key => key.frame > startFrame && key.frame < endFrame).map(key => key.frame), endFrame])].sort((a, b) => a - b);
  if (sampleFrames.length > 1000) throw new Error('Camera follow would create more than 1,000 keyframes');
  const fallback = { x: current.settings.width * (0.32 + instanceIndex * 0.24), y: current.settings.height * 0.72, rotation: 0, scaleX: 1, scaleY: 1 };
  const inRange = key => key.frame >= startFrame && key.frame <= endFrame;
  const existing = camera.keyframes ?? [];
  const collisions = existing.filter(inRange);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Camera track already contains keyframes in the requested follow range; set replaceExisting=true to replace them');
  const retained = existing.filter(key => !inRange(key));
  if (retained.length + sampleFrames.length > 1000) throw new Error('Camera track would exceed the 1,000-keyframe limit');
  const cameraKeys = sampleFrames.map(frame => {
    const transform = evaluateTransform(sourceKeys, frame, fallback);
    const source = [...sourceKeys].reverse().find(key => key.frame <= frame);
    return { id: createId(), frame, x: transform.x, y: transform.y, zoom, rotation, easing: options.easing ?? source?.easing ?? 'linear' };
  });
  scene.camera = { ...camera, keyframes: [...retained, ...cameraKeys].sort((a, b) => a.frame - b.frame) };
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, instanceId, startFrame, endFrame, keyframes: cameraKeys, replacedKeyframes: collisions.length };
}




/** Author a bounded pan, tilt, dolly, roll or 2D orbit camera move. */
export function cameraMoveOnProject(project, sceneId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Camera move options must be an object');
  const { startFrame, endFrame, moveType } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Camera move startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(endFrame) || endFrame <= startFrame || endFrame > 10800) throw new Error('Camera move endFrame must be greater than startFrame and no greater than 10,800');
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Camera move endFrame exceeds the target scene duration');
  const modes = ['pan', 'tilt', 'dolly', 'roll', 'orbit'];
  if (!modes.includes(moveType)) throw new Error('Camera moveType must be pan, tilt, dolly, roll or orbit');
  const amount = assertFinite(options.amount, 'Camera move amount', moveType === 'dolly' ? 0.1 : ['orbit', 'roll'].includes(moveType) ? -180 : -100000, moveType === 'dolly' ? 8 : ['orbit', 'roll'].includes(moveType) ? 180 : 100000);
  if (moveType === 'dolly' && amount <= 0) throw new Error('Dolly multiplier must be greater than zero');
  const easingMode = options.easing ?? 'ease-in-out';
  if (!['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(easingMode)) throw new Error('Unsupported camera move easing');
  const camera = scene.camera ?? { x: current.settings.width / 2, y: current.settings.height / 2, zoom: 1, rotation: 0 };
  const existing = camera.keyframes ?? [];
  if (new Set(existing.map(key => key.frame)).size !== existing.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
  const ordered = [...existing].sort((a, b) => a.frame - b.frame);
  const evaluate = frame => {
    const base = { x: camera.x, y: camera.y, zoom: camera.zoom, rotation: camera.rotation };
    if (!ordered.length) return base;
    const safe = key => ({ x: key.x, y: key.y, zoom: key.zoom, rotation: key.rotation });
    if (frame <= ordered[0].frame) return safe(ordered[0]);
    if (frame >= ordered.at(-1).frame) return safe(ordered.at(-1));
    const rightIndex = ordered.findIndex(key => key.frame >= frame);
    const a = ordered[rightIndex - 1], b = ordered[rightIndex];
    const progress = (frame - a.frame) / (b.frame - a.frame);
    const bezier = /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(a.easing ?? '');
    let t = easing(progress, a.easing ?? 'linear');
    if (bezier) {
      const [x1, y1, x2, y2] = bezier.slice(1).map(Number);
      const sample = (p1, p2, value) => 3 * (1 - value) ** 2 * value * p1 + 3 * (1 - value) * value ** 2 * p2 + value ** 3;
      let low = 0, high = 1;
      for (let iteration = 0; iteration < 24; iteration += 1) {
        const middle = (low + high) / 2;
        if (sample(x1, x2, middle) < progress) low = middle;
        else high = middle;
      }
      t = sample(y1, y2, (low + high) / 2);
    }
    let delta = (b.rotation - a.rotation) % 360;
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t,
      zoom: a.zoom + (b.zoom - a.zoom) * t, rotation: a.rotation + delta * t };
  };
  const from = evaluate(startFrame);
  let to = { ...from };
  if (moveType === 'pan') to.x += amount;
  if (moveType === 'tilt') to.y += amount;
  if (moveType === 'dolly') to.zoom *= amount;
  if (moveType === 'roll') to.rotation += amount;
  if (moveType === 'orbit') {
    const focusX = assertFinite(options.focusX, 'Camera orbit focusX', -100000, 100000);
    const focusY = assertFinite(options.focusY, 'Camera orbit focusY', -100000, 100000);
    const radians = amount * Math.PI / 180, cosine = Math.cos(radians), sine = Math.sin(radians);
    const dx = from.x - focusX, dy = from.y - focusY;
    to.x = focusX + dx * cosine - dy * sine;
    to.y = focusY + dx * sine + dy * cosine;
    to.rotation += amount;
  }
  to.x = assertFinite(to.x, 'Camera move end x', -100000, 100000);
  to.y = assertFinite(to.y, 'Camera move end y', -100000, 100000);
  to.zoom = assertFinite(to.zoom, 'Camera move end zoom', 0.1, 8);
  to.rotation = ((to.rotation + 180) % 360 + 360) % 360 - 180;
  to.rotation = assertFinite(to.rotation, 'Camera move end rotation', -360, 360);
  const collisions = existing.filter(key => key.frame >= startFrame && key.frame <= endFrame);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Camera track already contains keyframes in the requested move range; set replaceExisting=true to replace them');
  const retained = existing.filter(key => key.frame < startFrame || key.frame > endFrame);
  if (retained.length + 2 > 1000) throw new Error('Camera move would exceed the 1,000-keyframe limit');
  const keyframes = [
    { id: createId(), frame: startFrame, ...from, easing: easingMode },
    { id: createId(), frame: endFrame, ...to },
  ];
  scene.camera = { ...camera, keyframes: [...retained, ...keyframes].sort((a, b) => a.frame - b.frame) };
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, moveType, amount, startFrame, endFrame, keyframes, from, to, replacedKeyframes: collisions.length };
}



/**
 * Generate deterministic, damped handheld camera shake on a bounded frame range.
 * The authored keys are additive to the pre-existing camera track and return to
 * the unshaken camera solution at both boundaries.
 */
export function cameraShakeOnProject(project, sceneId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Camera shake options must be an object');
  const { startFrame, durationFrames } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Camera shake startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(durationFrames) || durationFrames < 2 || durationFrames > 10800) throw new Error('Camera shake durationFrames must be an integer from 2 to 10,800');
  const endFrame = startFrame + durationFrames;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Camera shake end frame exceeds the target scene duration');

  const amplitude = assertFinite(options.amplitude ?? 8, 'Camera shake amplitude', 0, 1000);
  const rotationAmplitude = assertFinite(options.rotationAmplitude ?? 0.8, 'Camera shake rotationAmplitude', 0, 30);
  const frequency = assertFinite(options.frequency ?? 4.5, 'Camera shake frequency', 0.1, Math.min(30, current.settings.fps / 2));
  const decay = assertFinite(options.decay ?? 1.5, 'Camera shake decay', 0, 8);
  const sampleCount = options.sampleCount ?? Math.min(48, durationFrames);
  if (!Number.isInteger(sampleCount) || sampleCount < 2 || sampleCount > 999 || sampleCount > durationFrames) {
    throw new Error('Camera shake sampleCount must be an integer from 2 to min(999, durationFrames)');
  }

  const camera = scene.camera ?? { x: current.settings.width / 2, y: current.settings.height / 2, zoom: 1, rotation: 0 };
  const existing = camera.keyframes ?? [];
  if (!Array.isArray(existing) || existing.length > 1000 || new Set(existing.map(key => key.frame)).size !== existing.length) {
    throw new Error('Existing camera keyframes must be unique and bounded');
  }
  const ordered = [...existing].sort((a, b) => a.frame - b.frame);
  const readKey = key => ({
    x: assertFinite(key.x, 'Camera x', -100000, 100000),
    y: assertFinite(key.y, 'Camera y', -100000, 100000),
    zoom: assertFinite(key.zoom, 'Camera zoom', 0.1, 8),
    rotation: assertFinite(key.rotation, 'Camera rotation', -360, 360),
  });
  const base = {
    x: assertFinite(camera.x ?? current.settings.width / 2, 'Camera x', -100000, 100000),
    y: assertFinite(camera.y ?? current.settings.height / 2, 'Camera y', -100000, 100000),
    zoom: assertFinite(camera.zoom ?? 1, 'Camera zoom', 0.1, 8),
    rotation: assertFinite(camera.rotation ?? 0, 'Camera rotation', -360, 360),
  };
  const evaluateBase = frame => {
    if (!ordered.length) return { ...base };
    if (frame <= ordered[0].frame) return readKey(ordered[0]);
    if (frame >= ordered.at(-1).frame) return readKey(ordered.at(-1));
    const rightIndex = ordered.findIndex(key => key.frame >= frame);
    const left = ordered[rightIndex - 1], right = ordered[rightIndex];
    const raw = (frame - left.frame) / (right.frame - left.frame);
    const mode = left.easing ?? 'linear';
    let t = easing(raw, mode);
    const bezier = new RegExp('^cubic-bezier[(]([^,]+),([^,]+),([^,]+),([^)]+)[)]').exec(mode);
    if (bezier) {
      const [x1, y1, x2, y2] = bezier.slice(1).map(Number);
      const sample = (p1, p2, value) => 3 * (1 - value) ** 2 * value * p1 + 3 * (1 - value) * value ** 2 * p2 + value ** 3;
      let low = 0, high = 1;
      for (let iteration = 0; iteration < 24; iteration += 1) {
        const middle = (low + high) / 2;
        if (sample(x1, x2, middle) < raw) low = middle;
        else high = middle;
      }
      t = sample(y1, y2, (low + high) / 2);
    }
    const a = readKey(left), b = readKey(right);
    let delta = (b.rotation - a.rotation) % 360;
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    return {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      zoom: a.zoom + (b.zoom - a.zoom) * t,
      rotation: a.rotation + delta * t,
    };
  };

  const collisions = existing.filter(key => key.frame >= startFrame && key.frame <= endFrame);
  if (collisions.length && options.replaceExisting !== true) {
    throw new Error('Camera track already contains keyframes in the requested shake range; set replaceExisting=true to replace them');
  }
  const retained = existing.filter(key => key.frame < startFrame || key.frame > endFrame);
  if (retained.length + sampleCount + 1 > 1000) throw new Error('Camera shake would exceed the 1,000-keyframe limit');
  const fps = current.settings.fps;
  const keyframes = [];
  for (let index = 0; index <= sampleCount; index += 1) {
    const progress = index / sampleCount;
    const frame = startFrame + Math.round(progress * durationFrames);
    const elapsedSeconds = (frame - startFrame) / fps;
    const phase = Math.PI * 2 * frequency * elapsedSeconds;
    const envelope = Math.sin(Math.PI * progress) * Math.exp(-decay * progress);
    const xNoise = (Math.sin(phase) + 0.3 * Math.sin(phase * 1.73 + 1.1)) / 1.3;
    const yNoise = (Math.cos(phase * 0.91 + 0.7) + 0.25 * Math.cos(phase * 2.13)) / 1.25;
    const rotationNoise = Math.sin(phase * 0.73 + 0.4);
    const cameraAtFrame = evaluateBase(frame);
    keyframes.push({
      id: createId(), frame,
      x: assertFinite(cameraAtFrame.x + amplitude * envelope * xNoise, 'Generated camera shake x', -100000, 100000),
      y: assertFinite(cameraAtFrame.y + amplitude * envelope * yNoise, 'Generated camera shake y', -100000, 100000),
      zoom: cameraAtFrame.zoom,
      rotation: assertFinite(((cameraAtFrame.rotation + rotationAmplitude * envelope * rotationNoise + 180) % 360 + 360) % 360 - 180, 'Generated camera shake rotation', -360, 360),
      ...(index < sampleCount ? { easing: 'linear' } : {}),
    });
  }
  if (new Set(keyframes.map(key => key.frame)).size !== keyframes.length) throw new Error('Camera shake sampling produced duplicate frame positions');
  scene.camera = { ...camera, keyframes: [...retained, ...keyframes].sort((a, b) => a.frame - b.frame) };
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return {
    project: updated, sceneId, startFrame, endFrame, durationFrames,
    amplitude, rotationAmplitude, frequency, decay, sampleCount,
    keyframes, replacedKeyframes: collisions.length,
  };
}

/** Frame one or more characters with a deterministic cinematic shot preset. */
export function cameraShotOnProject(project, sceneId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Camera shot options must be an object');
  const { startFrame, endFrame, targetInstanceIds } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Camera shot startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(endFrame) || endFrame <= startFrame || endFrame > 10800) throw new Error('Camera shot endFrame must be an integer greater than startFrame and no greater than 10,800');
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Camera shot endFrame exceeds the target scene duration');
  if (!Array.isArray(targetInstanceIds) || targetInstanceIds.length < 1 || targetInstanceIds.length > 8 || new Set(targetInstanceIds).size !== targetInstanceIds.length) throw new Error('Camera shot requires 1 to 8 unique target instance IDs');
  const targets = targetInstanceIds.map(id => {
    const index = scene.characters.findIndex(item => item.id === id);
    if (index < 0) throw new Error('Camera shot target instance not found: ' + id);
    const instance = scene.characters[index];
    if (!current.characters.some(item => item.id === instance.characterId)) throw new Error('Character DNA not found for camera shot target: ' + id);
    return { instance, fallback: { x: current.settings.width * (0.32 + index * 0.24), y: current.settings.height * 0.72, rotation: 0, scaleX: 1, scaleY: 1 } };
  });
  const shotType = options.shotType ?? 'medium';
  const shotZoom = { wide: 0.65, medium: 1, close: 1.6, insert: 2.4 };
  if (!Object.hasOwn(shotZoom, shotType)) throw new Error('Camera shotType must be wide, medium, close or insert');
  const padding = assertFinite(options.padding ?? 0.25, 'Camera shot padding', 0, 2);
  const subjectRadius = assertFinite(options.subjectRadius ?? 80, 'Camera shot subjectRadius', 5, 2000);
  const rotation = assertFinite(options.rotation ?? scene.camera?.rotation ?? 0, 'Camera shot rotation', -360, 360);
  const easing = options.easing ?? 'ease-in-out';
  if (!['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(easing)) throw new Error('Unsupported camera shot easing');
  const frameBounds = frame => {
    const positions = targets.map(({ instance, fallback }) => {
      const value = evaluateTransform([...(instance.keyframes ?? [])].sort((a, b) => a.frame - b.frame), frame, fallback);
      return { x: value.x, y: value.y };
    });
    const xs = positions.map(point => point.x), ys = positions.map(point => point.y);
    const minX = Math.min(...xs) - subjectRadius, maxX = Math.max(...xs) + subjectRadius;
    const minY = Math.min(...ys) - subjectRadius, maxY = Math.max(...ys) + subjectRadius;
    const spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
    const fitZoom = Math.min(current.settings.width / (spanX * (1 + padding * 2)), current.settings.height / (spanY * (1 + padding * 2)));
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, zoom: assertFinite(Math.min(shotZoom[shotType], fitZoom), 'Camera shot zoom', 0.1, 8), targetCount: positions.length };
  };
  const camera = scene.camera ?? { x: current.settings.width / 2, y: current.settings.height / 2, zoom: 1, rotation: 0 };
  const existing = camera.keyframes ?? [];
  const collisions = existing.filter(key => key.frame >= startFrame && key.frame <= endFrame);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Camera track already contains keyframes in the requested shot range; set replaceExisting=true to replace them');
  const retained = existing.filter(key => key.frame < startFrame || key.frame > endFrame);
  if (retained.length + 2 > 1000) throw new Error('Camera shot would exceed the 1,000-keyframe limit');
  const start = frameBounds(startFrame), end = frameBounds(endFrame);
  const keyframes = [{ id: createId(), frame: startFrame, ...start, rotation, easing }, { id: createId(), frame: endFrame, ...end, rotation }];
  scene.camera = { ...camera, keyframes: [...retained, ...keyframes].sort((a, b) => a.frame - b.frame) };
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, shotType, targetInstanceIds: [...targetInstanceIds], startFrame, endFrame, keyframes, startFraming: start, endFraming: end, replacedKeyframes: collisions.length };
}

/** Generate deterministic character transform keys along a Catmull-Rom path. */
export function animatePathOnProject(project, sceneId, instanceId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Path animation options must be an object');
  const { startFrame, durationFrames } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Path startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(durationFrames) || durationFrames < 1 || durationFrames > 10800) throw new Error('Path durationFrames must be an integer from 1 to 10,800');
  const endFrame = startFrame + durationFrames;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Path animation end frame exceeds the target scene duration');
  const instance = scene.characters.find(item => item.id === instanceId);
  if (!instance) throw new Error('Character instance not found in the target scene');
  if (!current.characters.some(item => item.id === instance.characterId)) throw new Error('Character DNA not found for the target instance');
  const points = options.points;
  if (!Array.isArray(points) || points.length < 2 || points.length > 128) throw new Error('Path requires 2 to 128 control points');
  for (const [index, point] of points.entries()) {
    if (!point || typeof point !== 'object' || Array.isArray(point)) throw new Error('Path point ' + index + ' must be an object');
    assertFinite(point.x, 'Path point ' + index + ' x', -100000, 100000);
    assertFinite(point.y, 'Path point ' + index + ' y', -100000, 100000);
  }
  const sampleCount = options.sampleCount ?? Math.min(120, durationFrames);
  if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 999 || sampleCount > durationFrames) throw new Error('Path sampleCount must be an integer from 1 to min(999, durationFrames)');
  const easingModes = ['linear', 'ease-in', 'ease-out', 'ease-in-out'];
  const easingMode = options.easing ?? 'linear';
  if (!easingModes.includes(easingMode)) throw new Error('Unsupported path easing');
  const autoOrient = options.autoOrient !== false;
  const fixedRotation = assertFinite(options.rotation ?? 0, 'Path rotation', -360, 360);
  const orientationOffset = assertFinite(options.orientationOffset ?? 0, 'Path orientationOffset', -360, 360);
  const scaleX = assertFinite(options.scaleX ?? 1, 'Path scaleX', 0.01, 100);
  const scaleY = assertFinite(options.scaleY ?? 1, 'Path scaleY', 0.01, 100);
  const keys = instance.keyframes ?? [];
  const collisions = keys.filter(key => key.frame >= startFrame && key.frame <= endFrame);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Character transform track already contains keyframes in the requested path range; set replaceExisting=true to replace them');
  const retained = keys.filter(key => key.frame < startFrame || key.frame > endFrame);
  if (retained.length + sampleCount + 1 > 1000) throw new Error('Path animation would exceed the 1,000-keyframe limit');
  const pathPoint = progress => {
    const scaled = Math.max(0, Math.min(1, progress)) * (points.length - 1);
    const segment = Math.min(points.length - 2, Math.floor(scaled));
    const t = progress >= 1 ? 1 : scaled - segment;
    const p0 = points[Math.max(0, segment - 1)], p1 = points[segment], p2 = points[segment + 1], p3 = points[Math.min(points.length - 1, segment + 2)];
    const sample = axis => {
      const a = 2 * p1[axis], b = -p0[axis] + p2[axis], c = 2 * p0[axis] - 5 * p1[axis] + 4 * p2[axis] - p3[axis], d = -p0[axis] + 3 * p1[axis] - 3 * p2[axis] + p3[axis];
      return { value: 0.5 * (a + b * t + c * t * t + d * t * t * t), tangent: 0.5 * (b + 2 * c * t + 3 * d * t * t) };
    };
    const x = sample('x'), y = sample('y');
    return { x: x.value, y: y.value, tangentX: x.tangent, tangentY: y.tangent };
  };
  const keyframes = [];
  for (let index = 0; index <= sampleCount; index += 1) {
    const progress = index / sampleCount, point = pathPoint(progress);
    assertFinite(point.x, 'Generated path x', -100000, 100000);
    assertFinite(point.y, 'Generated path y', -100000, 100000);
    let rotation = autoOrient && Math.hypot(point.tangentX, point.tangentY) > 1e-8 ? Math.atan2(point.tangentY, point.tangentX) * 180 / Math.PI + orientationOffset : fixedRotation;
    if (keyframes.length) { const previous = keyframes.at(-1).rotation; while (rotation - previous > 180) rotation -= 360; while (rotation - previous < -180) rotation += 360; }
    const frame = startFrame + Math.round(progress * durationFrames);
    keyframes.push({ id: createId(), frame, x: point.x, y: point.y, rotation: assertFinite(rotation, 'Generated path rotation', -360000, 360000), scaleX, scaleY, ...(index < sampleCount ? { easing: easingMode } : {}) });
  }
  instance.keyframes = [...retained, ...keyframes].sort((a, b) => a.frame - b.frame);
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, instanceId, startFrame, endFrame, durationFrames, sampleCount, interpolation: 'catmull-rom', autoOrient, keyframes, replacedKeyframes: collisions.length };
}


/**
 * Generate deterministic, parameterized walk/run/idle motion on one character.
 * Speed is measured in gait cycles per second; stride is scene units per cycle.
 */
export function generateCharacterCycleOnProject(project, sceneId, instanceId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Character cycle options must be an object');
  const { startFrame, durationFrames } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Cycle startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(durationFrames) || durationFrames < 1 || durationFrames > 10800) throw new Error('Cycle durationFrames must be an integer from 1 to 10,800');
  const endFrame = startFrame + durationFrames;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Character cycle exceeds the target scene duration');
  const instance = scene.characters.find(item => item.id === instanceId);
  if (!instance) throw new Error('Character instance not found in the target scene');
  const character = current.characters.find(item => item.id === instance.characterId);
  if (!character) throw new Error('Character DNA not found for the target instance');

  const cycleType = options.cycleType ?? 'walk';
  if (!['walk', 'run', 'idle'].includes(cycleType)) throw new Error('cycleType must be walk, run or idle');
  const defaults = cycleType === 'run'
    ? { speed: 2.4, stride: 85, bodyBob: 5, armSwing: 50, kneeBend: 65 }
    : cycleType === 'idle'
      ? { speed: 0.6, stride: 0, bodyBob: 1.5, armSwing: 2, kneeBend: 0 }
      : { speed: 1.2, stride: 55, bodyBob: 3, armSwing: 30, kneeBend: 35 };
  const speed = assertFinite(options.speed ?? defaults.speed, 'Cycle speed (cycles/second)', 0.05, 8);
  const stride = assertFinite(options.stride ?? defaults.stride, 'Cycle stride (scene units/cycle)', 0, 2000);
  const bodyBob = assertFinite(options.bodyBob ?? defaults.bodyBob, 'Cycle bodyBob', 0, 100);
  const armSwing = assertFinite(options.armSwing ?? defaults.armSwing, 'Cycle armSwing', 0, 120);
  const kneeBend = assertFinite(options.kneeBend ?? defaults.kneeBend, 'Cycle kneeBend', 0, 150);
  const sampleCount = options.sampleCount ?? Math.min(48, durationFrames);
  if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 999 || sampleCount > durationFrames) {
    throw new Error('Cycle sampleCount must be an integer from 1 to min(999, durationFrames)');
  }
  const fps = current.settings.fps ?? 24;
  const boneRoles = ['leftHip', 'rightHip', 'leftKnee', 'rightKnee', 'leftShoulder', 'rightShoulder'];
  const boneIds = options.boneIds ?? {};
  if (!boneIds || typeof boneIds !== 'object' || Array.isArray(boneIds)) throw new Error('boneIds must be an object');
  for (const role of Object.keys(boneIds)) if (!boneRoles.includes(role)) throw new Error('Unsupported cycle bone role: ' + role);
  const rigBones = new Map((character.skeleton?.bones ?? []).map(bone => [bone.id, bone]));
  const mappedIds = Object.values(boneIds);
  if (mappedIds.length && !character.skeleton) throw new Error('Bone-driven cycles require a Character DNA skeleton');
  if (new Set(mappedIds).size !== mappedIds.length) throw new Error('Each cycle role must map to a distinct bone');
  for (const [role, boneId] of Object.entries(boneIds)) {
    if (typeof boneId !== 'string' || !rigBones.has(boneId)) throw new Error('Cycle role ' + role + ' references an unknown bone');
  }

  const transformTrack = instance.keyframes ?? [];
  const poseTrack = instance.poseKeyframes ?? [];
  const inRange = key => key.frame >= startFrame && key.frame <= endFrame;
  const transformCollisions = transformTrack.filter(inRange);
  const poseCollisions = mappedIds.length ? poseTrack.filter(inRange) : [];
  if (options.replaceExisting !== true && (transformCollisions.length || poseCollisions.length)) {
    throw new Error('Character cycle range already contains transform or pose keyframes; set replaceExisting=true to replace them');
  }
  const retainedTransforms = transformTrack.filter(key => !inRange(key));
  const retainedPoses = poseTrack.filter(key => !inRange(key));
  const frames = Array.from({ length: sampleCount + 1 }, (_, index) => startFrame + Math.round(durationFrames * index / sampleCount));
  if (new Set(frames).size !== frames.length) throw new Error('Cycle sample frames are not unique');
  if (retainedTransforms.length + frames.length > 1000) throw new Error('Cycle would exceed the 1,000 transform-keyframe limit');
  if (mappedIds.length && retainedPoses.length + frames.length > 1000) throw new Error('Cycle would exceed the 1,000 pose-keyframe limit');

  const fallback = { x: current.settings.width / 2, y: current.settings.height / 2, rotation: 0, scaleX: 1, scaleY: 1 };
  const baseline = evaluateTransform(transformTrack, startFrame, fallback);
  const orderedPose = [...poseTrack].sort((a, b) => a.frame - b.frame);
  const samplePose = frame => {
    if (!orderedPose.length) return {};
    if (frame <= orderedPose[0].frame) return { ...orderedPose[0].pose };
    if (frame >= orderedPose.at(-1).frame) return { ...orderedPose.at(-1).pose };
    const index = orderedPose.findIndex(key => key.frame >= frame);
    const a = orderedPose[index - 1], b = orderedPose[index];
    const raw = (frame - a.frame) / (b.frame - a.frame);
    const t = easing(raw, a.easing ?? 'linear');
    const pose = {};
    for (const boneId of new Set([...Object.keys(a.pose), ...Object.keys(b.pose)])) {
      const start = a.pose[boneId] ?? 0, end = b.pose[boneId] ?? 0;
      let delta = (end - start) % 360;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      pose[boneId] = start + delta * t;
    }
    return pose;
  };

  const transformKeys = [];
  const poseKeys = [];
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    const elapsedSeconds = (frame - startFrame) / fps;
    const phase = Math.PI * 2 * speed * elapsedSeconds;
    const swing = Math.sin(phase) * armSwing * (cycleType === 'idle' ? 0.12 : 1);
    const leftKnee = Math.max(0, Math.sin(phase + Math.PI / 2)) * kneeBend;
    const rightKnee = Math.max(0, Math.sin(phase - Math.PI / 2)) * kneeBend;
    const transform = {
      x: assertFinite(baseline.x + stride * speed * elapsedSeconds, 'Cycle transform x', -100000, 100000),
      y: assertFinite(baseline.y - Math.abs(Math.sin(phase)) * bodyBob, 'Cycle transform y', -100000, 100000),
      rotation: baseline.rotation, scaleX: baseline.scaleX, scaleY: baseline.scaleY,
    };
    transformKeys.push({ id: createId(), frame, ...transform });
    if (mappedIds.length) {
      const pose = samplePose(frame);
      const offsets = {
        leftHip: swing, rightHip: -swing,
        leftKnee: cycleType === 'idle' ? 0 : leftKnee,
        rightKnee: cycleType === 'idle' ? 0 : rightKnee,
        leftShoulder: -swing, rightShoulder: swing,
      };
      for (const [role, boneId] of Object.entries(boneIds)) {
        const bone = rigBones.get(boneId);
        pose[boneId] = Math.max(bone.minRotation, Math.min(bone.maxRotation, (pose[boneId] ?? bone.rotation ?? 0) + offsets[role]));
      }
      poseKeys.push({ id: createId(), frame, pose });
    }
  }

  instance.keyframes = [...retainedTransforms, ...transformKeys].sort((a, b) => a.frame - b.frame);
  if (mappedIds.length) instance.poseKeyframes = [...retainedPoses, ...poseKeys].sort((a, b) => a.frame - b.frame);
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return {
    project: updated, sceneId, instanceId, cycleType, startFrame, endFrame, durationFrames,
    speed, stride, bodyBob, armSwing, kneeBend, sampleCount, keyframes: transformKeys,
    poseKeyframes: poseKeys, replacedTransformKeyframes: transformCollisions.length,
    replacedPoseKeyframes: poseCollisions.length,
  };
}
).exec(mode);
    if (bezier) {
      const [x1, y1, x2, y2] = bezier.slice(1).map(Number);
      const sample = (p1, p2, value) => 3 * (1 - value) ** 2 * value * p1 + 3 * (1 - value) * value ** 2 * p2 + value ** 3;
      let low = 0, high = 1;
      for (let iteration = 0; iteration < 24; iteration += 1) {
        const middle = (low + high) / 2;
        if (sample(x1, x2, middle) < raw) low = middle;
        else high = middle;
      }
      t = sample(y1, y2, (low + high) / 2);
    }
    const a = readKey(left), b = readKey(right);
    let delta = (b.rotation - a.rotation) % 360;
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    return {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      zoom: a.zoom + (b.zoom - a.zoom) * t,
      rotation: a.rotation + delta * t,
    };
  };

  const collisions = existing.filter(key => key.frame >= startFrame && key.frame <= endFrame);
  if (collisions.length && options.replaceExisting !== true) {
    throw new Error('Camera track already contains keyframes in the requested shake range; set replaceExisting=true to replace them');
  }
  const retained = existing.filter(key => key.frame < startFrame || key.frame > endFrame);
  if (retained.length + sampleCount + 1 > 1000) throw new Error('Camera shake would exceed the 1,000-keyframe limit');
  const fps = current.settings.fps;
  const keyframes = [];
  for (let index = 0; index <= sampleCount; index += 1) {
    const progress = index / sampleCount;
    const frame = startFrame + Math.round(progress * durationFrames);
    const elapsedSeconds = (frame - startFrame) / fps;
    const phase = Math.PI * 2 * frequency * elapsedSeconds;
    const envelope = Math.sin(Math.PI * progress) * Math.exp(-decay * progress);
    const xNoise = (Math.sin(phase) + 0.3 * Math.sin(phase * 1.73 + 1.1)) / 1.3;
    const yNoise = (Math.cos(phase * 0.91 + 0.7) + 0.25 * Math.cos(phase * 2.13)) / 1.25;
    const rotationNoise = Math.sin(phase * 0.73 + 0.4);
    const cameraAtFrame = evaluateBase(frame);
    keyframes.push({
      id: createId(), frame,
      x: assertFinite(cameraAtFrame.x + amplitude * envelope * xNoise, 'Generated camera shake x', -100000, 100000),
      y: assertFinite(cameraAtFrame.y + amplitude * envelope * yNoise, 'Generated camera shake y', -100000, 100000),
      zoom: cameraAtFrame.zoom,
      rotation: assertFinite(((cameraAtFrame.rotation + rotationAmplitude * envelope * rotationNoise + 180) % 360 + 360) % 360 - 180, 'Generated camera shake rotation', -360, 360),
      ...(index < sampleCount ? { easing: 'linear' } : {}),
    });
  }
  if (new Set(keyframes.map(key => key.frame)).size !== keyframes.length) throw new Error('Camera shake sampling produced duplicate frame positions');
  scene.camera = { ...camera, keyframes: [...retained, ...keyframes].sort((a, b) => a.frame - b.frame) };
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return {
    project: updated, sceneId, startFrame, endFrame, durationFrames,
    amplitude, rotationAmplitude, frequency, decay, sampleCount,
    keyframes, replacedKeyframes: collisions.length,
  };
}

/** Frame one or more characters with a deterministic cinematic shot preset. */
export function cameraShotOnProject(project, sceneId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Camera shot options must be an object');
  const { startFrame, endFrame, targetInstanceIds } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Camera shot startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(endFrame) || endFrame <= startFrame || endFrame > 10800) throw new Error('Camera shot endFrame must be an integer greater than startFrame and no greater than 10,800');
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Camera shot endFrame exceeds the target scene duration');
  if (!Array.isArray(targetInstanceIds) || targetInstanceIds.length < 1 || targetInstanceIds.length > 8 || new Set(targetInstanceIds).size !== targetInstanceIds.length) throw new Error('Camera shot requires 1 to 8 unique target instance IDs');
  const targets = targetInstanceIds.map(id => {
    const index = scene.characters.findIndex(item => item.id === id);
    if (index < 0) throw new Error('Camera shot target instance not found: ' + id);
    const instance = scene.characters[index];
    if (!current.characters.some(item => item.id === instance.characterId)) throw new Error('Character DNA not found for camera shot target: ' + id);
    return { instance, fallback: { x: current.settings.width * (0.32 + index * 0.24), y: current.settings.height * 0.72, rotation: 0, scaleX: 1, scaleY: 1 } };
  });
  const shotType = options.shotType ?? 'medium';
  const shotZoom = { wide: 0.65, medium: 1, close: 1.6, insert: 2.4 };
  if (!Object.hasOwn(shotZoom, shotType)) throw new Error('Camera shotType must be wide, medium, close or insert');
  const padding = assertFinite(options.padding ?? 0.25, 'Camera shot padding', 0, 2);
  const subjectRadius = assertFinite(options.subjectRadius ?? 80, 'Camera shot subjectRadius', 5, 2000);
  const rotation = assertFinite(options.rotation ?? scene.camera?.rotation ?? 0, 'Camera shot rotation', -360, 360);
  const easing = options.easing ?? 'ease-in-out';
  if (!['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(easing)) throw new Error('Unsupported camera shot easing');
  const frameBounds = frame => {
    const positions = targets.map(({ instance, fallback }) => {
      const value = evaluateTransform([...(instance.keyframes ?? [])].sort((a, b) => a.frame - b.frame), frame, fallback);
      return { x: value.x, y: value.y };
    });
    const xs = positions.map(point => point.x), ys = positions.map(point => point.y);
    const minX = Math.min(...xs) - subjectRadius, maxX = Math.max(...xs) + subjectRadius;
    const minY = Math.min(...ys) - subjectRadius, maxY = Math.max(...ys) + subjectRadius;
    const spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
    const fitZoom = Math.min(current.settings.width / (spanX * (1 + padding * 2)), current.settings.height / (spanY * (1 + padding * 2)));
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, zoom: assertFinite(Math.min(shotZoom[shotType], fitZoom), 'Camera shot zoom', 0.1, 8), targetCount: positions.length };
  };
  const camera = scene.camera ?? { x: current.settings.width / 2, y: current.settings.height / 2, zoom: 1, rotation: 0 };
  const existing = camera.keyframes ?? [];
  const collisions = existing.filter(key => key.frame >= startFrame && key.frame <= endFrame);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Camera track already contains keyframes in the requested shot range; set replaceExisting=true to replace them');
  const retained = existing.filter(key => key.frame < startFrame || key.frame > endFrame);
  if (retained.length + 2 > 1000) throw new Error('Camera shot would exceed the 1,000-keyframe limit');
  const start = frameBounds(startFrame), end = frameBounds(endFrame);
  const keyframes = [{ id: createId(), frame: startFrame, ...start, rotation, easing }, { id: createId(), frame: endFrame, ...end, rotation }];
  scene.camera = { ...camera, keyframes: [...retained, ...keyframes].sort((a, b) => a.frame - b.frame) };
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, shotType, targetInstanceIds: [...targetInstanceIds], startFrame, endFrame, keyframes, startFraming: start, endFraming: end, replacedKeyframes: collisions.length };
}

/** Generate deterministic character transform keys along a Catmull-Rom path. */
export function animatePathOnProject(project, sceneId, instanceId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Path animation options must be an object');
  const { startFrame, durationFrames } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Path startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(durationFrames) || durationFrames < 1 || durationFrames > 10800) throw new Error('Path durationFrames must be an integer from 1 to 10,800');
  const endFrame = startFrame + durationFrames;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Path animation end frame exceeds the target scene duration');
  const instance = scene.characters.find(item => item.id === instanceId);
  if (!instance) throw new Error('Character instance not found in the target scene');
  if (!current.characters.some(item => item.id === instance.characterId)) throw new Error('Character DNA not found for the target instance');
  const points = options.points;
  if (!Array.isArray(points) || points.length < 2 || points.length > 128) throw new Error('Path requires 2 to 128 control points');
  for (const [index, point] of points.entries()) {
    if (!point || typeof point !== 'object' || Array.isArray(point)) throw new Error('Path point ' + index + ' must be an object');
    assertFinite(point.x, 'Path point ' + index + ' x', -100000, 100000);
    assertFinite(point.y, 'Path point ' + index + ' y', -100000, 100000);
  }
  const sampleCount = options.sampleCount ?? Math.min(120, durationFrames);
  if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 999 || sampleCount > durationFrames) throw new Error('Path sampleCount must be an integer from 1 to min(999, durationFrames)');
  const easingModes = ['linear', 'ease-in', 'ease-out', 'ease-in-out'];
  const easingMode = options.easing ?? 'linear';
  if (!easingModes.includes(easingMode)) throw new Error('Unsupported path easing');
  const autoOrient = options.autoOrient !== false;
  const fixedRotation = assertFinite(options.rotation ?? 0, 'Path rotation', -360, 360);
  const orientationOffset = assertFinite(options.orientationOffset ?? 0, 'Path orientationOffset', -360, 360);
  const scaleX = assertFinite(options.scaleX ?? 1, 'Path scaleX', 0.01, 100);
  const scaleY = assertFinite(options.scaleY ?? 1, 'Path scaleY', 0.01, 100);
  const keys = instance.keyframes ?? [];
  const collisions = keys.filter(key => key.frame >= startFrame && key.frame <= endFrame);
  if (collisions.length && options.replaceExisting !== true) throw new Error('Character transform track already contains keyframes in the requested path range; set replaceExisting=true to replace them');
  const retained = keys.filter(key => key.frame < startFrame || key.frame > endFrame);
  if (retained.length + sampleCount + 1 > 1000) throw new Error('Path animation would exceed the 1,000-keyframe limit');
  const pathPoint = progress => {
    const scaled = Math.max(0, Math.min(1, progress)) * (points.length - 1);
    const segment = Math.min(points.length - 2, Math.floor(scaled));
    const t = progress >= 1 ? 1 : scaled - segment;
    const p0 = points[Math.max(0, segment - 1)], p1 = points[segment], p2 = points[segment + 1], p3 = points[Math.min(points.length - 1, segment + 2)];
    const sample = axis => {
      const a = 2 * p1[axis], b = -p0[axis] + p2[axis], c = 2 * p0[axis] - 5 * p1[axis] + 4 * p2[axis] - p3[axis], d = -p0[axis] + 3 * p1[axis] - 3 * p2[axis] + p3[axis];
      return { value: 0.5 * (a + b * t + c * t * t + d * t * t * t), tangent: 0.5 * (b + 2 * c * t + 3 * d * t * t) };
    };
    const x = sample('x'), y = sample('y');
    return { x: x.value, y: y.value, tangentX: x.tangent, tangentY: y.tangent };
  };
  const keyframes = [];
  for (let index = 0; index <= sampleCount; index += 1) {
    const progress = index / sampleCount, point = pathPoint(progress);
    assertFinite(point.x, 'Generated path x', -100000, 100000);
    assertFinite(point.y, 'Generated path y', -100000, 100000);
    let rotation = autoOrient && Math.hypot(point.tangentX, point.tangentY) > 1e-8 ? Math.atan2(point.tangentY, point.tangentX) * 180 / Math.PI + orientationOffset : fixedRotation;
    if (keyframes.length) { const previous = keyframes.at(-1).rotation; while (rotation - previous > 180) rotation -= 360; while (rotation - previous < -180) rotation += 360; }
    const frame = startFrame + Math.round(progress * durationFrames);
    keyframes.push({ id: createId(), frame, x: point.x, y: point.y, rotation: assertFinite(rotation, 'Generated path rotation', -360000, 360000), scaleX, scaleY, ...(index < sampleCount ? { easing: easingMode } : {}) });
  }
  instance.keyframes = [...retained, ...keyframes].sort((a, b) => a.frame - b.frame);
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return { project: updated, sceneId, instanceId, startFrame, endFrame, durationFrames, sampleCount, interpolation: 'catmull-rom', autoOrient, keyframes, replacedKeyframes: collisions.length };
}


/**
 * Generate deterministic, parameterized walk/run/idle motion on one character.
 * Speed is measured in gait cycles per second; stride is scene units per cycle.
 */
export function generateCharacterCycleOnProject(project, sceneId, instanceId, options) {
  const current = validateProject(project);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Character cycle options must be an object');
  const { startFrame, durationFrames } = options;
  if (!Number.isInteger(startFrame) || startFrame < 1 || startFrame > 10800) throw new Error('Cycle startFrame must be an integer from 1 to 10,800');
  if (!Number.isInteger(durationFrames) || durationFrames < 1 || durationFrames > 10800) throw new Error('Cycle durationFrames must be an integer from 1 to 10,800');
  const endFrame = startFrame + durationFrames;
  const scene = current.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (endFrame > scene.durationFrames) throw new Error('Character cycle exceeds the target scene duration');
  const instance = scene.characters.find(item => item.id === instanceId);
  if (!instance) throw new Error('Character instance not found in the target scene');
  const character = current.characters.find(item => item.id === instance.characterId);
  if (!character) throw new Error('Character DNA not found for the target instance');

  const cycleType = options.cycleType ?? 'walk';
  if (!['walk', 'run', 'idle'].includes(cycleType)) throw new Error('cycleType must be walk, run or idle');
  const defaults = cycleType === 'run'
    ? { speed: 2.4, stride: 85, bodyBob: 5, armSwing: 50, kneeBend: 65 }
    : cycleType === 'idle'
      ? { speed: 0.6, stride: 0, bodyBob: 1.5, armSwing: 2, kneeBend: 0 }
      : { speed: 1.2, stride: 55, bodyBob: 3, armSwing: 30, kneeBend: 35 };
  const speed = assertFinite(options.speed ?? defaults.speed, 'Cycle speed (cycles/second)', 0.05, 8);
  const stride = assertFinite(options.stride ?? defaults.stride, 'Cycle stride (scene units/cycle)', 0, 2000);
  const bodyBob = assertFinite(options.bodyBob ?? defaults.bodyBob, 'Cycle bodyBob', 0, 100);
  const armSwing = assertFinite(options.armSwing ?? defaults.armSwing, 'Cycle armSwing', 0, 120);
  const kneeBend = assertFinite(options.kneeBend ?? defaults.kneeBend, 'Cycle kneeBend', 0, 150);
  const sampleCount = options.sampleCount ?? Math.min(48, durationFrames);
  if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 999 || sampleCount > durationFrames) {
    throw new Error('Cycle sampleCount must be an integer from 1 to min(999, durationFrames)');
  }
  const fps = current.settings.fps ?? 24;
  const boneRoles = ['leftHip', 'rightHip', 'leftKnee', 'rightKnee', 'leftShoulder', 'rightShoulder'];
  const boneIds = options.boneIds ?? {};
  if (!boneIds || typeof boneIds !== 'object' || Array.isArray(boneIds)) throw new Error('boneIds must be an object');
  for (const role of Object.keys(boneIds)) if (!boneRoles.includes(role)) throw new Error('Unsupported cycle bone role: ' + role);
  const rigBones = new Map((character.skeleton?.bones ?? []).map(bone => [bone.id, bone]));
  const mappedIds = Object.values(boneIds);
  if (mappedIds.length && !character.skeleton) throw new Error('Bone-driven cycles require a Character DNA skeleton');
  if (new Set(mappedIds).size !== mappedIds.length) throw new Error('Each cycle role must map to a distinct bone');
  for (const [role, boneId] of Object.entries(boneIds)) {
    if (typeof boneId !== 'string' || !rigBones.has(boneId)) throw new Error('Cycle role ' + role + ' references an unknown bone');
  }

  const transformTrack = instance.keyframes ?? [];
  const poseTrack = instance.poseKeyframes ?? [];
  const inRange = key => key.frame >= startFrame && key.frame <= endFrame;
  const transformCollisions = transformTrack.filter(inRange);
  const poseCollisions = mappedIds.length ? poseTrack.filter(inRange) : [];
  if (options.replaceExisting !== true && (transformCollisions.length || poseCollisions.length)) {
    throw new Error('Character cycle range already contains transform or pose keyframes; set replaceExisting=true to replace them');
  }
  const retainedTransforms = transformTrack.filter(key => !inRange(key));
  const retainedPoses = poseTrack.filter(key => !inRange(key));
  const frames = Array.from({ length: sampleCount + 1 }, (_, index) => startFrame + Math.round(durationFrames * index / sampleCount));
  if (new Set(frames).size !== frames.length) throw new Error('Cycle sample frames are not unique');
  if (retainedTransforms.length + frames.length > 1000) throw new Error('Cycle would exceed the 1,000 transform-keyframe limit');
  if (mappedIds.length && retainedPoses.length + frames.length > 1000) throw new Error('Cycle would exceed the 1,000 pose-keyframe limit');

  const fallback = { x: current.settings.width / 2, y: current.settings.height / 2, rotation: 0, scaleX: 1, scaleY: 1 };
  const baseline = evaluateTransform(transformTrack, startFrame, fallback);
  const orderedPose = [...poseTrack].sort((a, b) => a.frame - b.frame);
  const samplePose = frame => {
    if (!orderedPose.length) return {};
    if (frame <= orderedPose[0].frame) return { ...orderedPose[0].pose };
    if (frame >= orderedPose.at(-1).frame) return { ...orderedPose.at(-1).pose };
    const index = orderedPose.findIndex(key => key.frame >= frame);
    const a = orderedPose[index - 1], b = orderedPose[index];
    const raw = (frame - a.frame) / (b.frame - a.frame);
    const t = easing(raw, a.easing ?? 'linear');
    const pose = {};
    for (const boneId of new Set([...Object.keys(a.pose), ...Object.keys(b.pose)])) {
      const start = a.pose[boneId] ?? 0, end = b.pose[boneId] ?? 0;
      let delta = (end - start) % 360;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      pose[boneId] = start + delta * t;
    }
    return pose;
  };

  const transformKeys = [];
  const poseKeys = [];
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    const elapsedSeconds = (frame - startFrame) / fps;
    const phase = Math.PI * 2 * speed * elapsedSeconds;
    const swing = Math.sin(phase) * armSwing * (cycleType === 'idle' ? 0.12 : 1);
    const leftKnee = Math.max(0, Math.sin(phase + Math.PI / 2)) * kneeBend;
    const rightKnee = Math.max(0, Math.sin(phase - Math.PI / 2)) * kneeBend;
    const transform = {
      x: assertFinite(baseline.x + stride * speed * elapsedSeconds, 'Cycle transform x', -100000, 100000),
      y: assertFinite(baseline.y - Math.abs(Math.sin(phase)) * bodyBob, 'Cycle transform y', -100000, 100000),
      rotation: baseline.rotation, scaleX: baseline.scaleX, scaleY: baseline.scaleY,
    };
    transformKeys.push({ id: createId(), frame, ...transform });
    if (mappedIds.length) {
      const pose = samplePose(frame);
      const offsets = {
        leftHip: swing, rightHip: -swing,
        leftKnee: cycleType === 'idle' ? 0 : leftKnee,
        rightKnee: cycleType === 'idle' ? 0 : rightKnee,
        leftShoulder: -swing, rightShoulder: swing,
      };
      for (const [role, boneId] of Object.entries(boneIds)) {
        const bone = rigBones.get(boneId);
        pose[boneId] = Math.max(bone.minRotation, Math.min(bone.maxRotation, (pose[boneId] ?? bone.rotation ?? 0) + offsets[role]));
      }
      poseKeys.push({ id: createId(), frame, pose });
    }
  }

  instance.keyframes = [...retainedTransforms, ...transformKeys].sort((a, b) => a.frame - b.frame);
  if (mappedIds.length) instance.poseKeyframes = [...retainedPoses, ...poseKeys].sort((a, b) => a.frame - b.frame);
  const updated = validateProject({ ...current, updatedAt: new Date().toISOString() });
  return {
    project: updated, sceneId, instanceId, cycleType, startFrame, endFrame, durationFrames,
    speed, stride, bodyBob, armSwing, kneeBend, sampleCount, keyframes: transformKeys,
    poseKeyframes: poseKeys, replacedTransformKeyframes: transformCollisions.length,
    replacedPoseKeyframes: poseCollisions.length,
  };
}

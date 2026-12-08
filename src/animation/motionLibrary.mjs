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
  const t = easing((frame - a.frame) / (b.frame - a.frame), a.easing ?? 'linear');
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

import { buildRigReadback, getProportionAdjustedRig } from '../animation/rigReadback.mjs';
import { evaluateRigConstraints } from '../animation/constraints.mjs';

const DEG = Math.PI / 180;
const MAX_FINDINGS = 256;
const FOOT_PATTERN = /foot|ankle|paw|toe|ступ|лодыж|лап|кисточк/i;

function angleDelta(from, to) {
  return ((to - from + 540) % 360) - 180;
}

function easeProgress(value, mode) {
  const t = Math.max(0, Math.min(1, value));
  if (mode === 'ease-in') return t * t;
  if (mode === 'ease-out') return 1 - (1 - t) ** 2;
  if (mode === 'ease-in-out') return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
  const match = typeof mode === 'string' && /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);
  if (!match) return t;
  const [x1, y1, x2, y2] = match.slice(1).map(Number);
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1 || Math.abs(y1) > 10 || Math.abs(y2) > 10) {
    throw new RangeError('Rig stability encountered invalid cubic-Bezier easing');
  }
  const cubic = (p1, p2, x) => 3 * (1 - x) ** 2 * x * p1 + 3 * (1 - x) * x ** 2 * p2 + x ** 3;
  let low = 0, high = 1, parameter = t;
  for (let index = 0; index < 24; index += 1) {
    const x = cubic(x1, x2, parameter);
    if (Math.abs(x - t) < 1e-7) break;
    if (x < t) low = parameter; else high = parameter;
    parameter = (low + high) / 2;
  }
  return cubic(y1, y2, parameter);
}

function sampleTrack(keys, frame, fields, fallback, angular = []) {
  const ordered = [...(keys ?? [])].sort((a, b) => a.frame - b.frame);
  const read = key => Object.fromEntries(fields.map(field => [field, key[field] ?? fallback[field]]));
  if (!ordered.length) return { ...fallback };
  if (frame <= ordered[0].frame) return { ...fallback, ...read(ordered[0]) };
  if (frame >= ordered.at(-1).frame) return { ...fallback, ...read(ordered.at(-1)) };
  const index = ordered.findIndex(key => key.frame >= frame);
  const left = ordered[index - 1], right = ordered[index];
  const t = easeProgress((frame - left.frame) / (right.frame - left.frame), left.easing);
  return Object.fromEntries(fields.map(field => {
    const a = left[field] ?? fallback[field], b = right[field] ?? fallback[field];
    return [field, a + (angular.includes(field) ? angleDelta(a, b) : b - a) * t];
  }));
}

function samplePoseTrack(keys, frame, bones) {
  const base = Object.fromEntries(bones.map(bone => [bone.id, bone.rotation]));
  const ordered = [...(keys ?? [])].sort((a, b) => a.frame - b.frame);
  if (!ordered.length) return base;
  const first = ordered[0], last = ordered.at(-1);
  const value = (key, id) => key.pose?.[id] ?? base[id];
  if (frame <= first.frame) return Object.fromEntries(bones.map(bone => [bone.id, value(first, bone.id)]));
  if (frame >= last.frame) return Object.fromEntries(bones.map(bone => [bone.id, value(last, bone.id)]));
  const index = ordered.findIndex(key => key.frame >= frame);
  const left = ordered[index - 1], right = ordered[index];
  const t = easeProgress((frame - left.frame) / (right.frame - left.frame), left.easing);
  return Object.fromEntries(bones.map(bone => {
    const a = value(left, bone.id), b = value(right, bone.id);
    return [bone.id, a + angleDelta(a, b) * t];
  }));
}

function evaluatePose(character, instance, frame, fps, transform) {
  const bones = character.skeleton.bones;
  const byId = new Map(bones.map(bone => [bone.id, bone]));
  let pose = samplePoseTrack(instance.poseKeyframes, frame, bones);
  for (const layer of instance.animationLayers ?? []) {
    if (!layer.enabled || layer.weight === 0 || !layer.poseKeyframes?.length) continue;
    const sampled = samplePoseTrack(layer.poseKeyframes, frame, bones);
    for (const id of new Set(layer.poseKeyframes.flatMap(key => Object.keys(key.pose ?? {})))) {
      const current = pose[id] ?? byId.get(id)?.rotation ?? 0;
      const next = sampled[id] ?? byId.get(id)?.rotation ?? 0;
      pose[id] = layer.mode === 'additive'
        ? current + next * layer.weight
        : current + angleDelta(current, next) * layer.weight;
    }
  }
  for (const setting of instance.secondaryMotion ?? []) {
    const selected = setting.boneIds?.length ? setting.boneIds : bones.map(bone => bone.id);
    for (const id of selected) {
      const bone = byId.get(id);
      if (!bone) throw new Error('Secondary motion references unknown bone: ' + id);
      let depth = 0, parent = bone;
      while (parent.parentId) { parent = byId.get(parent.parentId); if (!parent) break; depth += 1; }
      const gain = setting.type === 'breathing'
        ? (id.includes('torso') || id.includes('chest') ? 1 : id.includes('head') ? 0.25 : 0.12)
        : setting.type === 'idle' ? 0.45 : 1 / (1 + depth * 0.35);
      const lag = setting.type === 'overlap' ? depth * 0.22 : 0;
      const phase = ((frame - 1) / fps) * Math.PI * 2 * setting.frequency + (setting.phase ?? 0) - lag;
      pose[id] = (pose[id] ?? bone.rotation) + Math.sin(phase) * setting.amplitude * gain;
    }
  }
  for (const bone of bones) pose[bone.id] = Math.max(bone.minRotation, Math.min(bone.maxRotation, pose[bone.id] ?? bone.rotation));
  return evaluateRigConstraints(getProportionAdjustedRig(character), pose, instance.constraints ?? [], frame, transform);
}

function transformPoint(point, transform) {
  const x = point.x * transform.scaleX, y = point.y * transform.scaleY;
  const radians = transform.rotation * DEG;
  return {
    x: transform.x + x * Math.cos(radians) - y * Math.sin(radians),
    y: transform.y + x * Math.sin(radians) + y * Math.cos(radians),
  };
}

function cameraPoint(point, camera, width, height) {
  const dx = point.x - camera.x, dy = point.y - camera.y, radians = -camera.rotation * DEG;
  return {
    x: width / 2 + (dx * Math.cos(radians) - dy * Math.sin(radians)) * camera.zoom,
    y: height / 2 + (dx * Math.sin(radians) + dy * Math.cos(radians)) * camera.zoom,
  };
}

function isAncestor(a, b, byId) {
  let current = b;
  while (current?.parentId) {
    if (current.parentId === a.id) return true;
    current = byId.get(current.parentId);
  }
  return false;
}

function properSegmentIntersection(a, b) {
  const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const r = { x: a.end.x - a.start.x, y: a.end.y - a.start.y };
  const s = { x: b.end.x - b.start.x, y: b.end.y - b.start.y };
  const denominator = r.x * s.y - r.y * s.x;
  if (Math.abs(denominator) < 1e-8) return null;
  const delta = { x: b.start.x - a.start.x, y: b.start.y - a.start.y };
  const t = (delta.x * s.y - delta.y * s.x) / denominator;
  const u = (delta.x * r.y - delta.y * r.x) / denominator;
  if (t <= 0.02 || t >= 0.98 || u <= 0.02 || u >= 0.98) return null;
  return { x: a.start.x + t * r.x, y: a.start.y + t * r.y };
}

/**
 * Bounded, deterministic rig stability diagnostics over the same sampled frames
 * used by the rendered scene review. It reports only measurable conditions:
 * explicit foot pin residuals, interior skeleton-segment crossings and camera-space
 * skeleton endpoints outside the frame.
 */
export function analyzeRigStability(project, scene, frames, renderDimensions = {}) {
  if (!project || !Array.isArray(project.characters) || !scene || !Array.isArray(scene.characters)) {
    throw new TypeError('A validated project and scene are required for rig stability analysis');
  }
  if (!Array.isArray(frames) || frames.length > 16 || frames.some(frame => !Number.isInteger(frame) || frame < 1 || frame > scene.durationFrames)) {
    throw new TypeError('Rig stability frames must be bounded one-based scene frames');
  }
  const width = project.settings?.width ?? renderDimensions.width, height = project.settings?.height ?? renderDimensions.height, fps = project.settings?.fps ?? 24;
  if (![width, height, fps].every(Number.isFinite) || width < 1 || height < 1 || fps <= 0 || fps > 120) {
    throw new RangeError('Rig stability requires valid project dimensions and FPS');
  }
  const findings = [];
  let footContactsChecked = 0, bonePairsChecked = 0, riggedInstances = 0;
  let truncated = false;
  const cameraFallback = { x: width / 2, y: height / 2, zoom: 1, rotation: 0 };
  const byCharacter = new Map(project.characters.map(character => [character.id, character]));
  const push = finding => {
    if (findings.length >= MAX_FINDINGS) { truncated = true; return; }
    findings.push(finding);
  };

  for (const [instanceIndex, instance] of scene.characters.entries()) {
    const character = byCharacter.get(instance.characterId);
    if (!character?.skeleton?.bones?.length) continue;
    if (character.skeleton.bones.length > 256) throw new RangeError('Rig stability supports at most 256 bones per character');
    riggedInstances += 1;
    const rig = character.skeleton, bones = rig.bones, boneById = new Map(bones.map(bone => [bone.id, bone]));
    const fallback = { x: width * (0.32 + instanceIndex * 0.24), y: height * 0.72, rotation: 0, scaleX: 1, scaleY: 1 };
    const footPins = (instance.constraints ?? []).filter(constraint => {
      if (constraint.type !== 'pin') return false;
      const child = boneById.get(constraint.childBoneId);
      return !!child && FOOT_PATTERN.test(child.id + ' ' + child.name);
    });

    for (const frame of frames) {
      const transform = sampleTrack(instance.keyframes, frame, ['x', 'y', 'rotation', 'scaleX', 'scaleY'], fallback, ['rotation']);
      const pose = evaluatePose(character, instance, frame, fps, transform);
      const readback = buildRigReadback(character, {
        instance, frame, poseByBoneId: pose, instanceFallback: fallback,
      });
      const worldBones = readback.worldSpace?.currentBones;
      if (!worldBones) continue;

      for (const constraint of footPins) {
        if (constraint.enabled === false || frame < (constraint.startFrame ?? 1) || frame > (constraint.endFrame ?? scene.durationFrames)) continue;
        const bone = boneById.get(constraint.childBoneId), actual = worldBones[constraint.childBoneId]?.end;
        if (!actual) continue;
        const target = constraint.targetSpace === 'character' ? transformPoint(constraint.target, transform) : constraint.target;
        const error = Math.hypot(actual.x - target.x, actual.y - target.y);
        footContactsChecked += 1;
        if (error > 2) push({
          type: 'foot_sliding', severity: 'medium', frame, characterId: instance.id,
          boneId: bone.id, target: { ...target }, actual: { ...actual }, error,
          message: 'The constrained foot endpoint deviates from its pinned world-space contact target.',
        });
      }

      const camera = sampleTrack(scene.camera?.keyframes, frame, ['x', 'y', 'zoom', 'rotation'], {
        ...cameraFallback, ...(scene.camera ?? {}),
      }, ['rotation']);
      const outside = [];
      for (const bone of bones) {
        const world = worldBones[bone.id];
        if (!world) continue;
        const points = [world.start, world.end];
        if (points.some(point => {
          const screen = cameraPoint(point, camera, width, height);
          return screen.x < 0 || screen.y < 0 || screen.x > width || screen.y > height;
        })) outside.push(bone.id);
      }
      if (outside.length) push({
        type: 'out_of_frame', severity: 'medium', frame, characterId: instance.id,
        boneIds: outside, count: outside.length,
        message: 'One or more evaluated skeleton endpoints fall outside the camera frame.',
      });

      for (let left = 0; left < bones.length; left += 1) {
        for (let right = left + 1; right < bones.length; right += 1) {
          const a = bones[left], b = bones[right];
          if (a.parentId === b.id || b.parentId === a.id || isAncestor(a, b, boneById) || isAncestor(b, a, boneById)) continue;
          const intersection = properSegmentIntersection(worldBones[a.id], worldBones[b.id]);
          bonePairsChecked += 1;
          if (intersection) push({
            type: 'bone_intersection', severity: 'low', frame, characterId: instance.id,
            boneIds: [a.id, b.id], point: intersection,
            message: 'Two non-hierarchical bone segments cross in the evaluated 2D rig.',
          });
          if (truncated) break;
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    if (truncated) break;
  }

  return {
    schemaVersion: 1,
    sampleFrames: [...frames],
    summary: {
      riggedInstances,
      footContactsChecked,
      footSlidingFindings: findings.filter(item => item.type === 'foot_sliding').length,
      boneIntersections: findings.filter(item => item.type === 'bone_intersection').length,
      outOfFrameFindings: findings.filter(item => item.type === 'out_of_frame').length,
      bonePairsChecked,
      findingCount: findings.length,
      truncated,
    },
    findings,
    limitations: [
      'Stability analysis uses the same bounded sample frames as the review pack; defects between samples can be missed.',
      'Foot sliding is measured only for explicit pin constraints on bones whose IDs or names identify a foot, ankle, paw or toe.',
      'Intersection checks cover 2D skeleton line segments, not skinned mesh triangles, clothing or props; some deliberate limb crossings may need artistic review.',
      'Out-of-frame checks project skeleton endpoints through the sampled 2D camera; raster bounds, mesh silhouettes and antialiasing margins are not measured.',
    ],
  };
}

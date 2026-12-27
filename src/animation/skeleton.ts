import type {
  Point,
  SkeletonBone,
  SkeletonPose,
  SkeletonPoseKeyframe,
  SkeletonRig,
  SecondaryMotionSetting,
  KeyframeEasing,
} from '../core/types';
import { applyEasing } from './interpolate';

export type BoneWorldTransform = {
  boneId: string;
  start: Point;
  end: Point;
  worldAngle: number;
  localRotation: number;
};

export type IKResult = {
  pose: SkeletonPose;
  requestedTarget: Point;
  actualEnd: Point;
  reachable: boolean;
  error: number;
};

export class SkeletonValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid skeleton rig: ${issues.join('; ')}`);
    this.name = 'SkeletonValidationError';
    this.issues = issues;
  }
}

const EPSILON = 1e-8;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

function isFinitePoint(point: Point): boolean {
  return !!point && typeof point === 'object' && Number.isFinite(point.x) && Number.isFinite(point.y);
}

function normalizeDegrees(angle: number): number {
  let result = angle % 360;
  if (result > 180) result -= 360;
  if (result < -180) result += 360;
  return result;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function vectorFromAngle(angleDegrees: number, length: number): Point {
  const angle = angleDegrees * DEG_TO_RAD;
  return { x: Math.cos(angle) * length, y: Math.sin(angle) * length };
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * Validates rig topology and numeric invariants. It does not mutate or reorder the rig.
 * Bone IDs must be unique, exactly one root must exist, and the hierarchy must be acyclic.
 */
export const SKELETON_LIMITS = {
  bones: 256,
  identifierLength: 128,
  poseEntries: 256,
} as const;

/**
 * Validates untrusted rig records without dereferencing malformed entries.
 * Resource ceilings keep recursive hierarchy validation bounded for imported projects.
 */
export function validateSkeleton(rig: SkeletonRig): string[] {
  if (!rig || typeof rig !== 'object' || Array.isArray(rig)) return ['rig must be an object'];
  if (!Array.isArray(rig.bones) || rig.bones.length === 0) {
    return ['bones must contain at least one bone'];
  }
  if (rig.bones.length > SKELETON_LIMITS.bones) {
    return [`bones must not exceed ${SKELETON_LIMITS.bones} records`];
  }

  const issues: string[] = [];
  if (typeof rig.rootBoneId !== 'string' || !rig.rootBoneId.trim() ||
      rig.rootBoneId.length > SKELETON_LIMITS.identifierLength) {
    issues.push('rootBoneId must be a non-empty bounded string');
  }

  const byId = new Map<string, SkeletonBone>();
  for (const [index, bone] of rig.bones.entries()) {
    if (!bone || typeof bone !== 'object' || Array.isArray(bone)) {
      issues.push(`bone at index ${index} must be an object`);
      continue;
    }

    if (typeof bone.id !== 'string' || !bone.id.trim() ||
        bone.id.length > SKELETON_LIMITS.identifierLength) {
      issues.push(`bone at index ${index} must have a non-empty bounded string id`);
    } else if (byId.has(bone.id)) {
      issues.push(`duplicate bone id "${bone.id}"`);
    } else {
      byId.set(bone.id, bone);
    }

    if (typeof bone.name !== 'string' || !bone.name.trim() ||
        bone.name.length > SKELETON_LIMITS.identifierLength) {
      issues.push(`bone "${typeof bone.id === 'string' ? bone.id : index}" must have a non-empty bounded name`);
    }
    if (bone.parentId !== null &&
        (typeof bone.parentId !== 'string' || bone.parentId.length > SKELETON_LIMITS.identifierLength)) {
      issues.push(`bone "${typeof bone.id === 'string' ? bone.id : index}" has an invalid parent identifier`);
    }
    if (!Number.isFinite(bone.length) || bone.length <= 0) issues.push(`bone "${typeof bone.id === 'string' ? bone.id : index}" length must be finite and positive`);
    if (!Number.isFinite(bone.restAngle)) issues.push(`bone "${typeof bone.id === 'string' ? bone.id : index}" restAngle must be finite`);
    if (!Number.isFinite(bone.rotation)) issues.push(`bone "${typeof bone.id === 'string' ? bone.id : index}" rotation must be finite`);
    if (!Number.isFinite(bone.minRotation) || !Number.isFinite(bone.maxRotation) ||
        bone.minRotation < -180 || bone.maxRotation > 180 || bone.minRotation > bone.maxRotation) {
      issues.push(`bone "${typeof bone.id === 'string' ? bone.id : index}" has invalid rotation limits`);
    }
    if (bone.attachment !== undefined &&
        (!Number.isFinite(bone.attachment) || bone.attachment < 0 || bone.attachment > 1)) {
      issues.push(`bone "${typeof bone.id === 'string' ? bone.id : index}" attachment must be between 0 and 1`);
    }
  }

  const root = typeof rig.rootBoneId === 'string' ? byId.get(rig.rootBoneId) : undefined;
  if (!root) issues.push(`root bone "${String(rig.rootBoneId)}" does not exist`);
  const roots = rig.bones.filter((bone) => bone && typeof bone === 'object' && bone.parentId === null);
  if (roots.length !== 1) issues.push('rig must contain exactly one root bone');
  if (root && root.parentId !== null) issues.push('rootBoneId must reference a bone without a parent');

  for (const bone of rig.bones) {
    if (!bone || typeof bone !== 'object' || bone.parentId === null || typeof bone.parentId !== 'string') continue;
    if (bone.parentId === bone.id) issues.push(`bone "${bone.id}" cannot parent itself`);
    else if (!byId.has(bone.parentId)) issues.push(`bone "${bone.id}" references missing parent "${bone.parentId}"`);
  }

  // Three-colour DFS catches cycles, including disconnected cyclic components.
  // The bone ceiling above bounds recursion depth and total graph traversal.
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const current = state.get(id) ?? 0;
    if (current === 1) {
      issues.push(`cycle detected at bone "${id}"`);
      return;
    }
    if (current === 2) return;
    state.set(id, 1);
    const bone = byId.get(id);
    if (bone?.parentId && byId.has(bone.parentId)) visit(bone.parentId);
    state.set(id, 2);
  };
  for (const id of byId.keys()) visit(id);

  return [...new Set(issues)];
}

function orderedBones(rig: SkeletonRig): SkeletonBone[] {
  const byId = new Map(rig.bones.map((bone) => [bone.id, bone]));
  const visited = new Set<string>();
  const result: SkeletonBone[] = [];
  const visit = (bone: SkeletonBone): void => {
    if (visited.has(bone.id)) return;
    if (bone.parentId) {
      const parent = byId.get(bone.parentId);
      if (parent) visit(parent);
    }
    visited.add(bone.id);
    result.push(bone);
  };
  for (const bone of rig.bones) visit(bone);
  return result;
}

/**
 * Evaluates a rig in deterministic parent-first order.
 * Canvas coordinates are used: +X points right, +Y points down, positive angles are clockwise.
 */
export function evaluateSkeleton(
  rig: SkeletonRig,
  rootPosition: Point,
  pose: SkeletonPose = {},
): BoneWorldTransform[] {
  if (!isFinitePoint(rootPosition)) throw new TypeError('rootPosition must contain finite x/y values');
  const issues = validateSkeleton(rig);
  if (issues.length) throw new SkeletonValidationError(issues);

  if (!pose || typeof pose !== 'object' || Array.isArray(pose)) {
    throw new TypeError('pose must be an object keyed by bone identifiers');
  }
  const poseBoneIds: string[] = [];
  for (const boneId in pose) {
    if (!Object.prototype.hasOwnProperty.call(pose, boneId)) continue;
    if (poseBoneIds.length >= SKELETON_LIMITS.poseEntries) {
      throw new RangeError(`pose must not exceed ${SKELETON_LIMITS.poseEntries} bone rotations`);
    }
    if (!boneId || boneId.length > SKELETON_LIMITS.identifierLength) {
      throw new RangeError('pose contains an invalid bone identifier');
    }
    poseBoneIds.push(boneId);
  }

  const knownIds = new Set(rig.bones.map((bone) => bone.id));
  for (const boneId of poseBoneIds) {
    if (!knownIds.has(boneId)) throw new RangeError(`Pose references unknown bone "${boneId}"`);
    if (!Number.isFinite(pose[boneId])) throw new TypeError(`Pose rotation for "${boneId}" must be finite`);
  }

  const bonesById = new Map(rig.bones.map((bone) => [bone.id, bone]));
  const transforms = new Map<string, BoneWorldTransform>();
  for (const bone of orderedBones(rig)) {
    const requestedRotation = pose[bone.id] ?? bone.rotation;
    const localRotation = clamp(normalizeDegrees(requestedRotation), bone.minRotation, bone.maxRotation);
    const parent = bone.parentId ? transforms.get(bone.parentId) : undefined;
    const start: Point = parent ? { ...parent.end } : { ...rootPosition };

    // Child attachment is measured along the parent's segment, not from its endpoint.
    if (parent) {
      const parentBone = bonesById.get(parent.boneId)!;
      const attachment = bone.attachment ?? 1;
      const offset = vectorFromAngle(parent.worldAngle, parentBone.length * attachment);
      start.x = parent.start.x + offset.x;
      start.y = parent.start.y + offset.y;
    }

    const worldAngle = (parent?.worldAngle ?? 0) + bone.restAngle + localRotation;
    const offset = vectorFromAngle(worldAngle, bone.length);
    transforms.set(bone.id, {
      boneId: bone.id,
      start,
      end: { x: start.x + offset.x, y: start.y + offset.y },
      worldAngle,
      localRotation,
    });
  }
  return rig.bones.map((bone) => transforms.get(bone.id)!);
}

/** Returns a standard 16-segment biped rig with explicit joint limits. */
export function createHumanoidSkeleton(): SkeletonRig {
  const bone = (
    id: string,
    name: string,
    parentId: string | null,
    length: number,
    restAngle: number,
    minRotation: number,
    maxRotation: number,
    attachment?: number,
  ): SkeletonBone => ({
    id, name, parentId, length, restAngle, rotation: 0, minRotation, maxRotation,
    ...(attachment === undefined ? {} : { attachment }),
  });

  return {
    rootBoneId: 'pelvis',
    bones: [
      bone('pelvis', 'Таз', null, 46, 0, -20, 20),
      bone('torso', 'Туловище', 'pelvis', 104, -90, -18, 18, 0.5),
      bone('neck', 'Шея', 'torso', 20, -90, -25, 25, 0.92),
      bone('head', 'Голова', 'neck', 44, -90, -35, 35),
      bone('upper-arm-left', 'Плечо слева', 'torso', 48, -90, -95, 95, 0.82),
      bone('forearm-left', 'Предплечье слева', 'upper-arm-left', 42, 0, -135, 135),
      bone('hand-left', 'Кисть слева', 'forearm-left', 18, 0, -80, 80),
      bone('upper-arm-right', 'Плечо справа', 'torso', 48, 90, -95, 95, 0.82),
      bone('forearm-right', 'Предплечье справа', 'upper-arm-right', 42, 0, -135, 135),
      bone('hand-right', 'Кисть справа', 'forearm-right', 18, 0, -80, 80),
      bone('thigh-left', 'Бедро слева', 'pelvis', 65, 90, -75, 75, 0.25),
      bone('shin-left', 'Голень слева', 'thigh-left', 60, 0, -110, 110),
      bone('foot-left', 'Ступня слева', 'shin-left', 24, 90, -45, 45),
      bone('thigh-right', 'Бедро справа', 'pelvis', 65, 90, -75, 75, 0.75),
      bone('shin-right', 'Голень справа', 'thigh-right', 60, 0, -110, 110),
      bone('foot-right', 'Ступня справа', 'shin-right', 24, 90, -45, 45),
    ],
  };
}

/**
 * Solves a two-bone IK chain. The child must attach to the end of the parent segment.
 * If the target is unreachable, the solver returns the closest clamped pose and reports it.
 */
export function solveTwoBoneIK(
  rig: SkeletonRig,
  rootBoneId: string,
  childBoneId: string,
  rootPosition: Point,
  target: Point,
  currentPose: SkeletonPose = {},
  bendDirection: 1 | -1 = 1,
): IKResult {
  if (!isFinitePoint(target)) throw new TypeError('IK target must contain finite x/y values');
  const issues = validateSkeleton(rig);
  if (issues.length) throw new SkeletonValidationError(issues);

  const byId = new Map(rig.bones.map((bone) => [bone.id, bone]));
  const rootBone = byId.get(rootBoneId);
  const childBone = byId.get(childBoneId);
  if (!rootBone || !childBone) throw new RangeError('IK chain references an unknown bone');
  if (childBone.parentId !== rootBoneId) throw new RangeError('IK child must be a direct child of the root bone');
  if (Math.abs((childBone.attachment ?? 1) - 1) > EPSILON) {
    throw new RangeError('Two-bone IK currently requires the child attachment to be at the parent endpoint');
  }

  const basePose = { ...currentPose, [rootBoneId]: 0 };
  const baseTransforms = evaluateSkeleton(rig, rootPosition, basePose);
  const baseById = new Map(baseTransforms.map((transform) => [transform.boneId, transform]));
  const rootTransform = baseById.get(rootBoneId)!;
  const parentWorldAngle = rootBone.parentId
    ? baseById.get(rootBone.parentId)!.worldAngle
    : 0;
  const origin = rootTransform.start;
  const firstLength = rootBone.length;
  const secondLength = childBone.length;
  const rawDistance = distance(origin, target);
  const minReach = Math.abs(firstLength - secondLength);
  const maxReach = firstLength + secondLength;
  const reachable = rawDistance >= minReach - EPSILON && rawDistance <= maxReach + EPSILON;
  const safeDistance = clamp(rawDistance, Math.max(EPSILON, minReach + EPSILON), Math.max(EPSILON, maxReach - EPSILON));
  const targetAngle = Math.atan2(target.y - origin.y, target.x - origin.x);
  const cosine = clamp(
    (firstLength * firstLength + safeDistance * safeDistance - secondLength * secondLength) /
      (2 * firstLength * safeDistance),
    -1,
    1,
  );
  const offsetAngle = Math.acos(cosine);
  const desiredRootWorld = targetAngle - bendDirection * offsetAngle;
  const elbow = {
    x: origin.x + Math.cos(desiredRootWorld) * firstLength,
    y: origin.y + Math.sin(desiredRootWorld) * firstLength,
  };
  const desiredChildWorld = Math.atan2(target.y - elbow.y, target.x - elbow.x) * RAD_TO_DEG;
  const rootRotation = normalizeDegrees(desiredRootWorld * RAD_TO_DEG - parentWorldAngle - rootBone.restAngle);
  const childRotation = normalizeDegrees(desiredChildWorld - desiredRootWorld * RAD_TO_DEG - childBone.restAngle);
  const pose: SkeletonPose = {
    ...currentPose,
    [rootBoneId]: clamp(rootRotation, rootBone.minRotation, rootBone.maxRotation),
    [childBoneId]: clamp(childRotation, childBone.minRotation, childBone.maxRotation),
  };
  const actualEnd = evaluateSkeleton(rig, rootPosition, pose).find((transform) => transform.boneId === childBoneId)!.end;
  return {
    pose,
    requestedTarget: { ...target },
    actualEnd,
    reachable: reachable && distance(actualEnd, target) < 0.01,
    error: distance(actualEnd, target),
  };
}

/** Interpolates all supplied bone rotations using shortest-path angular interpolation. */
export function interpolateSkeletonPose(
  from: SkeletonPose,
  to: SkeletonPose,
  progress: number,
  easing: KeyframeEasing = 'linear',
): SkeletonPose {
  const t = applyEasing(progress, easing);
  const ids = new Set([...Object.keys(from), ...Object.keys(to)]);
  const result: SkeletonPose = {};
  for (const id of ids) {
    const start = from[id] ?? 0;
    const end = to[id] ?? 0;
    let delta = normalizeDegrees(end - start);
    result[id] = start + delta * t;
  }
  return result;
}

/** Evaluates sparse pose keyframes; absent bone values are treated as zero rotation. */
export function evaluatePoseKeyframes(
  keyframes: SkeletonPoseKeyframe[] | undefined,
  frame: number,
): SkeletonPose {
  if (!Number.isFinite(frame)) throw new TypeError('frame must be finite');
  if (keyframes === undefined) return {};
  if (!Array.isArray(keyframes) || keyframes.length > 1000) {
    throw new RangeError('Pose keyframes must be an array of at most 1,000 entries');
  }
  if (keyframes.length === 0) return {};
  const seenFrames = new Set<number>();
  for (const keyframe of keyframes) {
    if (!keyframe || !Number.isInteger(keyframe.frame) || keyframe.frame < 1 || seenFrames.has(keyframe.frame)) {
      throw new RangeError('Pose keyframes must use unique positive integer frames');
    }
    seenFrames.add(keyframe.frame);
    if (!keyframe.pose || typeof keyframe.pose !== 'object' || Array.isArray(keyframe.pose)) {
      throw new TypeError('Pose keyframe pose must be an object');
    }
    const entries = Object.entries(keyframe.pose);
    if (entries.length > SKELETON_LIMITS.poseEntries) {
      throw new RangeError(`Pose keyframe must not exceed ${SKELETON_LIMITS.poseEntries} bone rotations`);
    }
    for (const [boneId, rotation] of entries) {
      if (!boneId || boneId.length > SKELETON_LIMITS.identifierLength ||
          !Number.isFinite(rotation) || Math.abs(rotation) > 360_000) {
        throw new TypeError('Pose keyframe contains an invalid bone identifier or rotation');
      }
    }
    if (keyframe.easing !== undefined && !['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(keyframe.easing) && !(typeof keyframe.easing==='string' && /^cubic-bezier\(\s*-?(?:\d+\.?\d*|\.\d+)\s*,\s*-?(?:\d+\.?\d*|\.\d+)\s*,\s*-?(?:\d+\.?\d*|\.\d+)\s*,\s*-?(?:\d+\.?\d*|\.\d+)\s*\)$/.test(keyframe.easing))) {
      throw new TypeError('Unsupported pose keyframe easing');
    }
  }
  const ordered = [...keyframes].sort((a, b) => a.frame - b.frame);
  if (frame <= ordered[0].frame) return { ...ordered[0].pose };
  const last = ordered[ordered.length - 1];
  if (frame >= last.frame) return { ...last.pose };
  const rightIndex = ordered.findIndex((keyframe) => keyframe.frame >= frame);
  const left = ordered[rightIndex - 1];
  const right = ordered[rightIndex];
  const progress = (frame - left.frame) / (right.frame - left.frame);
  return interpolateSkeletonPose(left.pose, right.pose, progress, left.easing ?? 'linear');
}

export function evaluateSecondaryMotion(
  rig: SkeletonRig,
  basePose: SkeletonPose,
  frame: number,
  fps: number,
  settings: readonly SecondaryMotionSetting[] = [],
): SkeletonPose {
  if (!Number.isFinite(frame) || frame < 1 || !Number.isFinite(fps) || fps <= 0 || fps > 120) {
    throw new RangeError('Secondary motion requires a positive frame and FPS in (0, 120]');
  }
  if (!Array.isArray(settings) || settings.length > 16) {
    throw new RangeError('At most 16 secondary motion layers are supported');
  }

  const byId = new Map(rig.bones.map((bone) => [bone.id, bone]));
  const result = { ...basePose };

  for (const setting of settings) {
    if (!setting || !['breathing', 'idle', 'overlap'].includes(setting.type)) {
      throw new TypeError('Secondary motion type must be breathing, idle, or overlap');
    }
    if (!Number.isFinite(setting.amplitude) || setting.amplitude < 0 || setting.amplitude > 20) {
      throw new RangeError('Secondary motion amplitude must be finite and between 0 and 20 degrees');
    }
    if (!Number.isFinite(setting.frequency) || setting.frequency <= 0 || setting.frequency > 8) {
      throw new RangeError('Secondary motion frequency must be finite and in (0, 8] Hz');
    }
    if (setting.phase !== undefined && !Number.isFinite(setting.phase)) {
      throw new RangeError('Secondary motion phase must be finite when provided');
    }
    if (setting.boneIds !== undefined && (!Array.isArray(setting.boneIds) ||
        new Set(setting.boneIds).size !== setting.boneIds.length)) {
      throw new TypeError('Secondary motion boneIds must be an array of unique bone identifiers');
    }

    const selectedBoneIds = setting.boneIds?.length ? setting.boneIds : rig.bones.map((bone) => bone.id);
    for (const id of selectedBoneIds) {
      const bone = byId.get(id);
      if (!bone) throw new RangeError('Unknown secondary motion bone: ' + id);

      let depth = 0;
      let parent = bone;
      while (parent.parentId) {
        const next = byId.get(parent.parentId);
        if (!next) break;
        depth += 1;
        parent = next;
      }

      const gain = setting.type === 'breathing'
        ? (id.includes('torso') || id.includes('chest') ? 1 : id.includes('head') ? 0.25 : 0.12)
        : setting.type === 'idle'
          ? 0.45
          : 1 / (1 + depth * 0.35);
      const lag = setting.type === 'overlap' ? depth * 0.22 : 0;
      const phase = ((frame - 1) / fps) * Math.PI * 2 * setting.frequency +
        (setting.phase ?? 0) - lag;
      result[id] = (result[id] ?? 0) + Math.sin(phase) * setting.amplitude * gain;
    }
  }

  for (const bone of rig.bones) {
    result[bone.id] = clamp(result[bone.id] ?? bone.rotation, bone.minRotation, bone.maxRotation);
  }
  return result;
}
export function solveFootPlant(rig:SkeletonRig,upperBoneId:string,lowerBoneId:string,footBoneId:string,rootPosition:Point,plantedTarget:Point,currentPose:SkeletonPose={},bendDirection:1|-1=1):IKResult{
 const foot=rig.bones.find(b=>b.id===footBoneId),lower=rig.bones.find(b=>b.id===lowerBoneId);if(!foot||foot.parentId!==lowerBoneId||!lower||lower.parentId!==upperBoneId)throw new RangeError('Foot plant requires a direct upper/lower/foot bone chain');
 const ankle={x:plantedTarget.x-foot.length,y:plantedTarget.y},solved=solveTwoBoneIK(rig,upperBoneId,lowerBoneId,rootPosition,ankle,currentPose,bendDirection),lowerWorld=evaluateSkeleton(rig,rootPosition,solved.pose).find(b=>b.boneId===lowerBoneId)!,rotation=clamp(normalizeDegrees(-lowerWorld.worldAngle-foot.restAngle),foot.minRotation,foot.maxRotation),pose={...solved.pose,[footBoneId]:rotation},actualEnd=evaluateSkeleton(rig,rootPosition,pose).find(b=>b.boneId===footBoneId)!,error=distance(actualEnd.end,plantedTarget);
 return{...solved,pose,actualEnd:actualEnd.end,requestedTarget:{...plantedTarget},error,reachable:solved.reachable&&error<.01};
}

import type {
  Point,
  SkeletonBone,
  SkeletonPose,
  SkeletonPoseKeyframe,
  SkeletonRig,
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
  return Number.isFinite(point.x) && Number.isFinite(point.y);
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
export function validateSkeleton(rig: SkeletonRig): string[] {
  const issues: string[] = [];
  if (!rig || !Array.isArray(rig.bones) || rig.bones.length === 0) {
    return ['bones must contain at least one bone'];
  }

  const byId = new Map<string, SkeletonBone>();
  for (const bone of rig.bones) {
    if (!bone.id?.trim()) issues.push('bone id must be a non-empty string');
    else if (byId.has(bone.id)) issues.push(`duplicate bone id "${bone.id}"`);
    else byId.set(bone.id, bone);

    if (!bone.name?.trim()) issues.push(`bone "${bone.id}" must have a name`);
    if (!Number.isFinite(bone.length) || bone.length <= 0) issues.push(`bone "${bone.id}" length must be finite and positive`);
    if (!Number.isFinite(bone.restAngle)) issues.push(`bone "${bone.id}" restAngle must be finite`);
    if (!Number.isFinite(bone.rotation)) issues.push(`bone "${bone.id}" rotation must be finite`);
    if (!Number.isFinite(bone.minRotation) || !Number.isFinite(bone.maxRotation) || bone.minRotation > bone.maxRotation) {
      issues.push(`bone "${bone.id}" has invalid rotation limits`);
    }
    if (bone.attachment !== undefined && (!Number.isFinite(bone.attachment) || bone.attachment < 0 || bone.attachment > 1)) {
      issues.push(`bone "${bone.id}" attachment must be between 0 and 1`);
    }
  }

  const root = byId.get(rig.rootBoneId);
  if (!root) issues.push(`root bone "${rig.rootBoneId}" does not exist`);
  const roots = rig.bones.filter((bone) => bone.parentId === null);
  if (roots.length !== 1) issues.push('rig must contain exactly one root bone');
  if (root && root.parentId !== null) issues.push('rootBoneId must reference a bone without a parent');

  for (const bone of rig.bones) {
    if (bone.parentId === null) continue;
    if (bone.parentId === bone.id) issues.push(`bone "${bone.id}" cannot parent itself`);
    else if (!byId.has(bone.parentId)) issues.push(`bone "${bone.id}" references missing parent "${bone.parentId}"`);
  }

  // Three-colour DFS catches cycles, including disconnected cyclic components.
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
  for (const bone of rig.bones) visit(bone.id);

  return [...new Set(issues)];
}

function orderedBones(rig: SkeletonRig): SkeletonBone[] {
  const byId = new Map(rig.bones.map((bone) => [bone.id, bone]));
  const result: SkeletonBone[] = [];
  const visit = (bone: SkeletonBone): void => {
    if (result.some((entry) => entry.id === bone.id)) return;
    if (bone.parentId) {
      const parent = byId.get(bone.parentId);
      if (parent) visit(parent);
    }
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

  const knownIds = new Set(rig.bones.map((bone) => bone.id));
  for (const [boneId, rotation] of Object.entries(pose)) {
    if (!knownIds.has(boneId)) throw new RangeError(`Pose references unknown bone "${boneId}"`);
    if (!Number.isFinite(rotation)) throw new TypeError(`Pose rotation for "${boneId}" must be finite`);
  }

  const transforms = new Map<string, BoneWorldTransform>();
  for (const bone of orderedBones(rig)) {
    const requestedRotation = pose[bone.id] ?? bone.rotation;
    const localRotation = clamp(requestedRotation, bone.minRotation, bone.maxRotation);
    const parent = bone.parentId ? transforms.get(bone.parentId) : undefined;
    const start = parent
      ? {
          x: parent.start.x + Math.cos(parent.worldAngle * DEG_TO_RAD) * bone.parentId!.length * 0,
          y: parent.start.y,
        }
      : rootPosition;

    // Child attachment is measured along the parent's local segment, not its world origin.
    if (parent) {
      const parentBone = rig.bones.find((candidate) => candidate.id === bone.parentId)!;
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
  easing: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' = 'linear',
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
  if (!keyframes?.length) return {};
  const ordered = [...keyframes].sort((a, b) => a.frame - b.frame);
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].frame === ordered[index - 1].frame) {
      throw new RangeError(`Duplicate pose keyframe at frame ${ordered[index].frame}`);
    }
  }
  if (frame <= ordered[0].frame) return { ...ordered[0].pose };
  const last = ordered[ordered.length - 1];
  if (frame >= last.frame) return { ...last.pose };
  const rightIndex = ordered.findIndex((keyframe) => keyframe.frame >= frame);
  const left = ordered[rightIndex - 1];
  const right = ordered[rightIndex];
  const progress = (frame - left.frame) / (right.frame - left.frame);
  return interpolateSkeletonPose(left.pose, right.pose, progress, left.easing ?? 'linear');
}

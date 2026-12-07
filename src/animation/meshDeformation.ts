import type { CharacterDNA, Point, SkinPolygon, SkeletonPose } from '../core/types';
import { evaluateSkeleton } from './skeleton';

export type DeformedSkinVertex = Point & { id: string };
export type DeformedCharacterMesh = { vertices: DeformedSkinVertex[]; polygons: SkinPolygon[] };

export class SkinningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkinningError';
  }
}

const toRadians = (degrees: number): number => degrees * Math.PI / 180;

function exceedsOwnKeyLimit(value: Record<string, unknown>, limit: number): boolean {
  let count = 0;
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key) && ++count > limit) return true;
  }
  return false;
}

const SKINNING_LIMITS = {
  vertices: 20_000,
  polygons: 10_000,
  polygonReferences: 100_000,
  polygonVertices: 512,
  influencesPerVertex: 8,
  coordinateMagnitude: 100_000,
  strokeWidth: 64,
  identifierLength: 128,
} as const;

/** Convert a point from character bind-space into a bone's local coordinate frame. */
function inverseBoneTransform(point: Point, start: Point, angle: number): Point {
  const radians = -toRadians(angle);
  const dx = point.x - start.x;
  const dy = point.y - start.y;
  return { x: dx * Math.cos(radians) - dy * Math.sin(radians), y: dx * Math.sin(radians) + dy * Math.cos(radians) };
}

/** Apply a bone's current world transform to a bone-local point. */
function applyBoneTransform(point: Point, start: Point, angle: number, longitudinalScale = 1): Point {
  const radians = toRadians(angle);
  const scaledX = point.x * longitudinalScale;
  return { x: start.x + scaledX * Math.cos(radians) - point.y * Math.sin(radians), y: start.y + scaledX * Math.sin(radians) + point.y * Math.cos(radians) };
}

/**
 * Linear-blend skinning for Character DNA vector meshes.
 * Vertex coordinates are authored in the character's bind pose; influence weights
 * are normalized at evaluation time so imported files tolerate small rounding drift.
 */
export function deformCharacterMesh(
  character: CharacterDNA,
  rootPosition: Point,
  pose: SkeletonPose = {},
): DeformedCharacterMesh {
  const mesh = character.mesh;
  if (!mesh) return { vertices: [], polygons: [] };
  if (!character.skeleton) throw new SkinningError('A weighted mesh requires a character skeleton');
  if (!character.proportions || typeof character.proportions !== 'object' ||
      Array.isArray(character.proportions) ||
      !Number.isFinite(rootPosition?.x) || !Number.isFinite(rootPosition?.y) ||
      !pose || typeof pose !== 'object' || Array.isArray(pose) ||
      exceedsOwnKeyLimit(pose, 256) ||
      Object.keys(pose).some(id => id.length === 0 || id.length > 128 || !Number.isFinite(pose[id]))) {
    throw new SkinningError('Character proportions, root position or pose are malformed');
  }
  if (typeof character.skeleton.rootBoneId !== 'string' ||
      !Array.isArray(character.skeleton.bones) ||
      character.skeleton.bones.length > 256 ||
      character.skeleton.bones.some(bone => !bone || typeof bone !== 'object' ||
        typeof bone.id !== 'string' || bone.id.length === 0 || bone.id.length > 128 ||
        typeof bone.name !== 'string' || bone.name.length > 128 ||
        (bone.parentId !== null && (typeof bone.parentId !== 'string' || bone.parentId.length > 128)))) {
    throw new SkinningError('Character skeleton is malformed or exceeds the rig resource budget');
  }
  if (!Array.isArray(mesh.vertices) || !Array.isArray(mesh.polygons) ||
      mesh.vertices.length > SKINNING_LIMITS.vertices || mesh.polygons.length > SKINNING_LIMITS.polygons) {
    throw new SkinningError('Mesh structure is invalid or exceeds the skinning resource budget');
  }

  let polygonReferences = 0;
  const polygonIds = new Set<string>();
  const vertexIds = new Set<string>();
  for (const vertex of mesh.vertices) {
    if (!vertex || typeof vertex.id !== 'string' || !vertex.id.trim() ||
        vertex.id.length > SKINNING_LIMITS.identifierLength || vertexIds.has(vertex.id) ||
        !Number.isFinite(vertex.x) || !Number.isFinite(vertex.y) ||
        Math.abs(vertex.x) > SKINNING_LIMITS.coordinateMagnitude ||
        Math.abs(vertex.y) > SKINNING_LIMITS.coordinateMagnitude ||
        !vertex.weights || typeof vertex.weights !== 'object' || Array.isArray(vertex.weights)) {
      throw new SkinningError('Mesh contains a malformed or duplicate vertex');
    }
    vertexIds.add(vertex.id);
    if (!exceedsOwnKeyLimit(vertex.weights, SKINNING_LIMITS.influencesPerVertex) &&
        !Object.keys(vertex.weights).some(id => id.length === 0 || id.length > SKINNING_LIMITS.identifierLength)) {
      if (Object.keys(vertex.weights).length === 0) {
        throw new SkinningError(`Vertex "${vertex.id}" has no bone influences`);
      }
    } else {
      throw new SkinningError(`Vertex "${vertex.id}" exceeds the skinning influence budget`);
    }
  }
  for (const polygon of mesh.polygons) {
    if (!polygon || typeof polygon.id !== 'string' || !polygon.id.trim() ||
        polygon.id.length > SKINNING_LIMITS.identifierLength || polygonIds.has(polygon.id) ||
        !Array.isArray(polygon.vertexIds) || polygon.vertexIds.length < 3 ||
        polygon.vertexIds.length > SKINNING_LIMITS.polygonVertices ||
        !Number.isInteger(polygon.layer) || polygon.layer < 0 ||
        !Number.isFinite(polygon.strokeWidth) || polygon.strokeWidth < 0 ||
        polygon.strokeWidth > SKINNING_LIMITS.strokeWidth ||
        typeof polygon.fill !== 'string' || typeof polygon.stroke !== 'string') {
      throw new SkinningError('Mesh contains a malformed polygon or exceeds the topology budget');
    }
    polygonIds.add(polygon.id);
    polygonReferences += polygon.vertexIds.length;
    if (polygonReferences > SKINNING_LIMITS.polygonReferences ||
        new Set(polygon.vertexIds).size !== polygon.vertexIds.length ||
        polygon.vertexIds.some(id => typeof id !== 'string' || id.length === 0 ||
          id.length > SKINNING_LIMITS.identifierLength || !vertexIds.has(id))) {
      throw new SkinningError(`Polygon "${polygon.id}" has invalid vertex references`);
    }
  }

  const safeScale = (value: number) => Math.max(0.25, Math.min(3, Number.isFinite(value) ? value : 1));
  const headScale = safeScale(character.proportions.headScale);
  const torsoScale = safeScale(character.proportions.torsoScale);
  const limbScale = safeScale(character.proportions.limbScale);
  const scaledRig = {
    ...character.skeleton,
    bones: character.skeleton.bones.map(bone => ({
      ...bone,
      length: bone.length * (bone.id === 'head' ? headScale : bone.id === 'torso' ? torsoScale : limbScale),
    })),
  };
  // Mesh coordinates are authored against the Character DNA's original bind pose.
  // Evaluate bind transforms before applying proportions, then map each local bone-space
  // point into the proportion-adjusted animated rig. Longitudinal scaling stretches the
  // bone axis while preserving the perpendicular thickness of the authored mesh.
  let bind: ReturnType<typeof evaluateSkeleton>;
  let current: ReturnType<typeof evaluateSkeleton>;
  try {
    bind = evaluateSkeleton(character.skeleton, { x: 0, y: 0 }, {});
    current = evaluateSkeleton(scaledRig, rootPosition, pose);
  } catch (error) {
    throw new SkinningError(error instanceof Error
      ? `Character rig evaluation failed: ${error.message}`
      : 'Character rig evaluation failed');
  }
  const bindById = new Map(bind.map(bone => [bone.boneId, bone]));
  const currentById = new Map(current.map(bone => [bone.boneId, bone]));
  const originalLengths = new Map(character.skeleton.bones.map(bone => [bone.id, bone.length]));
  const adjustedLengths = new Map(scaledRig.bones.map(bone => [bone.id, bone.length]));
  const deformed = mesh.vertices.map(vertex => {
    if (!Number.isFinite(vertex.x) || !Number.isFinite(vertex.y)) throw new SkinningError(`Vertex "${vertex.id}" has non-finite coordinates`);
    const influences = Object.entries(vertex.weights);
    const total = influences.reduce((sum, [, weight]) => sum + weight, 0);
    if (!influences.length || !Number.isFinite(total) || total <= 0) throw new SkinningError(`Vertex "${vertex.id}" has no valid bone influences`);
    let x = 0;
    let y = 0;
    for (const [boneId, weight] of influences) {
      if (!Number.isFinite(weight) || weight < 0) throw new SkinningError(`Vertex "${vertex.id}" has an invalid weight for "${boneId}"`);
      if (weight === 0) continue;
      const bindBone = bindById.get(boneId);
      const currentBone = currentById.get(boneId);
      if (!bindBone || !currentBone) throw new SkinningError(`Vertex "${vertex.id}" references unknown bone "${boneId}"`);
      const local = inverseBoneTransform(vertex, bindBone.start, bindBone.worldAngle);
      const originalLength = originalLengths.get(boneId)!;
      const adjustedLength = adjustedLengths.get(boneId)!;
      const longitudinalScale = adjustedLength / originalLength;
      const world = applyBoneTransform(local, currentBone.start, currentBone.worldAngle, longitudinalScale);
      const normalizedWeight = weight / total;
      x += world.x * normalizedWeight;
      y += world.y * normalizedWeight;
    }
    return { id: vertex.id, x, y };
  });
  return { vertices: deformed, polygons: [...mesh.polygons].sort((a, b) => a.layer - b.layer || a.id.localeCompare(b.id)) };
}

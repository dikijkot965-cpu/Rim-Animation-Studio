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

/** Convert a point from character bind-space into a bone's local coordinate frame. */
function inverseBoneTransform(point: Point, start: Point, angle: number): Point {
  const radians = -toRadians(angle);
  const dx = point.x - start.x;
  const dy = point.y - start.y;
  return { x: dx * Math.cos(radians) - dy * Math.sin(radians), y: dx * Math.sin(radians) + dy * Math.cos(radians) };
}

/** Apply a bone's current world transform to a bone-local point. */
function applyBoneTransform(point: Point, start: Point, angle: number): Point {
  const radians = toRadians(angle);
  return { x: start.x + point.x * Math.cos(radians) - point.y * Math.sin(radians), y: start.y + point.x * Math.sin(radians) + point.y * Math.cos(radians) };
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
  const bind = evaluateSkeleton(scaledRig, { x: 0, y: 0 }, {});
  const current = evaluateSkeleton(scaledRig, rootPosition, pose);
  const bindById = new Map(bind.map(bone => [bone.boneId, bone]));
  const currentById = new Map(current.map(bone => [bone.boneId, bone]));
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
      const world = applyBoneTransform(local, currentBone.start, currentBone.worldAngle);
      const normalizedWeight = weight / total;
      x += world.x * normalizedWeight;
      y += world.y * normalizedWeight;
    }
    return { id: vertex.id, x, y };
  });
  return { vertices: deformed, polygons: [...mesh.polygons].sort((a, b) => a.layer - b.layer || a.id.localeCompare(b.id)) };
}

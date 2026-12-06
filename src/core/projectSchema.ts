import { z } from 'zod';

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
const objectKeyframeSchema = z.object({ id: z.string().min(1), frame: z.number().int().positive(), x: z.number().finite(), y: z.number().finite(), rotation: z.number().finite(), scaleX: z.number().positive(), scaleY: z.number().positive(), opacity: z.number().min(0).max(1), easing: z.enum(['linear', 'ease-in', 'ease-out', 'ease-in-out']).optional() });
const drawingObjectSchema = z.object({
  id: z.string().min(1), kind: z.enum(['path', 'ellipse', 'rect']),
  points: z.array(pointSchema).optional(), x: z.number().finite(), y: z.number().finite(),
  width: z.number().finite(), height: z.number().finite(), stroke: z.string(), fill: z.string(),
  strokeWidth: z.number().nonnegative().finite(), opacity: z.number().min(0).max(1), keyframes: z.array(objectKeyframeSchema).optional()
});
const layerSchema = z.object({ id: z.string().min(1), name: z.string(), visible: z.boolean(), locked: z.boolean(), opacity: z.number().min(0).max(1), objects: z.array(drawingObjectSchema) });
const keyframeSchema = z.object({ id: z.string().min(1), frame: z.number().int().positive(), x: z.number().finite(), y: z.number().finite(), rotation: z.number().finite(), scaleX: z.number().finite(), scaleY: z.number().finite() });
const skeletonBoneSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  parentId: z.string().min(1).nullable(),
  length: z.number().positive().finite(),
  restAngle: z.number().finite(),
  rotation: z.number().finite(),
  minRotation: z.number().finite(),
  maxRotation: z.number().finite(),
  attachment: z.number().min(0).max(1).optional(),
}).refine((bone) => bone.minRotation <= bone.maxRotation, {
  message: 'minRotation must be less than or equal to maxRotation',
});
const skeletonRigSchema = z.object({
  rootBoneId: z.string().min(1),
  bones: z.array(skeletonBoneSchema).min(1),
});
const poseKeyframeSchema = z.object({
  id: z.string().min(1),
  frame: z.number().int().positive(),
  pose: z.record(z.number().finite()),
  easing: z.enum(['linear', 'ease-in', 'ease-out', 'ease-in-out']).optional(),
});
const characterSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), description: z.string(), palette: z.array(z.string()),
  locked: z.boolean(), referenceAssetIds: z.array(z.string()),
  proportions: z.object({ headScale: z.number().positive(), torsoScale: z.number().positive(), limbScale: z.number().positive() }),
  appearance: z.object({ hair: z.string(), eyes: z.string(), clothing: z.string(), accessories: z.array(z.string()) }),
  skeleton: skeletonRigSchema.optional(),
});
const sceneCharacterSchema = z.object({ id: z.string().min(1), characterId: z.string().min(1), name: z.string(), keyframes: z.array(keyframeSchema), poseKeyframes: z.array(poseKeyframeSchema).optional() });
const sceneSchema = z.object({ id: z.string().min(1), name: z.string(), durationFrames: z.number().int().positive(), background: z.string(), layers: z.array(layerSchema), characters: z.array(sceneCharacterSchema) });
export const projectSchema = z.object({
  format: z.literal('rimanim'), schemaVersion: z.literal(1), id: z.string().min(1), name: z.string().min(1),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(),
  settings: z.object({ width: z.number().int().positive().max(7680), height: z.number().int().positive().max(4320), fps: z.number().positive().max(120) }),
  characters: z.array(characterSchema), scenes: z.array(sceneSchema).min(1)
});

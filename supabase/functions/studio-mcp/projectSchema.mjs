// Shared runtime schema for the editor and MCP server.
import { z } from 'zod';
import { validateRigConstraints } from './_shared/src/animation/constraints.mjs';

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
const cubicBezierPattern = /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/;
const keyframeEasingSchema = z.string().refine(value => {
  if (['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(value)) return true;
  const match = cubicBezierPattern.exec(value);
  if (!match) return false;
  const [x1, y1, x2, y2] = match.slice(1).map(Number);
  return [x1, y1, x2, y2].every(Number.isFinite)
    && x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1
    && Math.abs(y1) <= 10 && Math.abs(y2) <= 10;
}, 'Unsupported keyframe easing');
const objectKeyframeSchema = z.object({ id: z.string().min(1), frame: z.number().int().positive(), x: z.number().finite().min(-100_000).max(100_000), y: z.number().finite().min(-100_000).max(100_000), rotation: z.number().finite().min(-100_000).max(100_000), scaleX: z.number().finite().min(-100).max(100).refine(value => Math.abs(value) >= 0.01), scaleY: z.number().finite().min(-100).max(100).refine(value => Math.abs(value) >= 0.01), opacity: z.number().min(0).max(1), easing: keyframeEasingSchema.optional() });
const objectKeyframesSchema = z.array(objectKeyframeSchema).max(1000).superRefine((keys, context) => {
  const frames = new Set(); const ids = new Set();
  keys.forEach((key, index) => {
    if (frames.has(key.frame)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'frame'], message: `Duplicate object keyframe frame: ${key.frame}` });
    if (ids.has(key.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'id'], message: `Duplicate object keyframe id: ${key.id}` });
    frames.add(key.frame); ids.add(key.id);
  });
});
const drawingObjectSchema = z.object({
  id: z.string().min(1), kind: z.enum(['path', 'ellipse', 'rect', 'image']), assetId: z.string().min(1).max(120).optional(),
  points: z.array(pointSchema).optional(), x: z.number().finite(), y: z.number().finite(),
  width: z.number().finite(), height: z.number().finite(), stroke: z.string(), fill: z.string(),
  strokeWidth: z.number().nonnegative().finite(), opacity: z.number().min(0).max(1),
  frameStart: z.number().int().positive().optional(), frameEnd: z.number().int().positive().optional(),
  keyframes: objectKeyframesSchema.optional()
}).superRefine((object, context) => {
  if (object.kind === 'image' && !object.assetId) context.addIssue({ code: z.ZodIssueCode.custom, path: ['assetId'], message: 'Image drawing objects require an assetId' });
  if (object.kind !== 'image' && object.assetId !== undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: ['assetId'], message: 'Only image drawing objects may reference an asset' });
});
const base64RgbaSchema = z.string().max(11184812).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
const rasterTileSchema = z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), data: z.string().max(87384).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/) });
const rasterCelSchema = z.union([
  z.object({ id: z.string().min(1), frame: z.number().int().positive(), width: z.number().int().positive().max(3840), height: z.number().int().positive().max(2160), format: z.literal('rgba8'), data: base64RgbaSchema }).superRefine((cel, context) => {
    if (cel.width * cel.height > 2097152) context.addIssue({ code: z.ZodIssueCode.custom, path: ['width'], message: 'Raster cel exceeds the 2,097,152-pixel budget' });
    if (cel.data.length !== 4 * Math.ceil(cel.width * cel.height * 4 / 3)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['data'], message: 'RGBA payload length does not match cel dimensions' });
  }),
  z.object({ id: z.string().min(1), frame: z.number().int().positive(), width: z.number().int().positive().max(3840), height: z.number().int().positive().max(2160), format: z.literal('rgba8-tiles'), tileSize: z.literal(128), tiles: z.array(rasterTileSchema).max(510) }).superRefine((cel, context) => {
    if (cel.width * cel.height > 2097152) context.addIssue({ code: z.ZodIssueCode.custom, path: ['width'], message: 'Raster cel exceeds the 2,097,152-pixel budget' });
    const columns = Math.ceil(cel.width / 128), rows = Math.ceil(cel.height / 128), seen = new Set();
    cel.tiles.forEach((tile, index) => {
      if (tile.x >= columns || tile.y >= rows) { context.addIssue({ code: z.ZodIssueCode.custom, path: ['tiles', index], message: 'Raster tile coordinate is outside cel bounds' }); return; }
      const key = `${tile.x}:${tile.y}`;
      if (seen.has(key)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['tiles', index], message: 'Duplicate raster tile coordinate' });
      seen.add(key);
      const tileWidth = Math.min(128, cel.width - tile.x * 128), tileHeight = Math.min(128, cel.height - tile.y * 128);
      const expectedBytes = tileWidth * tileHeight * 4;
      if (tile.data.length !== 4 * Math.ceil(expectedBytes / 3)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['tiles', index, 'data'], message: 'Raster tile RGBA byte length does not match tile dimensions' });
    });
  })
]);
const layerSchema = z.object({ id: z.string().min(1), name: z.string(), visible: z.boolean(), locked: z.boolean(), opacity: z.number().min(0).max(1), objects: z.array(drawingObjectSchema), rasterCels: z.array(rasterCelSchema).max(10800).optional(), zIndex: z.number().int().min(-100_000).max(100_000).optional() });
const keyframeSchema = z.object({ id: z.string().min(1), frame: z.number().int().positive(), x: z.number().finite().min(-100_000).max(100_000), y: z.number().finite().min(-100_000).max(100_000), rotation: z.number().finite().min(-100_000).max(100_000), scaleX: z.number().finite().min(-100).max(100), scaleY: z.number().finite().min(-100).max(100), easing: keyframeEasingSchema.optional() });
const characterKeyframesSchema = z.array(keyframeSchema).max(1000).superRefine((keys, context) => {
  const frames = new Set(); const ids = new Set();
  keys.forEach((key, index) => {
    if (frames.has(key.frame)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'frame'], message: `Duplicate character keyframe frame: ${key.frame}` });
    if (ids.has(key.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'id'], message: `Duplicate character keyframe id: ${key.id}` });
    frames.add(key.frame); ids.add(key.id);
  });
});
const skeletonBoneSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  parentId: z.string().min(1).nullable(),
  length: z.number().positive().finite(),
  restAngle: z.number().finite(),
  rotation: z.number().finite(),
  minRotation: z.number().min(-180).max(180).finite(),
  maxRotation: z.number().min(-180).max(180).finite(),
  attachment: z.number().min(0).max(1).optional(),
}).refine((bone) => bone.minRotation <= bone.maxRotation, {
  message: 'minRotation must be less than or equal to maxRotation',
});
const skeletonRigSchema = z.object({
  rootBoneId: z.string().min(1),
  bones: z.array(skeletonBoneSchema).min(1),
}).superRefine((rig, context) => {
  const indices = new Map();
  rig.bones.forEach((bone, index) => {
    if (indices.has(bone.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['bones', index, 'id'], message: `Duplicate bone id: ${bone.id}` });
    } else {
      indices.set(bone.id, index);
    }
  });

  const roots = rig.bones.filter((bone) => bone.parentId === null);
  if (roots.length !== 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['bones'], message: 'A skeleton must have exactly one root bone' });
  }
  const root = rig.bones.find((bone) => bone.id === rig.rootBoneId);
  if (!root || root.parentId !== null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['rootBoneId'], message: 'rootBoneId must reference the unique root bone' });
  }

  rig.bones.forEach((bone, index) => {
    if (bone.parentId !== null && !indices.has(bone.parentId)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['bones', index, 'parentId'], message: `Unknown parent id: ${bone.parentId}` });
    }
  });

  const state = new Map();
  const visit = (id) => {
    const current = state.get(id) ?? 0;
    if (current === 1) {
      const index = indices.get(id) ?? 0;
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['bones', index, 'parentId'], message: `Skeleton cycle detected at ${id}` });
      return;
    }
    if (current === 2) return;
    state.set(id, 1);
    const bone = rig.bones[indices.get(id) ?? -1];
    if (bone?.parentId && indices.has(bone.parentId)) visit(bone.parentId);
    state.set(id, 2);
  };
  for (const bone of rig.bones) visit(bone.id);
});
const poseKeyframeSchema = z.object({
  id: z.string().min(1).max(128),
  frame: z.number().int().positive(),
  pose: z.record(z.string().min(1).max(128), z.number().finite().min(-360_000).max(360_000)).refine(pose => Object.keys(pose).length <= 256, 'A pose keyframe cannot exceed 256 bone rotations'),
  easing: keyframeEasingSchema.optional(),
});
const motionTransformKeyframeSchema = z.object({
  id: z.string().min(1), frame: z.number().int().positive(),
  dx: z.number().finite().min(-100_000).max(100_000), dy: z.number().finite().min(-100_000).max(100_000),
  rotation: z.number().finite().min(-360_000).max(360_000),
  scaleX: z.number().finite().min(0.01).max(100), scaleY: z.number().finite().min(0.01).max(100),
  easing: keyframeEasingSchema.optional(),
});
const motionTransformKeyframesSchema = z.array(motionTransformKeyframeSchema).max(1000).superRefine((keys, context) => {
  const frames = new Set(); const ids = new Set();
  keys.forEach((key, index) => {
    if (frames.has(key.frame)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'frame'], message: 'Duplicate motion transform frame' });
    if (ids.has(key.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'id'], message: 'Duplicate motion transform key ID' });
    frames.add(key.frame); ids.add(key.id);
  });
});
const motionPoseKeyframesSchema = z.array(poseKeyframeSchema).max(1000).superRefine((keys, context) => {
  const frames = new Set(); const ids = new Set();
  keys.forEach((key, index) => {
    if (frames.has(key.frame)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'frame'], message: 'Duplicate motion pose frame' });
    if (ids.has(key.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'id'], message: 'Duplicate motion pose key ID' });
    frames.add(key.frame); ids.add(key.id);
  });
});
export const motionClipSchema = z.object({
  id: z.string().min(1).max(128), name: z.string().min(1).max(120), description: z.string().max(2000),
  durationFrames: z.number().int().positive().max(10800), loopable: z.boolean(),
  transformKeyframes: motionTransformKeyframesSchema, poseKeyframes: motionPoseKeyframesSchema,
}).superRefine((clip, context) => {
  if (!clip.name.trim()) context.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: 'Motion clip name cannot be blank' });
  if (!clip.transformKeyframes.length && !clip.poseKeyframes.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ['transformKeyframes'], message: 'Motion clip must contain a transform or pose track' });
  for (const [trackName, keys] of [['transformKeyframes', clip.transformKeyframes], ['poseKeyframes', clip.poseKeyframes]]) {
    if (keys.length && keys[0].frame !== 1) context.addIssue({ code: z.ZodIssueCode.custom, path: [trackName, 0, 'frame'], message: 'Motion tracks must start at frame 1 for deterministic application' });
    keys.forEach((key, index) => {
      if (key.frame > clip.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: [trackName, index, 'frame'], message: 'Motion keyframe exceeds clip duration' });
    });
  }
});
const poseKeyframesSchema = z.array(poseKeyframeSchema).max(1000).superRefine((keyframes, context) => {
  const frames = new Set();
  const ids = new Set();
  keyframes.forEach((keyframe, index) => {
    if (frames.has(keyframe.frame)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'frame'], message: `Duplicate pose keyframe frame: ${keyframe.frame}` });
    }
    if (ids.has(keyframe.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'id'], message: `Duplicate pose keyframe id: ${keyframe.id}` });
    }
    frames.add(keyframe.frame);
    ids.add(keyframe.id);
  });
});
const skinVertexSchema = z.object({
  id: z.string().min(1).max(128), x: z.number().finite().min(-100_000).max(100_000), y: z.number().finite().min(-100_000).max(100_000),
  weights: z.record(z.number().min(0).max(1).finite()).refine(
    weights => Object.keys(weights).length > 0 && Object.values(weights).some(weight => weight > 0),
    'A skin vertex must have at least one positive bone weight',
  ),
});
const skinPolygonSchema = z.object({
  id: z.string().min(1).max(128), vertexIds: z.array(z.string().min(1).max(128)).min(3).max(512),
  fill: z.string().max(80), stroke: z.string().max(80), strokeWidth: z.number().nonnegative().finite().max(64), layer: z.number().int().nonnegative(),
});
const characterMeshSchema = z.object({
  vertices: z.array(skinVertexSchema).max(20_000),
  polygons: z.array(skinPolygonSchema).max(10_000),
}).superRefine((mesh, context) => {
  const vertexIds = new Set();
  let polygonReferences = 0;
  mesh.vertices.forEach((vertex, index) => {
    if (Object.keys(vertex.weights).length > 8) context.addIssue({ code: z.ZodIssueCode.custom, path: ['vertices', index, 'weights'], message: 'A skin vertex cannot have more than 8 bone influences' });
    if (vertexIds.has(vertex.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['vertices', index, 'id'], message: `Duplicate skin vertex id: ${vertex.id}` });
    vertexIds.add(vertex.id);
  });
  const polygonIds = new Set();
  mesh.polygons.forEach((polygon, index) => {
    if (polygonIds.has(polygon.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['polygons', index, 'id'], message: `Duplicate skin polygon id: ${polygon.id}` });
    polygonIds.add(polygon.id);
    polygonReferences += polygon.vertexIds.length;
    if (polygonReferences > 100_000) context.addIssue({ code: z.ZodIssueCode.custom, path: ['polygons', index, 'vertexIds'], message: 'Mesh exceeds the 100,000 polygon-reference budget' });
    if (new Set(polygon.vertexIds).size !== polygon.vertexIds.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ['polygons', index, 'vertexIds'], message: 'A polygon cannot repeat a vertex' });
    polygon.vertexIds.forEach((id, vertexIndex) => {
      if (!vertexIds.has(id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['polygons', index, 'vertexIds', vertexIndex], message: `Unknown skin vertex id: ${id}` });
    });
  });
});
const characterSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), description: z.string(), palette: z.array(z.string()),
  locked: z.boolean(), referenceAssetIds: z.array(z.string()),
  revision: z.number().int().positive().max(1000000).optional(),
  voiceProfileId: z.string().min(1).max(80).optional(),
  proportions: z.object({ headScale: z.number().positive(), torsoScale: z.number().positive(), limbScale: z.number().positive() }),
  appearance: z.object({ hair: z.string(), eyes: z.string(), clothing: z.string(), accessories: z.array(z.string()) }),
  skeleton: skeletonRigSchema.optional(),
  mesh: characterMeshSchema.optional(),
  poseLibrary: z.array(z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(80), description: z.string().max(500), pose: z.record(z.string().min(1).max(128), z.number().finite().min(-360).max(360)).refine(pose => Object.keys(pose).length > 0 && Object.keys(pose).length <= 256, 'A named pose must contain 1–256 bone rotations') }).strict()).max(100).optional(),
}).superRefine((character, context) => {
  const poseNames = new Set();
  if (character.poseLibrary && !character.skeleton) context.addIssue({ code: z.ZodIssueCode.custom, path: ['poseLibrary'], message: 'Named poses require a skeleton' });
  character.poseLibrary?.forEach((item, index) => {
    const key = item.name.trim().toLocaleLowerCase('en-US');
    if (!key) context.addIssue({ code: z.ZodIssueCode.custom, path: ['poseLibrary', index, 'name'], message: 'Pose name cannot be blank' });
    if (poseNames.has(key)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['poseLibrary', index, 'name'], message: 'Pose names must be unique ignoring case' });
    poseNames.add(key);
    if (character.skeleton) { const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone])); for (const [boneId, angle] of Object.entries(item.pose)) { const bone = bones.get(boneId); if (!bone) context.addIssue({ code: z.ZodIssueCode.custom, path: ['poseLibrary', index, 'pose', boneId], message: 'Named pose references an unknown bone' }); else if (angle < bone.minRotation || angle > bone.maxRotation) context.addIssue({ code: z.ZodIssueCode.custom, path: ['poseLibrary', index, 'pose', boneId], message: 'Named pose rotation exceeds joint limits' }); } }
  });
  if (character.mesh && !character.skeleton) context.addIssue({ code: z.ZodIssueCode.custom, path: ['mesh'], message: 'A weighted character mesh requires a skeleton' });
  if (character.mesh && character.skeleton) {
    const boneIds = new Set(character.skeleton.bones.map(bone => bone.id));
    character.mesh.vertices.forEach((vertex, index) => Object.keys(vertex.weights).forEach(boneId => {
      if (!boneIds.has(boneId)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['mesh', 'vertices', index, 'weights', boneId], message: `Unknown skin influence bone: ${boneId}` });
    }));
  }
});
const secondaryMotionSchema=z.object({type:z.enum(['breathing','idle','overlap']),amplitude:z.number().finite().min(0).max(20),frequency:z.number().finite().positive().max(8),phase:z.number().finite().min(-100000).max(100000).optional(),boneIds:z.array(z.string().min(1).max(128)).max(256).optional()}).strict().superRefine((setting,ctx)=>{if(setting.boneIds&&new Set(setting.boneIds).size!==setting.boneIds.length)ctx.addIssue({code:z.ZodIssueCode.custom,path:['boneIds'],message:'Secondary motion bone IDs must be unique'});});
const animationLayerSchema=z.object({id:z.string().min(1).max(128),name:z.string().min(1).max(120),mode:z.enum(['override','additive']),weight:z.number().finite().min(0).max(1),enabled:z.boolean(),transformKeyframes:characterKeyframesSchema,poseKeyframes:poseKeyframesSchema}).strict().superRefine((layer,ctx)=>{const frames=new Set();layer.transformKeyframes.forEach((key,i)=>{if(frames.has(key.frame))ctx.addIssue({code:z.ZodIssueCode.custom,path:['transformKeyframes',i,'frame'],message:'Duplicate animation layer transform frame'});frames.add(key.frame);});});
const mouthKeyframeSchema = z.object({
  id: z.string().min(1).max(128),
  frame: z.number().int().positive(),
  viseme: z.enum(['rest','closed','open','wide','round','teeth','fv','tongue']),
  audioClipId: z.string().min(1).max(128).optional(),
}).strict();
const faceKeyframeSchema=z.object({id:z.string().min(1).max(128),frame:z.number().int().positive(),eyeOpenLeft:z.number().finite().min(0).max(1),eyeOpenRight:z.number().finite().min(0).max(1),gazeX:z.number().finite().min(-1).max(1),gazeY:z.number().finite().min(-1).max(1),browLeft:z.number().finite().min(-1).max(1),browRight:z.number().finite().min(-1).max(1),jawOpen:z.number().finite().min(0).max(1),smile:z.number().finite().min(-1).max(1)}).strict();
const rigConstraintSchema=z.object({
  id:z.string().min(1).max(128),type:z.enum(['aim','look-at','pin','parent']),
  boneId:z.string().min(1).max(128).optional(),rootBoneId:z.string().min(1).max(128).optional(),childBoneId:z.string().min(1).max(128).optional(),targetBoneId:z.string().min(1).max(128).optional(),
  target:z.object({x:z.number().finite().min(-100000).max(100000),y:z.number().finite().min(-100000).max(100000)}).strict().optional(),
  targetSpace:z.enum(['scene','character']).optional(),offsetDegrees:z.number().finite().min(-360).max(360).optional(),bendDirection:z.union([z.literal(-1),z.literal(1)]).optional(),
  weight:z.number().finite().min(0).max(1).optional(),enabled:z.boolean().optional(),startFrame:z.number().int().min(1).max(10800).optional(),endFrame:z.number().int().min(1).max(10800).optional()
}).strict().superRefine((c,ctx)=>{
 if(c.startFrame!==undefined&&c.endFrame!==undefined&&c.startFrame>c.endFrame)ctx.addIssue({code:z.ZodIssueCode.custom,path:['endFrame'],message:'Constraint startFrame must not exceed endFrame'});
 if(c.type==='pin'&&(!c.rootBoneId||!c.childBoneId||!c.target))ctx.addIssue({code:z.ZodIssueCode.custom,path:[],message:'Pin constraint requires rootBoneId, childBoneId and target'});
 if((c.type==='aim'||c.type==='look-at')&&(!c.boneId||!c.target))ctx.addIssue({code:z.ZodIssueCode.custom,path:[],message:'Aim/look-at constraint requires boneId and target'});
 if(c.type==='parent'&&(!c.boneId||!c.targetBoneId))ctx.addIssue({code:z.ZodIssueCode.custom,path:[],message:'Parent constraint requires boneId and targetBoneId'});
});
const sceneCharacterSchema=z.object({
  id:z.string().min(1), characterId:z.string().min(1), name:z.string(),
  keyframes:characterKeyframesSchema, poseKeyframes:poseKeyframesSchema.optional(),
  animationLayers:z.array(animationLayerSchema).max(32).optional(),
  secondaryMotion:z.array(secondaryMotionSchema).max(16).optional(),
  constraints:z.array(rigConstraintSchema).max(128).optional(),
  mouthKeyframes:z.array(mouthKeyframeSchema).max(1000).optional(),faceKeyframes:z.array(faceKeyframeSchema).max(1000).optional(),
  zIndex:z.number().int().min(-100_000).max(100_000).optional()
}).superRefine((instance,ctx)=>{
  const ids=new Set();
  for(const [i,layer] of (instance.animationLayers??[]).entries()){
    if(ids.has(layer.id))ctx.addIssue({code:z.ZodIssueCode.custom,path:['animationLayers',i,'id'],message:'Animation layer IDs must be unique'});
    ids.add(layer.id);
  }
  const constraintIds=new Set();
  for(const [i,constraint] of (instance.constraints??[]).entries()){
    if(constraintIds.has(constraint.id))ctx.addIssue({code:z.ZodIssueCode.custom,path:['constraints',i,'id'],message:'Rig constraint IDs must be unique'});
    constraintIds.add(constraint.id);
  }
  const faceFrames=new Set(),faceIds=new Set();for(const [i,key] of (instance.faceKeyframes??[]).entries()){if(faceFrames.has(key.frame))ctx.addIssue({code:z.ZodIssueCode.custom,path:['faceKeyframes',i,'frame'],message:'Face keyframe frames must be unique'});if(faceIds.has(key.id))ctx.addIssue({code:z.ZodIssueCode.custom,path:['faceKeyframes',i,'id'],message:'Face keyframe IDs must be unique'});faceFrames.add(key.frame);faceIds.add(key.id);}const mouthFrames=new Set(), mouthIds=new Set();
  for(const [i,key] of (instance.mouthKeyframes??[]).entries()){
    if(mouthFrames.has(key.frame))ctx.addIssue({code:z.ZodIssueCode.custom,path:['mouthKeyframes',i,'frame'],message:'Lip-sync keyframe frames must be unique'});
    if(mouthIds.has(key.id))ctx.addIssue({code:z.ZodIssueCode.custom,path:['mouthKeyframes',i,'id'],message:'Lip-sync keyframe IDs must be unique'});
    mouthFrames.add(key.frame); mouthIds.add(key.id);
  }
  const totalKeys=instance.keyframes.length+(instance.poseKeyframes?.length??0)
    +(instance.mouthKeyframes?.length??0)+(instance.faceKeyframes?.length??0)
    +(instance.animationLayers??[]).reduce((sum,layer)=>sum+layer.transformKeyframes.length+layer.poseKeyframes.length,0);
  if(totalKeys>10000)ctx.addIssue({code:z.ZodIssueCode.custom,path:['animationLayers'],message:'Character instance cannot exceed 10,000 total keyframes across all animation tracks'});
});
const cameraKeyframeSchema = z.object({ id: z.string().min(1), frame: z.number().int().positive(), x: z.number().finite().min(-100_000).max(100_000), y: z.number().finite().min(-100_000).max(100_000), zoom: z.number().finite().min(0.1).max(8), rotation: z.number().finite().min(-360).max(360), easing: keyframeEasingSchema.optional() });
const cameraKeyframesSchema = z.array(cameraKeyframeSchema).max(1000).superRefine((keys, context) => { const frames = new Set(); const ids = new Set(); keys.forEach((key, index) => { if (frames.has(key.frame)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'frame'], message: `Duplicate camera keyframe frame: ${key.frame}` }); if (ids.has(key.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'id'], message: `Duplicate camera keyframe id: ${key.id}` }); frames.add(key.frame); ids.add(key.id); }); });
const cameraSchema = z.object({ x: z.number().finite().min(-100_000).max(100_000), y: z.number().finite().min(-100_000).max(100_000), zoom: z.number().finite().min(0.1).max(8), rotation: z.number().finite().min(-360).max(360), keyframes: cameraKeyframesSchema.optional() });
const assetSchema = z.object({
  id: z.string().min(1).max(120), name: z.string().min(1).max(120),
  category: z.enum(['character-reference','background','prop','texture','effect','audio','storyboard','other']),
  mimeType: z.enum(['image/png','image/jpeg','image/webp','image/gif','audio/mpeg','audio/wav','audio/ogg']),
  extension: z.enum(['png','jpg','webp','gif','mp3','wav','ogg']),
  bytes: z.number().int().positive().max(2097152), sha256: z.string().regex(/^[0-9a-f]{64}$/),
  dataBase64: z.string().min(4).max(2796204).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  description: z.string().max(2000), tags: z.array(z.string().min(1).max(40)).max(32), createdAt: z.string().datetime(),
}).superRefine((asset, context) => {
  if (asset.dataBase64.length !== Math.ceil(asset.bytes / 3) * 4) context.addIssue({ code: z.ZodIssueCode.custom, path: ['dataBase64'], message: 'Asset base64 length does not match declared byte count' });
  const expected = { 'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp', 'image/gif':'gif', 'audio/mpeg':'mp3', 'audio/wav':'wav', 'audio/ogg':'ogg' }[asset.mimeType];
  if (asset.extension !== expected) context.addIssue({ code: z.ZodIssueCode.custom, path: ['extension'], message: 'Asset extension does not match MIME type' });
  if (new Set(asset.tags.map(tag => tag.toLowerCase())).size !== asset.tags.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ['tags'], message: 'Asset tags must be unique' });
});
const audioClipSchema = z.object({ id: z.string().min(1).max(128), assetId: z.string().min(1).max(128), startFrame: z.number().int().positive(), durationFrames: z.number().int().positive().max(10800), gain: z.number().finite().min(0).max(2), muted: z.boolean().optional(), fadeInFrames: z.number().int().min(0).max(10800).optional(), fadeOutFrames: z.number().int().min(0).max(10800).optional(), sourceStartFrame: z.number().int().positive().max(10800).optional(), pan: z.number().finite().min(-1).max(1).optional(), trackId: z.string().min(1).max(128).optional() }).superRefine((clip, context) => { const fadeIn = clip.fadeInFrames ?? 0; const fadeOut = clip.fadeOutFrames ?? 0; if (fadeIn + fadeOut > clip.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['fadeOutFrames'], message: 'Audio fades must fit inside the clip duration' }); if ((clip.sourceStartFrame ?? 1) + clip.durationFrames - 1 > 10800) context.addIssue({ code: z.ZodIssueCode.custom, path: ['sourceStartFrame'], message: 'Audio source range exceeds the supported frame limit' }); });
const audioAutomationPointSchema = z.object({ frame: z.number().int().positive().max(10800), value: z.number().finite() });
const audioEffectsSchema = z.object({ lowDb: z.number().finite().min(-18).max(18), midDb: z.number().finite().min(-18).max(18), highDb: z.number().finite().min(-18).max(18), midHz: z.number().finite().min(200).max(8000), compressorThreshold: z.number().finite().min(-48).max(0), compressorRatio: z.number().finite().min(1).max(12), delayMs: z.number().finite().min(0).max(700), delayFeedback: z.number().finite().min(0).max(0.75), delayMix: z.number().finite().min(0).max(1), reverbMix: z.number().finite().min(0).max(1) }).partial().strict();
const audioTrackSchema = z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(80), gain: z.number().finite().min(0).max(2), pan: z.number().finite().min(-1).max(1), muted: z.boolean(), solo: z.boolean(), gainAutomation: z.array(audioAutomationPointSchema.extend({ value: z.number().finite().min(0).max(2) })).max(256).optional(), panAutomation: z.array(audioAutomationPointSchema.extend({ value: z.number().finite().min(-1).max(1) })).max(256).optional(), effects: audioEffectsSchema.optional() }).superRefine((track, context) => { for (const field of ['gainAutomation', 'panAutomation']) { const seen = new Set(); (track[field] ?? []).forEach((point, index) => { if (seen.has(point.frame)) context.addIssue({ code: z.ZodIssueCode.custom, path: [field, index, 'frame'], message: 'Automation keyframes must have unique frame positions' }); seen.add(point.frame); }); } });
const sceneSchema = z.object({ id: z.string().min(1), name: z.string(), durationFrames: z.number().int().positive().max(10800), background: z.string(), layers: z.array(layerSchema), characters: z.array(sceneCharacterSchema), assetIds: z.array(z.string().min(1)).max(100).optional(), audioClips: z.array(audioClipSchema).max(128).optional(), audioTracks: z.array(audioTrackSchema).max(16).optional(), camera: cameraSchema.optional() }).superRefine((scene, context) => {
  const trackIds = new Set();
  (scene.audioTracks ?? []).forEach((track, index) => {
    if (trackIds.has(track.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['audioTracks', index, 'id'], message: 'Audio track IDs must be unique within a scene' });
    trackIds.add(track.id);
    for (const field of ['gainAutomation', 'panAutomation']) (track[field] ?? []).forEach((point, pointIndex) => { if (point.frame > scene.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['audioTracks', index, field, pointIndex, 'frame'], message: 'Audio automation keyframe must be inside the scene duration' }); });
  });
  const audioIds = new Set();
  (scene.audioClips ?? []).forEach((clip, index) => {
    if (audioIds.has(clip.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['audioClips', index, 'id'], message: 'Audio clip IDs must be unique within a scene' });
    audioIds.add(clip.id);
    if (clip.trackId && !trackIds.has(clip.trackId)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['audioClips', index, 'trackId'], message: 'Audio clip references an unknown audio track' });
    if (clip.startFrame + clip.durationFrames - 1 > scene.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['audioClips', index], message: 'Audio clip must remain inside the scene duration' });
  });
  scene.camera?.keyframes?.forEach((key, index) => { if (key.frame > scene.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['camera', 'keyframes', index, 'frame'], message: 'Camera keyframe must be inside the scene duration' }); });
  scene.characters.forEach((instance,instanceIndex)=>{
    instance.keyframes.forEach((key,keyIndex)=>{if(key.frame>scene.durationFrames)context.addIssue({code:z.ZodIssueCode.custom,path:['characters',instanceIndex,'keyframes',keyIndex,'frame'],message:'Character transform keyframe must be inside the scene duration'});});
    instance.poseKeyframes?.forEach((key,keyIndex)=>{if(key.frame>scene.durationFrames)context.addIssue({code:z.ZodIssueCode.custom,path:['characters',instanceIndex,'poseKeyframes',keyIndex,'frame'],message:'Character pose keyframe must be inside the scene duration'});});
    instance.mouthKeyframes?.forEach((key,keyIndex)=>{if(key.frame>scene.durationFrames)context.addIssue({code:z.ZodIssueCode.custom,path:['characters',instanceIndex,'mouthKeyframes',keyIndex,'frame'],message:'Lip-sync keyframe must be inside the scene duration'});});
    instance.faceKeyframes?.forEach((key,keyIndex)=>{if(key.frame>scene.durationFrames)context.addIssue({code:z.ZodIssueCode.custom,path:['characters',instanceIndex,'faceKeyframes',keyIndex,'frame'],message:'Face keyframe must be inside the scene duration'});});
    (instance.animationLayers??[]).forEach((layer,layerIndex)=>{
      for(const [trackName,keys] of [['transformKeyframes',layer.transformKeyframes],['poseKeyframes',layer.poseKeyframes]]){
        keys.forEach((key,keyIndex)=>{if(key.frame>scene.durationFrames)context.addIssue({code:z.ZodIssueCode.custom,path:['characters',instanceIndex,'animationLayers',layerIndex,trackName,keyIndex,'frame'],message:'Animation layer keyframe must be inside the scene duration'});});
      }
    });
  });
  scene.layers.forEach((layer, layerIndex) => layer.objects.forEach((object, objectIndex) => {
    const start = object.frameStart ?? 1; const end = object.frameEnd ?? scene.durationFrames;
    if (start > end) context.addIssue({ code: z.ZodIssueCode.custom, path: ['layers', layerIndex, 'objects', objectIndex, 'frameEnd'], message: 'Drawing object frameEnd must be greater than or equal to frameStart' });
    if (start > scene.durationFrames || end > scene.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['layers', layerIndex, 'objects', objectIndex], message: 'Drawing object exposure must remain inside the scene duration' });
  }));
});
export const projectSchema = z.object({
  format: z.literal('rimanim'), schemaVersion: z.literal(1), id: z.string().min(1), name: z.string().min(1),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(),
  settings: z.object({ width: z.number().int().positive().max(7680), height: z.number().int().positive().max(4320), fps: z.number().positive().max(120) }),
  characters: z.array(characterSchema), scenes: z.array(sceneSchema).min(1), assets: z.array(assetSchema).max(100).optional(), motionLibrary: z.array(motionClipSchema).max(500).optional()
}).superRefine((project, context) => {
  const characters = new Map();
  project.characters.forEach((character, index) => {
    if (characters.has(character.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['characters', index, 'id'], message: `Duplicate character id: ${character.id}` });
    } else {
      characters.set(character.id, character);
    }
  });

  const sceneIds = new Set();
  project.scenes.forEach((scene, sceneIndex) => {
    if (sceneIds.has(scene.id)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'id'], message: `Duplicate scene id: ${scene.id}` });
    }
    sceneIds.add(scene.id);

    const layerIds = new Set();
    const objectIds = new Set();
    scene.layers.forEach((layer, layerIndex) => {
      const celIds = new Set(); const celFrames = new Set();
      layer.rasterCels?.forEach((cel, celIndex) => {
        if (celFrames.has(cel.frame)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'rasterCels', celIndex, 'frame'], message: 'A layer may contain only one raster cel per frame' });
        celFrames.add(cel.frame);
        if (cel.width !== project.settings.width || cel.height !== project.settings.height) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'rasterCels', celIndex], message: 'A full-frame raster cel must match project canvas dimensions' });
        if (celIds.has(cel.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'rasterCels', celIndex, 'id'], message: 'Duplicate raster cel ID' });
        celIds.add(cel.id);
        if (cel.frame > scene.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'rasterCels', celIndex, 'frame'], message: 'Raster cel frame exceeds scene duration' });
      });
      if (layerIds.has(layer.id)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'id'], message: `Duplicate layer id: ${layer.id}` });
      }
      layerIds.add(layer.id);
      layer.objects.forEach((object, objectIndex) => {
        if (objectIds.has(object.id)) {
          context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'objects', objectIndex, 'id'], message: `Duplicate drawing object id: ${object.id}` });
        }
        objectIds.add(object.id);
        if (object.kind === 'image') {
          const asset = project.assets?.find(candidate => candidate.id === object.assetId);
          if (!asset) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'objects', objectIndex, 'assetId'], message: 'Image drawing object references an unknown asset' });
          else if (asset.mimeType !== 'image/png') context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'objects', objectIndex, 'assetId'], message: 'Image drawing objects currently require an image/png asset' });
        }
        object.keyframes?.forEach((keyframe, keyframeIndex) => {
          if (keyframe.frame > scene.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'layers', layerIndex, 'objects', objectIndex, 'keyframes', keyframeIndex, 'frame'], message: 'Object keyframe exceeds scene duration' });
        });
      });
    });
    const instanceIds = new Set();
    scene.characters.forEach((instance, instanceIndex) => {
      if (instanceIds.has(instance.id)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'id'], message: `Duplicate scene character id: ${instance.id}` });
      }
      instanceIds.add(instance.id);

      instance.keyframes.forEach((keyframe, keyframeIndex) => {
        if (keyframe.frame > scene.durationFrames) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'keyframes', keyframeIndex, 'frame'], message: 'Character keyframe exceeds scene duration' });
      });

      const character = characters.get(instance.characterId);
      if (!character) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'characterId'], message: `Unknown Character DNA reference: ${instance.characterId}` });
        return;
      }
      if (instance.poseKeyframes?.length && !character.skeleton) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'poseKeyframes'], message: 'Pose keyframes require a Character DNA skeleton' });
      }
      instance.poseKeyframes?.forEach((keyframe, keyframeIndex) => {
        if (keyframe.frame > scene.durationFrames) {
          context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'poseKeyframes', keyframeIndex, 'frame'], message: 'Pose keyframe exceeds scene duration' });
        }
        if (character.skeleton) {
          const boneIds = new Set(character.skeleton.bones.map((bone) => bone.id));
          for (const boneId of Object.keys(keyframe.pose)) {
            if (!boneIds.has(boneId)) {
              context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'poseKeyframes', keyframeIndex, 'pose', boneId], message: `Unknown bone id in pose: ${boneId}` });
            }
          }
        }
      });
      (instance.animationLayers??[]).forEach((animationLayer,layerIndex)=>{
        if(animationLayer.poseKeyframes.length&&!character.skeleton)context.addIssue({code:z.ZodIssueCode.custom,path:['scenes',sceneIndex,'characters',instanceIndex,'animationLayers',layerIndex,'poseKeyframes'],message:'Animation layer pose tracks require a Character DNA skeleton'});
        if(character.skeleton){const boneIds=new Set(character.skeleton.bones.map(bone=>bone.id));animationLayer.poseKeyframes.forEach((keyframe,keyIndex)=>{for(const boneId of Object.keys(keyframe.pose)){if(!boneIds.has(boneId))context.addIssue({code:z.ZodIssueCode.custom,path:['scenes',sceneIndex,'characters',instanceIndex,'animationLayers',layerIndex,'poseKeyframes',keyIndex,'pose',boneId],message:'Unknown bone id in animation layer pose: '+boneId});}});}
      });
      (instance.secondaryMotion??[]).forEach((setting,settingIndex)=>{if(character.skeleton){const boneIds=new Set(character.skeleton.bones.map(bone=>bone.id));setting.boneIds?.forEach((boneId,boneIndex)=>{if(!boneIds.has(boneId))context.addIssue({code:z.ZodIssueCode.custom,path:['scenes',sceneIndex,'characters',instanceIndex,'secondaryMotion',settingIndex,'boneIds',boneIndex],message:'Unknown bone id in secondary motion: '+boneId});});}});
      if ((instance.constraints ?? []).length) {
        if (!character.skeleton) {
          context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'constraints'], message: 'Rig constraints require a Character DNA skeleton' });
        } else {
          try {
            validateRigConstraints(character.skeleton, instance.constraints ?? []);
          } catch (error) {
            context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'constraints'], message: error instanceof Error ? error.message : 'Invalid rig constraints' });
          }
        }
        (instance.constraints ?? []).forEach((constraint, constraintIndex) => {
          if (constraint.startFrame !== undefined && constraint.startFrame > scene.durationFrames) {
            context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'constraints', constraintIndex, 'startFrame'], message: 'Rig constraint startFrame exceeds scene duration' });
          }
          if (constraint.endFrame !== undefined && constraint.endFrame > scene.durationFrames) {
            context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', sceneIndex, 'characters', instanceIndex, 'constraints', constraintIndex, 'endFrame'], message: 'Rig constraint endFrame exceeds scene duration' });
          }
        });
      }

    });
  const assets = new Map();
  project.assets?.forEach((asset, index) => {
    if (assets.has(asset.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['assets', index, 'id'], message: 'Duplicate asset ID' });
    assets.set(asset.id, asset);
  });
  const totalAssetBytes = (project.assets ?? []).reduce((total, asset) => total + asset.bytes, 0);
  if (totalAssetBytes > 9437184) context.addIssue({ code: z.ZodIssueCode.custom, path: ['assets'], message: 'Project assets exceed the 9 MiB embedded-asset budget' });
  project.characters.forEach((character, index) => character.referenceAssetIds.forEach((assetId, refIndex) => {
    if (!assets.has(assetId)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['characters', index, 'referenceAssetIds', refIndex], message: 'Unknown Character DNA reference asset ID' });
  }));
  project.scenes.forEach((scene, index) => {
    (scene.audioClips ?? []).forEach((clip, clipIndex) => {
      const asset = assets.get(clip.assetId);
      if (!asset) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', index, 'audioClips', clipIndex, 'assetId'], message: 'Audio clip references an unknown asset' });
      else if (asset.category !== 'audio' || asset.mimeType !== 'audio/wav') context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', index, 'audioClips', clipIndex, 'assetId'], message: 'Voiceover clips require an audio/wav asset' });
      if (!(scene.assetIds ?? []).includes(clip.assetId)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', index, 'audioClips', clipIndex, 'assetId'], message: 'Audio clip asset must also be linked to the scene asset registry' });
    });
    const sceneAssetIds = scene.assetIds ?? [];
    if (new Set(sceneAssetIds).size !== sceneAssetIds.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', index, 'assetIds'], message: 'Scene asset references must be unique' });
    sceneAssetIds.forEach((assetId, refIndex) => {
      if (!assets.has(assetId)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', index, 'assetIds', refIndex], message: 'Unknown scene asset ID' });
    });
  });
  const motionIds = new Set();
  const motionNames = new Set();
  project.motionLibrary?.forEach((clip, index) => {
    const normalizedName = clip.name.trim().toLocaleLowerCase();
    if (motionIds.has(clip.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['motionLibrary', index, 'id'], message: 'Duplicate motion clip ID' });
    if (motionNames.has(normalizedName)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['motionLibrary', index, 'name'], message: 'Motion clip names must be unique' });
    motionIds.add(clip.id); motionNames.add(normalizedName);
  });
  });
});

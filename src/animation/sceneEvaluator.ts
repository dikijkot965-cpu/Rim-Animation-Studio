import type { CharacterDNA, DrawingObject, Keyframe, Layer, Scene, SceneCharacter, SkeletonPose } from '../core/types';
import { interpolateKeyframes, interpolateObjectKeyframes, type Transform } from './interpolate';
import { evaluatePoseKeyframes, evaluateSecondaryMotion, interpolateSkeletonPose } from './skeleton';
import { evaluateRigConstraints } from './constraints.mjs';
import { getProportionAdjustedRig } from './rigReadback.mjs';
import { evaluateFaceKeyframes } from './faceAnimation.mjs';

export type EvaluatedObject = { object: DrawingObject; transform: Transform };
export type EvaluatedLayer = { kind: 'layer'; id: string; zIndex: number; sourceOrder: number; layer: Layer; objects: EvaluatedObject[] };
export type EvaluatedCharacter = {
  kind: 'character'; id: string; zIndex: number; sourceOrder: number;
  instance: SceneCharacter; character: CharacterDNA;
  transform: Omit<Keyframe, 'id' | 'frame'>;
  pose: SkeletonPose;
  face: ReturnType<typeof evaluateFaceKeyframes>;
};
export type EvaluatedSceneItem = EvaluatedLayer | EvaluatedCharacter;
export type EvaluatedSceneFrame = { frame: number; items: EvaluatedSceneItem[] };

/** Shared stable painter order for rendering and pointer hit-testing. */
export function sortCompositorItems<T extends { zIndex: number; sourceOrder: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.zIndex - b.zIndex || a.sourceOrder - b.sourceOrder);
}

export function isDrawingObjectVisibleAtFrame(object: DrawingObject, frame: number): boolean {
  if (!Number.isInteger(frame) || frame < 1) return false;
  return frame >= (object.frameStart ?? 1) && frame <= (object.frameEnd ?? Number.POSITIVE_INFINITY);
}

export function evaluateDrawingObject(object: DrawingObject, frame: number): EvaluatedObject {
  return { object, transform: interpolateObjectKeyframes(object.keyframes, frame, {
    x: object.x, y: object.y, rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity,
  }) };
}

export function evaluateCharacterAnimationLayers(instance:SceneCharacter,frame:number,baseTransform:Omit<Keyframe,'id'|'frame'>,basePose:SkeletonPose){
 let transform={...baseTransform},pose={...basePose};
 for(const layer of instance.animationLayers??[]){if(!layer.enabled||layer.weight===0)continue;if(!Number.isFinite(layer.weight)||layer.weight<0||layer.weight>1)throw new RangeError('Animation layer weight must be between 0 and 1');const sample=interpolateKeyframes(layer.transformKeyframes,frame);if(sample){const w=layer.weight;if(layer.mode==='additive')transform={x:transform.x+sample.x*w,y:transform.y+sample.y*w,rotation:transform.rotation+sample.rotation*w,scaleX:transform.scaleX*Math.pow(Math.max(.01,Math.abs(sample.scaleX)),w),scaleY:transform.scaleY*Math.pow(Math.max(.01,Math.abs(sample.scaleY)),w)};else{const mix=(a:number,b:number)=>a+(b-a)*w;transform={x:mix(transform.x,sample.x),y:mix(transform.y,sample.y),rotation:mix(transform.rotation,sample.rotation),scaleX:mix(transform.scaleX,sample.scaleX),scaleY:mix(transform.scaleY,sample.scaleY)};}}const p=evaluatePoseKeyframes(layer.poseKeyframes,frame);if(layer.mode==='additive'){for(const [id,a] of Object.entries(p))pose[id]=(pose[id]??0)+a*layer.weight;}else if(Object.keys(p).length)pose=interpolateSkeletonPose(pose,p,layer.weight);}
 return{transform,pose};
}

/** Deterministic evaluation shared by editor previews and offline frame rendering. */
export function evaluateSceneFrame(scene: Scene, characters: CharacterDNA[], requestedFrame: number, width: number, height: number, fps = 24): EvaluatedSceneFrame {
  if (!Number.isFinite(requestedFrame)) throw new TypeError('Frame must be finite');
  if (!Number.isFinite(width) || width < 1 || !Number.isFinite(height) || height < 1) throw new RangeError('Scene dimensions must be positive finite numbers');
  if (!Number.isInteger(scene.durationFrames) || scene.durationFrames < 1 || scene.durationFrames > 10_800) {
    throw new RangeError('Scene duration must be an integer between 1 and 10,800 frames');
  }
  const frame = Math.max(1, Math.min(scene.durationFrames, Math.round(requestedFrame)));
  const characterById = new Map(characters.map(character => [character.id, character]));
  const items: EvaluatedSceneItem[] = [];
  scene.layers.forEach((layer, index) => {
    if (!layer.visible) return;
    items.push({ kind: 'layer', id: layer.id, zIndex: layer.zIndex ?? index, sourceOrder: index, layer, objects: layer.objects.filter(object => isDrawingObjectVisibleAtFrame(object, frame)).map(object => evaluateDrawingObject(object, frame)) });
  });
  scene.characters.forEach((instance, index) => {
    const character = characterById.get(instance.characterId);
    if (!character?.skeleton) return;
    const transform = interpolateKeyframes(instance.keyframes, frame) ?? {
      x: width * (0.32 + index * 0.24), y: height * 0.72, rotation: 0, scaleX: 1, scaleY: 1,
    };
    const layered=evaluateCharacterAnimationLayers(instance,frame,transform,evaluatePoseKeyframes(instance.poseKeyframes,frame));
    const secondary=evaluateSecondaryMotion(character.skeleton,layered.pose,frame,fps,instance.secondaryMotion??[]);
    const pose=evaluateRigConstraints(getProportionAdjustedRig(character),secondary,instance.constraints??[],frame,layered.transform);
    items.push({
      kind: 'character', id: instance.id, zIndex: instance.zIndex ?? scene.layers.length + index,
      sourceOrder: scene.layers.length + index, instance, character, transform:layered.transform,
      pose, face:evaluateFaceKeyframes(instance.faceKeyframes??[],frame),
    });
  });
  return { frame, items: sortCompositorItems(items) };
}

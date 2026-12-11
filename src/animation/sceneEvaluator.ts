import type { CharacterDNA, DrawingObject, Keyframe, Layer, Scene, SceneCharacter, SkeletonPose } from '../core/types';
import { interpolateKeyframes, interpolateObjectKeyframes, type Transform } from './interpolate';
import { evaluatePoseKeyframes } from './skeleton';

export type EvaluatedObject = { object: DrawingObject; transform: Transform };
export type EvaluatedLayer = { kind: 'layer'; id: string; zIndex: number; sourceOrder: number; layer: Layer; objects: EvaluatedObject[] };
export type EvaluatedCharacter = {
  kind: 'character'; id: string; zIndex: number; sourceOrder: number;
  instance: SceneCharacter; character: CharacterDNA;
  transform: Omit<Keyframe, 'id' | 'frame'>; pose: SkeletonPose;
};
export type EvaluatedSceneItem = EvaluatedLayer | EvaluatedCharacter;
export type EvaluatedSceneFrame = { frame: number; items: EvaluatedSceneItem[] };

/** Shared stable painter order for rendering and pointer hit-testing. */
export function sortCompositorItems<T extends { zIndex: number; sourceOrder: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const depth = (Number.isFinite(a.zIndex) ? a.zIndex : 0) - (Number.isFinite(b.zIndex) ? b.zIndex : 0);
    if (depth !== 0) return depth;
    return (Number.isFinite(a.sourceOrder) ? a.sourceOrder : 0) - (Number.isFinite(b.sourceOrder) ? b.sourceOrder : 0);
  });
}

export function evaluateDrawingObject(object: DrawingObject, frame: number): EvaluatedObject {
  return { object, transform: interpolateObjectKeyframes(object.keyframes, frame, {
    x: object.x, y: object.y, rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity }) };
}

/** Deterministic evaluation shared by editor previews and offline frame rendering. */
export function evaluateSceneFrame(scene: Scene, characters: CharacterDNA[], requestedFrame: number,
  width: number, height: number): EvaluatedSceneFrame {
  if (!Number.isFinite(requestedFrame)) throw new TypeError('Frame must be finite');
  if (!Number.isFinite(width) || width < 1 || !Number.isFinite(height) || height < 1)
    throw new RangeError('Scene dimensions must be positive finite numbers');
  if (!Number.isInteger(scene.durationFrames) || scene.durationFrames < 1 || scene.durationFrames > 10_800) {
    throw new RangeError('Scene duration must be an integer between 1 and 10,800 frames');
  }
  const frame = Math.max(1, Math.min(scene.durationFrames, Math.round(requestedFrame)));
  const characterById = new Map(characters.map(character => [character.id, character]));
  const items: EvaluatedSceneItem[] = [];
  scene.layers.forEach((layer, index) => {
    if (!layer.visible) return;
    items.push({ kind: 'layer', id: layer.id, zIndex: layer.zIndex ?? index, sourceOrder: index,
      layer, objects: layer.objects.map(object => evaluateDrawingObject(object, frame)) });
  });
  scene.characters.forEach((instance, index) => {
    const character = characterById.get(instance.characterId);
    if (!character?.skeleton) return;
    const transform = interpolateKeyframes(instance.keyframes, frame) ?? {
      x: width * (0.32 + index * 0.24), y: height * 0.72, rotation: 0, scaleX: 1, scaleY: 1 };
    items.push({ kind: 'character', id: instance.id, zIndex: instance.zIndex ?? scene.layers.length + index,
      sourceOrder: scene.layers.length + index, instance, character, transform,
      pose: evaluatePoseKeyframes(instance.poseKeyframes, frame) });
  });
  return { frame, items: sortCompositorItems(items) };
}

import type { CameraKeyframe, CharacterDNA, DrawingObject, Keyframe, ObjectKeyframe, RimProject, Scene, SkeletonPose, SkeletonPoseKeyframe } from './types';
import { uid } from './types';
import { interpolateKeyframes, interpolateObjectKeyframes } from '../animation/interpolate';
import { evaluatePoseKeyframes, validateSkeleton } from '../animation/skeleton';

export type CharacterDNAPatch = Partial<Omit<CharacterDNA, 'id'>>;

/**
 * Applies a Character DNA edit while enforcing Character Lock in the domain layer.
 * A locked record can only be explicitly unlocked; content changes require a
 * separate subsequent operation after that unlock has been persisted.
 */
export function updateCharacterDNA(
  project: RimProject,
  characterId: string,
  patch: CharacterDNAPatch,
): RimProject {
  const current = project.characters.find((character) => character.id === characterId);
  if (!current) return project;

  const patchKeys = Object.keys(patch);
  const isExplicitUnlock = current.locked &&
    patchKeys.length === 1 &&
    patch.locked === false;

  if (current.locked && !isExplicitUnlock) return project;
  if (patchKeys.length === 0) return project;

  const characters = project.characters.map((character) =>
    character.id === characterId ? { ...character, ...patch } : character,
  );
  return { ...project, updatedAt: new Date().toISOString(), characters };
}

export type CharacterTransformPatch = Pick<Keyframe, 'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY'>;

/** Creates or replaces a character transform key without mutating other frames. */
export function setCharacterTransformAtFrame(
  project: RimProject,
  sceneId: string,
  sceneCharacterId: string,
  frame: number,
  transform: CharacterTransformPatch,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find(item => item.id === sceneId);
  const instance = scene?.characters.find(item => item.id === sceneCharacterId);
  if (!scene || frame > scene.durationFrames || !instance) return project;
  if (![transform.x, transform.y, transform.rotation, transform.scaleX, transform.scaleY].every(Number.isFinite) ||
      transform.scaleX <= 0 || transform.scaleY <= 0) return project;
  const existing = instance.keyframes ?? [];
  if (new Set(existing.map(key => key.frame)).size !== existing.length) return project;
  const baseline = existing.length ? existing : [{
    id: uid(), frame: 1, x: transform.x, y: transform.y,
    rotation: transform.rotation, scaleX: transform.scaleX, scaleY: transform.scaleY,
  }];
  const current = interpolateKeyframes(baseline, frame) ?? baseline[0];
  const key: Keyframe = {
    id: existing.find(item => item.frame === frame)?.id ?? uid(),
    frame,
    ...current,
    ...transform,
  };
  const keyframes = [...baseline.filter(item => item.frame !== frame), key].sort((a,b) => a.frame-b.frame);
  const scenes = project.scenes.map(item => item.id !== sceneId ? item : ({
    ...item,
    characters: item.characters.map(character => character.id === sceneCharacterId ? { ...character, keyframes } : character),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

export function deleteCharacterTransformKeyframe(
  project: RimProject,
  sceneId: string,
  sceneCharacterId: string,
  frame: number,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find(item => item.id === sceneId);
  const instance = scene?.characters.find(item => item.id === sceneCharacterId);
  if (!scene || !instance?.keyframes.some(key => key.frame === frame)) return project;
  const scenes = project.scenes.map(item => item.id !== sceneId ? item : ({
    ...item,
    characters: item.characters.map(character => character.id !== sceneCharacterId ? character : ({
      ...character,
      keyframes: character.keyframes.filter(key => key.frame !== frame),
    })),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}


/** Moves a character transform key without changing its pose or neighboring keys. */
export function moveCharacterTransformKeyframe(
  project: RimProject,
  sceneId: string,
  sceneCharacterId: string,
  fromFrame: number,
  toFrame: number,
): RimProject {
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 1 || toFrame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const instance = scene?.characters.find((item) => item.id === sceneCharacterId);
  const keys = instance?.keyframes;
  if (!scene || !keys?.some((key) => key.frame === fromFrame) || toFrame > scene.durationFrames) return project;
  if (fromFrame === toFrame || keys.some((key) => key.frame === toFrame)) return project;
  const keyframes = keys.map((key) => key.frame === fromFrame ? { ...key, frame: toFrame } : key)
    .sort((a, b) => a.frame - b.frame);
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    characters: currentScene.characters.map((current) => current.id === sceneCharacterId
      ? { ...current, keyframes }
      : current),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

export function updateScene(
  project: RimProject,
  sceneId: string,
  update: (scene: Scene) => Scene,
): RimProject {
  return {
    ...project,
    scenes: project.scenes.map((scene) => scene.id === sceneId ? update(scene) : scene),
  };
}

export function moveObjectAtFrame(
  project: RimProject,
  sceneId: string,
  layerId: string,
  objectId: string,
  frame: number,
  dx: number,
  dy: number,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1 || !Number.isFinite(dx) || !Number.isFinite(dy)) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const layer = scene?.layers.find((item) => item.id === layerId);
  if (!scene || frame > scene.durationFrames || !layer || layer.locked) return project;

  let changed = false;
  const scenes = project.scenes.map((item) => {
    if (item.id !== sceneId) return item;
    return {
      ...item,
      layers: item.layers.map((currentLayer) => {
        if (currentLayer.id !== layerId || currentLayer.locked) return currentLayer;
        return {
          ...currentLayer,
          objects: currentLayer.objects.map((object) => {
            if (object.id !== objectId) return object;
            changed = true;
            const keys = object.keyframes ?? [];
            if (keys.length > 0 || frame > 1) {
              const baseline: ObjectKeyframe[] = keys.length ? keys : [{
                id: uid(), frame: 1, x: object.x, y: object.y,
                rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity,
              }];
              const current = interpolateObjectKeyframes(baseline, frame, {
                x: object.x, y: object.y, rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity,
              });
              const key: ObjectKeyframe = {
                id: baseline.find((item) => item.frame === frame)?.id ?? uid(),
                frame, x: current.x + dx, y: current.y + dy,
                rotation: current.rotation, scaleX: current.scaleX,
                scaleY: current.scaleY, opacity: current.opacity,
              };
              return {
                ...object,
                keyframes: [...baseline.filter((item) => item.frame !== frame), key]
                  .sort((a, b) => a.frame - b.frame),
              };
            }
            return {
              ...object,
              x: object.x + dx,
              y: object.y + dy,
              points: object.points?.map((point) => ({ x: point.x + dx, y: point.y + dy })),
            };
          }),
        };
      }),
    };
  });
  return changed ? { ...project, updatedAt: new Date().toISOString(), scenes } : project;
}

export function setObjectKeyframeEasing(
  project: RimProject,
  sceneId: string,
  objectId: string,
  frame: number,
  easing: import('../animation/interpolate').EasingMode,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  if (!scene || frame > scene.durationFrames) return project;
  let changed = false;
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : {
    ...currentScene,
    layers: currentScene.layers.map((layer) => layer.locked ? layer : {
      ...layer,
      objects: layer.objects.map((object) => {
        if (object.id !== objectId) return object;
        const keys = object.keyframes ?? [];
        if (!keys.some((key) => key.frame === frame)) return object;
        changed = true;
        return { ...object, keyframes: keys.map((key) => key.frame === frame ? { ...key, easing } : key) };
      }),
    }),
  });
  return changed ? { ...project, updatedAt: new Date().toISOString(), scenes } : project;
}

export function addObjectKeyframe(
  project: RimProject,
  sceneId: string,
  objectId: string,
  frame: number,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  if (!scene || frame > scene.durationFrames || !scene.layers.some((layer) => !layer.locked && layer.objects.some((object) => object.id === objectId))) {
    return project;
  }

  let changed = false;
  const scenes = project.scenes.map((currentScene) => {
    if (currentScene.id !== sceneId) return currentScene;
    return {
      ...currentScene,
      layers: currentScene.layers.map((layer) => {
        if (layer.locked) return layer;
        return {
          ...layer,
          objects: layer.objects.map((object: DrawingObject) => {
            if (object.id !== objectId) return object;
            changed = true;
            const existing = object.keyframes ?? [];
            const baseline: ObjectKeyframe[] = existing.length || frame === 1 ? existing : [{
              id: uid(), frame: 1, x: object.x, y: object.y,
              rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity,
            }];
            const transform = interpolateObjectKeyframes(baseline, frame, {
              x: object.x, y: object.y, rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity,
            });
            const key: ObjectKeyframe = {
              id: baseline.find((item) => item.frame === frame)?.id ?? uid(),
              frame, ...transform,
            };
            return {
              ...object,
              keyframes: [...baseline.filter((item) => item.frame !== frame), key]
                .sort((a, b) => a.frame - b.frame),
            };
          }),
        };
      }),
    };
  });
  return changed ? { ...project, updatedAt: new Date().toISOString(), scenes } : project;
}


export type EditableObjectProperties = Partial<Pick<DrawingObject,
  'x' | 'y' | 'width' | 'height' | 'stroke' | 'fill' | 'strokeWidth' | 'opacity'>> &
  Partial<Pick<ObjectKeyframe, 'rotation' | 'scaleX' | 'scaleY'>>;

/** Updates selected object properties; transform values target the current key when one exists. */
export function updateObjectPropertiesAtFrame(
  project: RimProject,
  sceneId: string,
  layerId: string,
  objectId: string,
  frame: number,
  patch: EditableObjectProperties,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const layer = scene?.layers.find((item) => item.id === layerId);
  if (!scene || frame > scene.durationFrames || !layer || layer.locked) return project;
  const safe: EditableObjectProperties = {};
  for (const key of ['x','y','width','height','strokeWidth','opacity','rotation','scaleX','scaleY'] as const) {
    const value = patch[key];
    if (value !== undefined && Number.isFinite(value)) {
      if (key === 'width' || key === 'height') safe[key] = Math.max(1, Math.min(100000, value));
      else if (key === 'strokeWidth') safe[key] = Math.max(0.1, Math.min(512, value));
      else if (key === 'opacity') safe[key] = Math.max(0, Math.min(1, value));
      else if (key === 'scaleX' || key === 'scaleY') safe[key] = Math.max(0.01, Math.min(100, value));
      else safe[key] = Math.max(-360000, Math.min(360000, value));
    }
  }
  if (patch.stroke && /^#[0-9a-f]{6}$/i.test(patch.stroke)) safe.stroke = patch.stroke;
  if (patch.fill === 'transparent' || (patch.fill && /^#[0-9a-f]{6}$/i.test(patch.fill))) safe.fill = patch.fill;
  if (!Object.keys(safe).length) return project;
  let changed = false;
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    layers: currentScene.layers.map((currentLayer) => currentLayer.id !== layerId || currentLayer.locked ? currentLayer : ({
      ...currentLayer,
      objects: currentLayer.objects.map((object) => {
        if (object.id !== objectId) return object;
        changed = true;
        const { x, y, opacity, rotation, scaleX, scaleY, ...style } = safe;
        const next = { ...object, ...style };
        const transformPatch = { ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}), ...(opacity !== undefined ? { opacity } : {}), ...(rotation !== undefined ? { rotation } : {}), ...(scaleX !== undefined ? { scaleX } : {}), ...(scaleY !== undefined ? { scaleY } : {}) };
        if (Object.keys(transformPatch).length) {
          const keys = object.keyframes ?? [];
          const requiresKeyframe = keys.length > 0 || frame > 1 ||
            rotation !== undefined || scaleX !== undefined || scaleY !== undefined;

          if (requiresKeyframe) {
            // A transform edited away from frame 1 must not silently change the
            // entire object. Seed an explicit baseline so the new pose interpolates
            // from the object's original transform.
            const baseline: ObjectKeyframe[] = keys.length ? keys : [{
              id: uid(),
              frame: 1,
              x: object.x,
              y: object.y,
              rotation: 0,
              scaleX: 1,
              scaleY: 1,
              opacity: object.opacity,
            }];
            const current = interpolateObjectKeyframes(baseline, frame, {
              x: object.x,
              y: object.y,
              rotation: 0,
              scaleX: 1,
              scaleY: 1,
              opacity: object.opacity,
            });
            const existing = baseline.find((key) => key.frame === frame);
            const updatedKey: ObjectKeyframe = {
              id: existing?.id ?? uid(),
              frame,
              ...current,
              ...transformPatch,
              ...(existing?.easing ? { easing: existing.easing } : {}),
            };
            next.keyframes = [...baseline.filter((key) => key.frame !== frame), updatedKey]
              .sort((a, b) => a.frame - b.frame);
          } else {
            Object.assign(next, {
              ...(x !== undefined ? { x } : {}),
              ...(y !== undefined ? { y } : {}),
              ...(opacity !== undefined ? { opacity } : {}),
            });
          }
        }
        return next;
      }),
    })),
  }));
  return changed ? { ...project, updatedAt: new Date().toISOString(), scenes } : project;
}

export function deleteObjectKeyframe(
  project: RimProject, sceneId: string, layerId: string, objectId: string, frame: number,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const layer = scene?.layers.find((item) => item.id === layerId);
  const object = layer?.objects.find((item) => item.id === objectId);
  if (!scene || !layer || layer.locked || !object?.keyframes?.some((key) => key.frame === frame)) return project;
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    layers: currentScene.layers.map((currentLayer) => currentLayer.id !== layerId ? currentLayer : ({
      ...currentLayer,
      objects: currentLayer.objects.map((item) => item.id !== objectId ? item : ({
        ...item, keyframes: (item.keyframes ?? []).filter((key) => key.frame !== frame),
      })),
    })),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

export function moveObjectKeyframe(
  project: RimProject, sceneId: string, layerId: string, objectId: string, fromFrame: number, toFrame: number,
): RimProject {
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 1 || toFrame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const layer = scene?.layers.find((item) => item.id === layerId);
  const object = layer?.objects.find((item) => item.id === objectId);
  if (!scene || toFrame > scene.durationFrames || !layer || layer.locked || !object?.keyframes?.some((key) => key.frame === fromFrame)) return project;
  if (fromFrame === toFrame || object.keyframes.some((key) => key.frame === toFrame)) return project;
  const keyframes = object.keyframes.map((key) => key.frame === fromFrame ? { ...key, frame: toFrame } : key).sort((a,b) => a.frame-b.frame);
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    layers: currentScene.layers.map((currentLayer) => currentLayer.id !== layerId ? currentLayer : ({
      ...currentLayer,
      objects: currentLayer.objects.map((item) => item.id === objectId ? { ...item, keyframes } : item),
    })),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

/** Move a camera keyframe without overwriting another key or leaving the scene range. */
export function moveCameraKeyframe(
  project: RimProject, sceneId: string, fromFrame: number, toFrame: number,
): RimProject {
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 1 || toFrame < 1) return project;
  const scene = project.scenes.find(item => item.id === sceneId);
  const keys = scene?.camera?.keyframes;
  if (!scene || !keys?.some(key => key.frame === fromFrame) ||
      toFrame > scene.durationFrames || fromFrame === toFrame ||
      keys.some(key => key.frame === toFrame)) return project;
  const keyframes: CameraKeyframe[] = keys
    .map(key => key.frame === fromFrame ? { ...key, frame: toFrame } : key)
    .sort((a, b) => a.frame - b.frame);
  const scenes = project.scenes.map(current => current.id === sceneId
    ? { ...current, camera: { ...(current.camera!), keyframes } }
    : current);
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

function normalizeCharacterPose(rig: NonNullable<CharacterDNA['skeleton']>, patch: SkeletonPose): SkeletonPose | null {
  if (validateSkeleton(rig).length) return null;
  const bones = new Map(rig.bones.map((bone) => [bone.id, bone]));
  const normalized: SkeletonPose = {};
  for (const [boneId, value] of Object.entries(patch)) {
    const bone = bones.get(boneId);
    if (!bone || !Number.isFinite(value)) return null;
    let angle = value % 360;
    if (angle > 180) angle -= 360;
    if (angle < -180) angle += 360;
    normalized[boneId] = Math.max(bone.minRotation, Math.min(bone.maxRotation, angle));
  }
  return normalized;
}

/**
 * Sets one or more local bone rotations at a scene frame. Later edits preserve the
 * interpolated pose of untouched bones and seed a rest-pose baseline at frame 1.
 */
export function setCharacterPoseAtFrame(
  project: RimProject,
  sceneId: string,
  sceneCharacterId: string,
  frame: number,
  patch: SkeletonPose,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1 || !Object.keys(patch).length) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const instance = scene?.characters.find((item) => item.id === sceneCharacterId);
  const character = instance && project.characters.find((item) => item.id === instance.characterId);
  if (!scene || !instance || !character?.skeleton || frame > scene.durationFrames) return project;
  const normalizedPatch = normalizeCharacterPose(character.skeleton, patch);
  if (!normalizedPatch) return project;

  const existing = instance.poseKeyframes ?? [];
  let baseline: SkeletonPoseKeyframe[] = [...existing];
  if (baseline.length && new Set(baseline.map((key) => key.frame)).size !== baseline.length) return project;
  if ((!baseline.length || baseline[0].frame > 1) && frame > 1) {
    baseline = [{ id: uid(), frame: 1, pose: {} }, ...baseline];
  }

  let currentPose: SkeletonPose;
  try {
    currentPose = evaluatePoseKeyframes(baseline, frame);
  } catch {
    return project;
  }
  const pose = { ...currentPose, ...normalizedPatch };
  const currentKey = baseline.find((key) => key.frame === frame);
  const nextKey: SkeletonPoseKeyframe = {
    id: currentKey?.id ?? uid(),
    frame,
    pose,
    ...(currentKey?.easing ? { easing: currentKey.easing } : {}),
  };
  const poseKeyframes = [...baseline.filter((key) => key.frame !== frame), nextKey]
    .sort((a, b) => a.frame - b.frame);
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    characters: currentScene.characters.map((current) => current.id === sceneCharacterId
      ? { ...current, poseKeyframes }
      : current),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

export function setCharacterPoseEasing(
  project: RimProject,
  sceneId: string,
  sceneCharacterId: string,
  frame: number,
  easing: import('../animation/interpolate').EasingMode,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const instance = scene?.characters.find((item) => item.id === sceneCharacterId);
  if (!scene || !instance?.poseKeyframes?.some((key) => key.frame === frame)) return project;
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    characters: currentScene.characters.map((current) => current.id !== sceneCharacterId ? current : ({
      ...current,
      poseKeyframes: current.poseKeyframes?.map((key) => key.frame === frame ? { ...key, easing } : key),
    })),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

export function deleteCharacterPoseKeyframe(
  project: RimProject,
  sceneId: string,
  sceneCharacterId: string,
  frame: number,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const instance = scene?.characters.find((item) => item.id === sceneCharacterId);
  if (!scene || !instance?.poseKeyframes?.some((key) => key.frame === frame)) return project;
  let poseKeyframes = instance.poseKeyframes.filter((key) => key.frame !== frame);
  if (poseKeyframes.length && poseKeyframes[0].frame > 1) {
    poseKeyframes = [{ id: uid(), frame: 1, pose: {} }, ...poseKeyframes];
  }
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    characters: currentScene.characters.map((current) => current.id !== sceneCharacterId ? current : ({
      ...current,
      poseKeyframes: poseKeyframes.length ? poseKeyframes : undefined,
    })),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}

export function moveCharacterPoseKeyframe(
  project: RimProject,
  sceneId: string,
  sceneCharacterId: string,
  fromFrame: number,
  toFrame: number,
): RimProject {
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 1 || toFrame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const instance = scene?.characters.find((item) => item.id === sceneCharacterId);
  const keys = instance?.poseKeyframes;
  if (!scene || !keys?.some((key) => key.frame === fromFrame) || keys.some((key) => key.frame === toFrame)) return project;
  if (toFrame > scene.durationFrames) return project;
  let poseKeyframes = keys.map((key) => key.frame === fromFrame ? { ...key, frame: toFrame } : key)
    .sort((a, b) => a.frame - b.frame);
  if (poseKeyframes.length && poseKeyframes[0].frame > 1) {
    poseKeyframes = [{ id: uid(), frame: 1, pose: {} }, ...poseKeyframes];
  }
  const scenes = project.scenes.map((currentScene) => currentScene.id !== sceneId ? currentScene : ({
    ...currentScene,
    characters: currentScene.characters.map((current) => current.id !== sceneCharacterId ? current : ({
      ...current,
      poseKeyframes,
    })),
  }));
  return { ...project, updatedAt: new Date().toISOString(), scenes };
}


/** Sets explicit compositor depth for a scene layer. Lower values render behind higher values. */
export function setSceneLayerZIndex(project: RimProject, sceneId: string, layerId: string, zIndex: number): RimProject {
  if (!Number.isInteger(zIndex) || zIndex < -100_000 || zIndex > 100_000) return project;
  const scene = project.scenes.find(item => item.id === sceneId);
  if (!scene?.layers.some(layer => layer.id === layerId)) return project;
  return {
    ...project, updatedAt: new Date().toISOString(),
    scenes: project.scenes.map(item => item.id !== sceneId ? item : ({
      ...item, layers: item.layers.map(layer => layer.id === layerId ? { ...layer, zIndex } : layer),
    })),
  };
}

/** Sets explicit compositor depth for a character instance without altering its DNA or animation. */
export function setSceneCharacterZIndex(project: RimProject, sceneId: string, instanceId: string, zIndex: number): RimProject {
  if (!Number.isInteger(zIndex) || zIndex < -100_000 || zIndex > 100_000) return project;
  const scene = project.scenes.find(item => item.id === sceneId);
  if (!scene?.characters.some(instance => instance.id === instanceId)) return project;
  return {
    ...project, updatedAt: new Date().toISOString(),
    scenes: project.scenes.map(item => item.id !== sceneId ? item : ({
      ...item, characters: item.characters.map(instance => instance.id === instanceId ? { ...instance, zIndex } : instance),
    })),
  };
}

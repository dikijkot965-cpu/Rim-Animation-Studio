import type { DrawingObject, ObjectKeyframe, RimProject, Scene } from './types';
import { uid } from './types';
import { interpolateObjectKeyframes } from '../animation/interpolate';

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
  if (!Number.isFinite(frame) || frame < 1 || !Number.isFinite(dx) || !Number.isFinite(dy)) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  const layer = scene?.layers.find((item) => item.id === layerId);
  if (!scene || !layer || layer.locked) return project;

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
  if (!scene) return project;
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

export function setObjectKeyframeEasing(
  project: RimProject,
  sceneId: string,
  objectId: string,
  frame: number,
  easing: import('../animation/interpolate').EasingMode,
): RimProject {
  if (!Number.isInteger(frame) || frame < 1) return project;
  const scene = project.scenes.find((item) => item.id === sceneId);
  if (!scene) return project;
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
  if (!scene || !scene.layers.some((layer) => !layer.locked && layer.objects.some((object) => object.id === objectId))) {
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

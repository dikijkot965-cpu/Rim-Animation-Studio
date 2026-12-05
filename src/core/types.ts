export type Point = { x: number; y: number };
export type KeyframeEasing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';
export type ObjectKeyframe = { id: string; frame: number; x: number; y: number; rotation: number; scaleX: number; scaleY: number; opacity: number; easing?: KeyframeEasing };
export type DrawingObject = {
  id: string; kind: 'path' | 'ellipse' | 'rect'; points?: Point[];
  x: number; y: number; width: number; height: number;
  stroke: string; fill: string; strokeWidth: number; opacity: number;
  keyframes?: ObjectKeyframe[];
};
export type CharacterDNA = {
  id: string; name: string; description: string; palette: string[];
  locked: boolean; referenceAssetIds: string[];
  proportions: { headScale: number; torsoScale: number; limbScale: number };
  appearance: { hair: string; eyes: string; clothing: string; accessories: string[] };
};
export type Layer = { id: string; name: string; visible: boolean; locked: boolean; opacity: number; objects: DrawingObject[] };
export type Keyframe = { id: string; frame: number; x: number; y: number; rotation: number; scaleX: number; scaleY: number };
export type SceneCharacter = { id: string; characterId: string; name: string; keyframes: Keyframe[] };
export type Scene = { id: string; name: string; durationFrames: number; background: string; layers: Layer[]; characters: SceneCharacter[] };
export type RimProject = { format: 'rimanim'; schemaVersion: 1; id: string; name: string; createdAt: string; updatedAt: string; settings: { width: number; height: number; fps: number }; characters: CharacterDNA[]; scenes: Scene[] };
export const uid = () => globalThis.crypto?.randomUUID?.() ?? `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
export function createProject(name = 'Новый проект'): RimProject {
  const now = new Date().toISOString();
  return { format: 'rimanim', schemaVersion: 1, id: uid(), name, createdAt: now, updatedAt: now,
    settings: { width: 1920, height: 1080, fps: 24 }, characters: [],
    scenes: [{ id: uid(), name: 'Сцена 1', durationFrames: 240, background: '#e8e4dc', layers: [
      { id: uid(), name: 'Фон', visible: true, locked: false, opacity: 1, objects: [] },
      { id: uid(), name: 'Персонажи', visible: true, locked: false, opacity: 1, objects: [] },
      { id: uid(), name: 'Передний план', visible: true, locked: false, opacity: 1, objects: [] }
    ], characters: [] }] };
}

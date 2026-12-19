import type { CharacterDNA, RimProject, SceneCharacter } from './types';
import { createProject, uid } from './types';
import { createHumanoidSkeleton } from '../animation/skeleton';

/**
 * Creates a complete, editable first project with a visible procedural biped,
 * a validated 16-bone rig, named pose keys and deterministic secondary motion.
 * The template is intentionally self-contained: it needs no imported assets.
 */
export function createStarterCharacterProject(name = 'Стартовый персонаж — учебная сцена'): RimProject {
  const project = createProject(name);
  project.settings = { width: 640, height: 360, fps: 24 };
  const scene = project.scenes[0];
  scene.name = 'Первая сцена';
  scene.durationFrames = 48;
  scene.background = '#e9e5dc';
  scene.camera = { x: 320, y: 180, zoom: 1, rotation: 0 };
  scene.layers[0].name = 'Фон';
  scene.layers[1].name = 'Персонаж';
  scene.layers[2].name = 'Передний план';

  const characterId = uid();
  const character: CharacterDNA = {
    id: characterId,
    name: 'Персонаж 01',
    description: 'Готовый процедурный персонаж с 16-костным скелетом. Изменяйте паспорт, позы и анимацию.',
    palette: ['#315b50', '#d8ad8d', '#302b2a'],
    locked: false,
    referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: 'Короткие', eyes: 'Тёмные', clothing: 'Повседневная одежда', accessories: [] },
    skeleton: createHumanoidSkeleton(),
  };

  const instance: SceneCharacter = {
    id: uid(),
    characterId,
    name: character.name,
    keyframes: [
      { id: uid(), frame: 1, x: 320, y: 178, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: uid(), frame: 24, x: 330, y: 178, rotation: 0, scaleX: 1, scaleY: 1, easing: 'ease-in-out' },
      { id: uid(), frame: 48, x: 320, y: 178, rotation: 0, scaleX: 1, scaleY: 1 },
    ],
    poseKeyframes: [
      { id: uid(), frame: 1, pose: {} },
      { id: uid(), frame: 24, pose: { 'upper-arm-right': -18, 'forearm-right': 28 }, easing: 'ease-in-out' },
      { id: uid(), frame: 48, pose: {} },
    ],
    secondaryMotion: [{ type: 'breathing', amplitude: 1.2, frequency: 0.25, boneIds: ['torso', 'neck'] }],
  };

  project.characters = [character];
  scene.characters = [instance];
  project.updatedAt = new Date().toISOString();
  return project;
}

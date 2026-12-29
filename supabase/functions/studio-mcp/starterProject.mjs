import { createHumanoidMesh } from './_shared/src/animation/characterPresets.mjs';
const uid = () => crypto.randomUUID();

function bone(id, name, parentId, length, restAngle, minRotation, maxRotation, attachment) {
  return {
    id, name, parentId, length, restAngle, rotation: 0, minRotation, maxRotation,
    ...(attachment === undefined ? {} : { attachment }),
  };
}

/**
 * Builds the same self-contained 16-bone starter character used by the local editor.
 * No external image/audio assets are required; the project is immediately renderable.
 */
export function createStarterCharacterProject(name = 'Стартовый персонаж — учебная сцена', durationFrames = 288) {
  if (!Number.isInteger(durationFrames) || durationFrames < 48 || durationFrames > 10800) throw new RangeError('Starter duration must be an integer from 48 to 10800 frames');
  const middleFrame = Math.max(2, Math.round(durationFrames / 2));
  const now = new Date().toISOString();
  const projectId = uid();
  const sceneId = uid();
  const characterId = uid();
  const instanceId = uid();
  const backgroundLayerId = uid();
  const characterLayerId = uid();
  const foregroundLayerId = uid();
  const key = (frame, pose = {}, easing) => ({
    id: uid(), frame, pose,
    ...(easing ? { easing } : {}),
  });

  const skeleton = {
    rootBoneId: 'pelvis',
    bones: [
      bone('pelvis', 'Таз', null, 46, 0, -20, 20),
      bone('torso', 'Туловище', 'pelvis', 104, -90, -18, 18, 0.5),
      bone('neck', 'Шея', 'torso', 20, -90, -25, 25, 0.92),
      bone('head', 'Голова', 'neck', 44, -90, -35, 35),
      bone('upper-arm-left', 'Плечо слева', 'torso', 48, -90, -95, 95, 0.82),
      bone('forearm-left', 'Предплечье слева', 'upper-arm-left', 42, 0, -135, 135),
      bone('hand-left', 'Кисть слева', 'forearm-left', 18, 0, -80, 80),
      bone('upper-arm-right', 'Плечо справа', 'torso', 48, 90, -95, 95, 0.82),
      bone('forearm-right', 'Предплечье справа', 'upper-arm-right', 42, 0, -135, 135),
      bone('hand-right', 'Кисть справа', 'forearm-right', 18, 0, -80, 80),
      bone('thigh-left', 'Бедро слева', 'pelvis', 65, 90, -75, 75, 0.25),
      bone('shin-left', 'Голень слева', 'thigh-left', 60, 0, -110, 110),
      bone('foot-left', 'Ступня слева', 'shin-left', 24, 90, -45, 45),
      bone('thigh-right', 'Бедро справа', 'pelvis', 65, 90, -75, 75, 0.75),
      bone('shin-right', 'Голень справа', 'thigh-right', 60, 0, -110, 110),
      bone('foot-right', 'Ступня справа', 'shin-right', 24, 90, -45, 45),
    ],
  };

  const character = {
    id: characterId,
    name: 'Персонаж 01',
    description: 'Готовый процедурный персонаж с 16-костным скелетом. Изменяйте паспорт, позы и анимацию.',
    palette: ['#315b50', '#d8ad8d', '#302b2a'],
    locked: false,
    referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: 'Короткие', eyes: 'Тёмные', clothing: 'Повседневная одежда', accessories: [] },
    skeleton,
  };
  character.mesh = createHumanoidMesh(character);

  const instance = {
    id: instanceId,
    characterId,
    name: character.name,
    keyframes: [
      { id: uid(), frame: 1, x: 320, y: 178, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: uid(), frame: middleFrame, x: 330, y: 178, rotation: 0, scaleX: 1, scaleY: 1, easing: 'ease-in-out' },
      { id: uid(), frame: durationFrames, x: 320, y: 178, rotation: 0, scaleX: 1, scaleY: 1 },
    ],
    poseKeyframes: [
      key(1),
      key(middleFrame, { 'upper-arm-right': -18, 'forearm-right': 28 }, 'ease-in-out'),
      key(durationFrames),
    ],
    secondaryMotion: [{ type: 'breathing', amplitude: 1.2, frequency: 0.25, boneIds: ['torso', 'neck'] }],
  };

  return {
    format: 'rimanim',
    schemaVersion: 1,
    id: projectId,
    name,
    createdAt: now,
    updatedAt: now,
    settings: { width: 640, height: 360, fps: 24 },
    characters: [character],
    motionLibrary: [],
    scenes: [{
      id: sceneId,
      name: 'Первая сцена',
      durationFrames,
      background: '#e9e5dc',
      camera: { x: 320, y: 180, zoom: 1, rotation: 0 },
      layers: [
        { id: backgroundLayerId, name: 'Фон', visible: true, locked: false, opacity: 1, objects: [] },
        { id: characterLayerId, name: 'Персонаж', visible: true, locked: false, opacity: 1, objects: [] },
        { id: foregroundLayerId, name: 'Передний план', visible: true, locked: false, opacity: 1, objects: [] },
      ],
      characters: [instance],
    }],
  };
}

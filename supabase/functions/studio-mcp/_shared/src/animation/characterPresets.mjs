const PRESETS = Object.freeze({
  'female-casual': {
    name: 'Female casual',
    palette: ['#536f91', '#d8ad92', '#392b25'],
    proportions: { headScale: 1.02, torsoScale: 0.94, limbScale: 1 },
    appearance: { hair: 'Длинные', eyes: 'Карие', clothing: 'Повседневная одежда', accessories: ['Сумка через плечо'] },
  },
  'male-casual': {
    name: 'Male casual',
    palette: ['#496b59', '#c99576', '#302722'],
    proportions: { headScale: 1, torsoScale: 1.08, limbScale: 1.03 },
    appearance: { hair: 'Короткие', eyes: 'Карие', clothing: 'Повседневная одежда', accessories: [] },
  },
  'neutral-hoodie': {
    name: 'Neutral hoodie',
    palette: ['#596273', '#cda88f', '#3b302b'],
    proportions: { headScale: 1, torsoScale: 1.06, limbScale: 1 },
    appearance: { hair: 'Средние', eyes: 'Тёмные', clothing: 'Худи', accessories: [] },
  },
  'messenger-user': {
    name: 'Messenger user',
    palette: ['#354d79', '#d1a487', '#292522'],
    proportions: { headScale: 1, torsoScale: 1.04, limbScale: 1 },
    appearance: { hair: 'Короткие', eyes: 'Тёмные', clothing: 'Фирменное худи RIM', accessories: ['Знак RIM'] },
  },
});

const vector = (angle, length) => ({ x: Math.cos(angle * Math.PI / 180) * length, y: Math.sin(angle * Math.PI / 180) * length });

function evaluateBindPose(skeleton) {
  if (!skeleton || !Array.isArray(skeleton.bones) || !skeleton.bones.length) throw new TypeError('Character preset requires a valid skeleton');
  const byId = new Map(skeleton.bones.map(bone => [bone.id, bone]));
  if (byId.size !== skeleton.bones.length || !byId.has(skeleton.rootBoneId)) throw new TypeError('Character skeleton IDs or root are invalid');
  const state = new Map(), ordered = [];
  const visit = bone => {
    const mark = state.get(bone.id) ?? 0;
    if (mark === 1) throw new TypeError('Character skeleton contains a parent cycle');
    if (mark === 2) return;
    state.set(bone.id, 1);
    if (bone.parentId !== null) {
      const parent = byId.get(bone.parentId);
      if (!parent) throw new TypeError('Character skeleton references a missing parent');
      visit(parent);
    }
    state.set(bone.id, 2);
    ordered.push(bone);
  };
  for (const bone of skeleton.bones) visit(bone);
  const transforms = new Map();
  for (const bone of ordered) {
    const parent = bone.parentId === null ? null : transforms.get(bone.parentId);
    let start = parent ? { ...parent.end } : { x: 0, y: 0 };
    if (parent) {
      const parentBone = byId.get(bone.parentId);
      const offset = vector(parent.worldAngle, parentBone.length * (bone.attachment ?? 1));
      start = { x: parent.start.x + offset.x, y: parent.start.y + offset.y };
    }
    const worldAngle = (parent?.worldAngle ?? 0) + bone.restAngle + bone.rotation;
    const offset = vector(worldAngle, bone.length);
    transforms.set(bone.id, { boneId: bone.id, start, end: { x: start.x + offset.x, y: start.y + offset.y }, worldAngle });
  }
  return skeleton.bones.map(bone => transforms.get(bone.id));
}

export function createHumanoidMesh(character) {
  const bones = evaluateBindPose(character?.skeleton);
  const vertices = [], polygons = [];
  const palette = character.palette ?? [];
  const clothing = palette[0] || '#35594e', skin = palette[1] || '#d9b99a', hair = palette[2] || '#292522';
  const addPolygon = (id, points, boneId, fill, layer) => {
    const vertexIds = points.map((point, index) => {
      const vertexId = id + '-v' + index;
      vertices.push({ id: vertexId, x: point.x, y: point.y, weights: { [boneId]: 1 } });
      return vertexId;
    });
    polygons.push({ id, vertexIds, fill, stroke: '#252a28', strokeWidth: 2, layer });
  };
  for (const bone of bones) {
    if (bone.boneId === 'head') {
      const radius = 22;
      const head = Array.from({ length: 12 }, (_, i) => ({ x: bone.end.x + Math.cos(i * Math.PI / 6) * radius * .82, y: bone.end.y + Math.sin(i * Math.PI / 6) * radius }));
      addPolygon('mesh-head', head, bone.boneId, skin, 20);
      const cap = Array.from({ length: 8 }, (_, i) => ({ x: bone.end.x + Math.cos(Math.PI + i * Math.PI / 7) * radius * .82, y: bone.end.y - radius * .35 + Math.sin(Math.PI + i * Math.PI / 7) * radius * .5 }));
      addPolygon('mesh-hair', cap, bone.boneId, hair, 21);
      if (character.appearance?.hair === 'Длинные') {
        addPolygon('mesh-hair-back', [
          { x: bone.end.x - 18, y: bone.end.y - 5 }, { x: bone.end.x + 18, y: bone.end.y - 5 },
          { x: bone.start.x + 23, y: bone.start.y + 32 }, { x: bone.start.x - 23, y: bone.start.y + 32 },
        ], bone.boneId, hair, 19);
      }
      continue;
    }
    if (bone.boneId === 'neck') continue;
    const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y, length = Math.hypot(dx, dy) || 1;
    const width = bone.boneId.includes('thigh') ? 13 : bone.boneId.includes('shin') ? 10 : bone.boneId.includes('arm') ? 9 : bone.boneId === 'torso' ? 24 : bone.boneId === 'pelvis' ? 19 : 5;
    const nx = -dy / length * width, ny = dx / length * width;
    addPolygon('mesh-' + bone.boneId, [
      { x: bone.start.x + nx, y: bone.start.y + ny }, { x: bone.end.x + nx, y: bone.end.y + ny },
      { x: bone.end.x - nx, y: bone.end.y - ny }, { x: bone.start.x - nx, y: bone.start.y - ny },
    ], bone.boneId, bone.boneId.startsWith('hand') ? skin : clothing, bone.boneId === 'torso' ? 10 : 5);
  }
  const torso = bones.find(bone => bone.boneId === 'torso');
  if (torso && character.appearance?.clothing === 'Фирменное худи RIM') {
    const x = (torso.start.x + torso.end.x) / 2, y = (torso.start.y + torso.end.y) / 2;
    addPolygon('mesh-rim-mark', [{x:x-5,y:y-5},{x:x+5,y:y-5},{x:x+5,y:y+5},{x:x-5,y:y+5}], 'torso', '#f4f1e9', 11);
  }
  return { vertices, polygons };
}

export function listCharacterPresets() {
  return Object.entries(PRESETS).map(([id, preset]) => ({ id, name: preset.name, palette: [...preset.palette], proportions: { ...preset.proportions }, appearance: { ...preset.appearance, accessories: [...preset.appearance.accessories] } }));
}

export function applyCharacterPreset(character, presetId) {
  if (!character || typeof character !== 'object' || !character.skeleton) throw new TypeError('Character DNA with a skeleton is required');
  if (character.locked) throw new Error('Character is locked; unlock it before applying a preset');
  const preset = PRESETS[presetId];
  if (!preset) throw new RangeError('Unknown character preset: ' + presetId);
  const updated = {
    ...character,
    palette: [...preset.palette],
    proportions: { ...preset.proportions },
    appearance: { ...preset.appearance, accessories: [...preset.appearance.accessories] },
    revision: (character.revision ?? 1) + 1,
  };
  updated.mesh = createHumanoidMesh(updated);
  return updated;
}

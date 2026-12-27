const TEMPLATES = new Set(['blank', 'dialog-two-shot', 'walk-through', 'room-preset']);
const MAX_CHARACTERS = 8;
const DEFAULT_DURATION = 240;

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(label + ' must be finite and within [' + min + ', ' + max + ']');
  }
  return value;
}

function layer(id, name, zIndex, objects = []) {
  return { id, name, visible: true, locked: false, opacity: 1, zIndex, objects };
}

function rect(createId, name, x, y, width, height, fill, zIndex = 0) {
  return {
    id: createId(), kind: 'rect', x, y, width, height,
    stroke: 'none', fill, strokeWidth: 0, opacity: 1
  };
}

function characterInstance(createId, character, x, y, rotation, durationFrames, walkEndX) {
  const first = {
    id: createId(), frame: 1, x, y, rotation, scaleX: 1, scaleY: 1,
    ...(walkEndX === undefined ? {} : { easing: 'ease-in-out' })
  };
  const keyframes = walkEndX === undefined
    ? [first]
    : [first, {
      id: createId(), frame: durationFrames, x: walkEndX, y,
      rotation, scaleX: 1, scaleY: 1
    }];
  return {
    id: createId(), characterId: character.id, name: character.name,
    keyframes, poseKeyframes: []
  };
}

function validateCharacterIds(project, characterIds, template) {
  if (!Array.isArray(characterIds) || characterIds.length > MAX_CHARACTERS) {
    throw new TypeError('characterIds must contain at most eight character IDs');
  }
  if (new Set(characterIds).size !== characterIds.length) throw new Error('characterIds must be unique');
  const characters = characterIds.map(id => {
    const character = project.characters.find(item => item.id === id);
    if (!character) throw new Error('Character DNA not found: ' + id);
    return character;
  });
  if (template === 'dialog-two-shot' && characters.length !== 2) {
    throw new Error('dialog-two-shot requires exactly two Character DNA records');
  }
  if (template === 'walk-through' && characters.length < 1) {
    throw new Error('walk-through requires at least one Character DNA record');
  }
  if (template === 'blank' && characters.length) {
    throw new Error('blank template does not accept characterIds; add characters after creating the scene');
  }
  return characters;
}

/**
 * Append a production-ready scene scaffold to a validated .rimanim project.
 * The helper is pure: it clones the input and never mutates the caller's project.
 */
export function createSceneTemplate(project, args, createId) {
  if (!project || typeof project !== 'object' || !Array.isArray(project.scenes) || !Array.isArray(project.characters)) {
    throw new TypeError('A validated RIM project is required');
  }
  if (typeof createId !== 'function') throw new TypeError('createId must be a function');
  if (!TEMPLATES.has(args?.template)) throw new Error('Unsupported scene template');
  if (typeof args.sceneId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(args.sceneId)) {
    throw new TypeError('sceneId must contain 1–80 letters, numbers, underscores or hyphens');
  }
  if (project.scenes.some(scene => scene.id === args.sceneId)) throw new Error('Scene ID already exists');
  const width = finite(project.settings?.width, 'Project width', 1, 7680);
  const height = finite(project.settings?.height, 'Project height', 1, 4320);
  const durationFrames = args.durationFrames ?? DEFAULT_DURATION;
  if (!Number.isInteger(durationFrames) || durationFrames < 1 || durationFrames > 10800) {
    throw new RangeError('durationFrames must be an integer from 1 to 10,800');
  }
  if (args.template === 'walk-through' && durationFrames < 60) {
    throw new RangeError('walk-through requires at least 60 frames');
  }
  const characters = validateCharacterIds(project, args.characterIds ?? [], args.template);
  const sceneName = args.sceneName === undefined
    ? ({ blank: 'Новая сцена', 'dialog-two-shot': 'Диалог — два персонажа', 'walk-through': 'Проходка', 'room-preset': 'Интерьер' }[args.template])
    : args.sceneName;
  if (typeof sceneName !== 'string' || !sceneName.trim() || sceneName.length > 120) {
    throw new TypeError('sceneName must contain 1–120 characters');
  }

  const next = structuredClone(project);
  const background = {
    blank: '#e8e4dc',
    'dialog-two-shot': '#dce6ed',
    'walk-through': '#dce9df',
    'room-preset': '#d8d1c6'
  }[args.template];
  const backgroundObjects = args.template === 'room-preset'
    ? [
      rect(createId, 'Задняя стена', 0, 0, width, height * 0.72, '#e9e1d3'),
      rect(createId, 'Пол', 0, height * 0.72, width, height * 0.28, '#9b8068'),
      rect(createId, 'Оконная ниша', width * 0.68, height * 0.16, width * 0.19, height * 0.34, '#a9c8d8'),
      rect(createId, 'Подоконник', width * 0.66, height * 0.49, width * 0.23, height * 0.025, '#795f4e')
    ]
    : [];
  const layers = args.template === 'room-preset'
    ? [
      layer(createId(), 'Архитектура', 0, backgroundObjects),
      layer(createId(), 'Реквизит', 10),
      layer(createId(), 'Персонажи', 20),
      layer(createId(), 'Передний план', 30)
    ]
    : [
      layer(createId(), 'Фон', 0),
      layer(createId(), 'Персонажи', 20),
      layer(createId(), 'Передний план', 30)
    ];

  let instances = [];
  if (args.template === 'dialog-two-shot') {
    instances = [
      characterInstance(createId, characters[0], width * 0.32, height * 0.72, 0, durationFrames),
      characterInstance(createId, characters[1], width * 0.68, height * 0.72, 180, durationFrames)
    ];
  } else if (args.template === 'walk-through') {
    instances = characters.map((character, index) => {
      const stagger = index * width * 0.025;
      const startX = width * 0.12 + stagger;
      const endX = width * 0.88 + stagger;
      return characterInstance(createId, character, startX, height * 0.72, 0, durationFrames, endX);
    });
  } else if (args.template === 'room-preset') {
    instances = characters.map((character, index) =>
      characterInstance(createId, character, width * (0.42 + index * 0.08), height * 0.72, 0, durationFrames));
  }

  const zoom = args.template === 'dialog-two-shot' ? 0.78 : args.template === 'walk-through' ? 0.9 : 1;
  const camera = {
    x: width / 2, y: height / 2, zoom, rotation: 0,
    keyframes: [{
      id: createId(), frame: 1, x: width / 2, y: height / 2, zoom, rotation: 0,
      ...(durationFrames > 1 ? { easing: 'ease-in-out' } : {})
    }]
  };
  const scene = {
    id: args.sceneId, name: sceneName.trim(), durationFrames, background,
    layers, characters: instances, camera
  };
  next.scenes.push(scene);
  return {
    project: next,
    scene,
    template: args.template,
    createdCharacterInstances: instances.length,
    layerCount: layers.length,
    objectCount: layers.reduce((sum, item) => sum + item.objects.length, 0)
  };
}

function initialTransform(instance, width, height) {
  const key = [...(instance.keyframes ?? [])].sort((a, b) => a.frame - b.frame)[0];
  return {
    x: finite(key?.x ?? width / 2, 'Character x'),
    y: finite(key?.y ?? height / 2, 'Character y'),
    rotation: finite(key?.rotation ?? 0, 'Character rotation')
  };
}

function shiftTrack(instance, deltaX, deltaY, rotationDelta, createId, initial) {
  let keys = Array.isArray(instance.keyframes) ? instance.keyframes : [];
  if (!keys.length) {
    keys = [{
      id: createId(), frame: 1, x: initial.x, y: initial.y, rotation: initial.rotation, scaleX: 1, scaleY: 1
    }];
  }
  const updated = keys.map(key => {
    const next = {
      ...key,
      x: finite(key.x + deltaX, 'Laid-out character x'),
      y: finite(key.y + deltaY, 'Laid-out character y'),
      rotation: finite(key.rotation + rotationDelta, 'Laid-out character rotation', -100000, 100000)
    };
    return next;
  }).sort((a, b) => a.frame - b.frame);
  instance.keyframes = updated;
  return updated.length;
}

/**
 * Apply a non-destructive global layout to selected character transform tracks.
 * Every authored key receives the same spatial/rotational offset, preserving timing,
 * easing, relative motion and the original animation path.
 */
export function layoutSceneCharacters(project, args, createId) {
  if (!project || typeof project !== 'object' || !Array.isArray(project.scenes)) {
    throw new TypeError('A validated RIM project is required');
  }
  if (typeof createId !== 'function') throw new TypeError('createId must be a function');
  const scene = project.scenes.find(item => item.id === args.sceneId);
  if (!scene) throw new Error('Scene not found');
  const ids = args.instanceIds;
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > MAX_CHARACTERS || new Set(ids).size !== ids.length) {
    throw new TypeError('instanceIds must contain 2–8 unique character instance IDs');
  }
  const selected = ids.map(id => {
    const instance = scene.characters.find(item => item.id === id);
    if (!instance) throw new Error('Character instance not found: ' + id);
    return instance;
  });
  const width = finite(project.settings?.width, 'Project width', 16, 3840);
  const height = finite(project.settings?.height, 'Project height', 16, 2160);
  const ordered = selected.map(instance => ({ instance, before: initialTransform(instance, width, height) }))
    .sort((a, b) => a.before.x - b.before.x || a.instance.id.localeCompare(b.instance.id));
  const operation = args.operation;
  const targets = new Map();

  if (operation === 'align-bottom' || operation === 'align-center-y') {
    const targetY = args.y === undefined
      ? (operation === 'align-bottom'
        ? Math.max(...ordered.map(item => item.before.y))
        : ordered.reduce((sum, item) => sum + item.before.y, 0) / ordered.length)
      : finite(args.y, 'Layout y');
    for (const item of ordered) targets.set(item.instance.id, { ...item.before, y: targetY });
  } else if (operation === 'space-evenly-x') {
    const margin = args.margin === undefined ? width * 0.1 : finite(args.margin, 'Layout margin', 0, width / 2);
    if (margin * 2 >= width) throw new RangeError('Layout margin must leave positive horizontal space');
    ordered.forEach((item, index) => {
      const x = margin + (width - margin * 2) * (index / (ordered.length - 1));
      targets.set(item.instance.id, { ...item.before, x });
    });
  } else if (operation === 'face-each-other') {
    ordered.forEach((item, index) => {
      const rotation = index < ordered.length / 2 ? 0 : 180;
      targets.set(item.instance.id, { ...item.before, rotation });
    });
  } else if (operation === 'keep-distance') {
    if (ordered.length !== 2) throw new Error('keep-distance requires exactly two character instances');
    const distance = finite(args.distance, 'Character distance', 1, width);
    const center = (ordered[0].before.x + ordered[1].before.x) / 2;
    targets.set(ordered[0].instance.id, { ...ordered[0].before, x: center - distance / 2 });
    targets.set(ordered[1].instance.id, { ...ordered[1].before, x: center + distance / 2 });
  } else {
    throw new Error('Unsupported character layout operation');
  }

  const next = structuredClone(project);
  const nextScene = next.scenes.find(item => item.id === args.sceneId);
  const changes = [];
  for (const item of ordered) {
    const target = targets.get(item.instance.id);
    const deltaX = target.x - item.before.x;
    const deltaY = target.y - item.before.y;
    const rotationDelta = target.rotation - item.before.rotation;
    const instance = nextScene.characters.find(value => value.id === item.instance.id);
    const keyframeCount = shiftTrack(instance, deltaX, deltaY, rotationDelta, createId, item.before);
    changes.push({
      instanceId: instance.id, name: instance.name,
      before: item.before, after: target,
      delta: { x: deltaX, y: deltaY, rotation: rotationDelta },
      keyframeCount
    });
  }
  return {
    project: next, sceneId: scene.id, operation,
    changedInstances: changes.length, changes
  };
}


function easeValue(progress, mode = 'linear') {
  const value = Math.max(0, Math.min(1, progress));
  const match = typeof mode === 'string' && /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);
  if (match) {
    const [x1, y1, x2, y2] = match.slice(1).map(Number);
    if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1 || Math.abs(y1) > 10 || Math.abs(y2) > 10) {
      throw new RangeError('Object keyframe easing has invalid cubic-bezier control points');
    }
    const cubic = (t, a, b) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t ** 2 * b + t ** 3;
    let t = value, low = 0, high = 1;
    for (let index = 0; index < 24; index += 1) {
      const x = cubic(t, x1, x2);
      if (Math.abs(x - value) < 1e-7) break;
      if (x < value) low = t; else high = t;
      t = (low + high) / 2;
    }
    return cubic(t, y1, y2);
  }
  if (mode === 'linear' || mode === undefined) return value;
  if (mode === 'ease-in') return value * value;
  if (mode === 'ease-out') return 1 - (1 - value) ** 2;
  if (mode === 'ease-in-out') return value < 0.5 ? 2 * value * value : 1 - ((-2 * value + 2) ** 2) / 2;
  throw new Error('Unsupported object keyframe easing: ' + mode);
}

function angleDelta(from, to) {
  const delta = ((to - from + 540) % 360) - 180;
  return delta === -180 ? 180 : delta;
}

function sampleObjectTransform(object, frame) {
  const base = {
    x: object.x, y: object.y, rotation: 0,
    scaleX: 1, scaleY: 1, opacity: object.opacity ?? 1
  };
  const keys = [...(object.keyframes ?? [])].sort((a, b) => a.frame - b.frame);
  const fields = ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity'];
  const read = key => Object.fromEntries(fields.map(field => [field, key[field] ?? base[field]]));
  if (!keys.length) return base;
  if (frame <= keys[0].frame) return { ...base, ...read(keys[0]) };
  if (frame >= keys.at(-1).frame) return { ...base, ...read(keys.at(-1)) };
  const index = keys.findIndex(key => key.frame >= frame);
  const left = keys[index - 1], right = keys[index];
  const t = easeValue((frame - left.frame) / (right.frame - left.frame), left.easing);
  const a = read(left), b = read(right), result = {};
  for (const field of fields) {
    result[field] = field === 'rotation'
      ? a[field] + angleDelta(a[field], b[field]) * t
      : a[field] + (b[field] - a[field]) * t;
  }
  return result;
}

function handContactTransform(object, sampled, hand, offsetX, offsetY, rotationOffset) {
  if (!hand || !Number.isFinite(hand.x) || !Number.isFinite(hand.y) || !Number.isFinite(hand.rotation)) {
    throw new TypeError('Hand resolver must return finite scene-space x/y/rotation values');
  }
  return {
    ...sampled,
    x: hand.x + offsetX - Math.abs(object.width * sampled.scaleX) / 2,
    y: hand.y + offsetY - Math.abs(object.height * sampled.scaleY) / 2,
    rotation: hand.rotation + rotationOffset
  };
}

/**
 * Author a take/put/snap prop interaction against an evaluated hand-bone endpoint.
 * The MCP adapter injects the same frame evaluator used by rig readback/rendering.
 */
export function applyPropInteraction(project, args, createId, resolveHand) {
  if (!project || typeof project !== 'object' || !Array.isArray(project.scenes)) {
    throw new TypeError('A validated RIM project is required');
  }
  if (typeof createId !== 'function' || typeof resolveHand !== 'function') {
    throw new TypeError('Prop interaction requires ID and hand-pose resolvers');
  }
  const scene = project.scenes.find(item => item.id === args.sceneId);
  if (!scene) throw new Error('Scene not found');
  const layer = scene.layers.find(item => item.id === args.layerId);
  if (!layer) throw new Error('Layer not found');
  if (layer.locked) throw new Error('Cannot interact with a prop on a locked layer');
  const object = layer.objects.find(item => item.id === args.objectId);
  if (!object) throw new Error('Prop object not found in the selected layer');
  const instance = scene.characters.find(item => item.id === args.instanceId);
  if (!instance) throw new Error('Character instance not found');
  const character = project.characters.find(item => item.id === instance.characterId);
  if (!character?.skeleton?.bones?.length) throw new Error('Prop interaction requires a character with a skeleton rig');
  if (typeof args.handBoneId !== 'string' || !character.skeleton.bones.some(bone => bone.id === args.handBoneId)) {
    throw new Error('handBoneId must reference a bone in the selected Character DNA');
  }
  const frameInScene = frame => {
    if (!Number.isInteger(frame) || frame < 1 || frame > scene.durationFrames) {
      throw new RangeError('Prop interaction frame must be inside the scene duration');
    }
  };
  const offsetX = finite(args.offsetX ?? 0, 'Hand contact offsetX', -10000, 10000);
  const offsetY = finite(args.offsetY ?? 0, 'Hand contact offsetY', -10000, 10000);
  const rotationOffset = finite(args.rotationOffset ?? 0, 'Hand contact rotationOffset', -360, 360);
  const action = args.action;
  let frames, transforms, contacts = {};
  if (action === 'snap-hand') {
    frameInScene(args.frame);
    const sampled = sampleObjectTransform(object, args.frame);
    const hand = resolveHand(character, instance, args.frame, args.handBoneId, project, scene);
    const target = handContactTransform(object, sampled, hand, offsetX, offsetY, rotationOffset);
    frames = [args.frame];
    transforms = [target];
    contacts[args.frame] = { x: hand.x, y: hand.y, rotation: hand.rotation };
  } else if (action === 'take' || action === 'put') {
    frameInScene(args.startFrame);
    frameInScene(args.endFrame);
    if (args.startFrame >= args.endFrame) throw new RangeError('Prop interaction startFrame must be before endFrame');
    const start = sampleObjectTransform(object, args.startFrame);
    const end = sampleObjectTransform(object, args.endFrame);
    if (action === 'take') {
      const hand = resolveHand(character, instance, args.endFrame, args.handBoneId, project, scene);
      frames = [args.startFrame, args.endFrame];
      transforms = [start, handContactTransform(object, end, hand, offsetX, offsetY, rotationOffset)];
      contacts[args.endFrame] = { x: hand.x, y: hand.y, rotation: hand.rotation };
    } else {
      const hand = resolveHand(character, instance, args.startFrame, args.handBoneId, project, scene);
      const targetX = finite(args.targetX, 'Put targetX');
      const targetY = finite(args.targetY, 'Put targetY');
      frames = [args.startFrame, args.endFrame];
      transforms = [
        handContactTransform(object, start, hand, offsetX, offsetY, rotationOffset),
        { ...end, x: targetX - Math.abs(object.width * end.scaleX) / 2, y: targetY - Math.abs(object.height * end.scaleY) / 2 }
      ];
      contacts[args.startFrame] = { x: hand.x, y: hand.y, rotation: hand.rotation };
    }
  } else {
    throw new Error('Unsupported prop interaction action');
  }
  const existing = object.keyframes ?? [];
  const targetFrames = new Set(frames);
  const collisions = existing.filter(key => targetFrames.has(key.frame));
  if (collisions.length && args.replaceExisting !== true) {
    throw new Error('Prop interaction collides with existing object keyframes; set replaceExisting=true to replace them');
  }
  const byFrame = new Map(collisions.map(key => [key.frame, key.id]));
  const inserted = frames.map((frame, index) => {
    const transform = transforms[index];
    const key = {
      id: byFrame.get(frame) ?? createId(), frame,
      x: finite(transform.x, 'Prop interaction x'),
      y: finite(transform.y, 'Prop interaction y'),
      rotation: finite(transform.rotation, 'Prop interaction rotation', -100000, 100000),
      scaleX: finite(transform.scaleX, 'Prop interaction scaleX', -100, 100),
      scaleY: finite(transform.scaleY, 'Prop interaction scaleY', -100, 100),
      opacity: finite(transform.opacity, 'Prop interaction opacity', 0, 1),
      ...(index === 0 && frames.length > 1 ? { easing: args.easing ?? 'ease-in-out' } : {})
    };
    easeValue(0.5, key.easing);
    return key;
  });
  const next = structuredClone(project);
  const nextObject = next.scenes.find(item => item.id === args.sceneId).layers
    .find(item => item.id === args.layerId).objects.find(item => item.id === args.objectId);
  const merged = [...existing.filter(key => !targetFrames.has(key.frame)), ...inserted].sort((a, b) => a.frame - b.frame);
  if (merged.length > 1000) throw new RangeError('Prop interaction would exceed the 1,000-keyframe object track limit');
  nextObject.keyframes = merged;
  return {
    project: next, sceneId: scene.id, layerId: layer.id, objectId: object.id,
    instanceId: instance.id, handBoneId: args.handBoneId, action,
    keyframes: inserted, contactPoints: contacts,
    replacedKeyframes: collisions.length
  };
}

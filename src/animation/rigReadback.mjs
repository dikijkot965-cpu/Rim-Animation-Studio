const DEG = Math.PI / 180;

function easeProgress(value, mode = 'linear') {
  if (mode === undefined || mode === 'linear') return value;
  if (mode === 'ease-in') return value * value;
  if (mode === 'ease-out') return 1 - (1 - value) ** 2;
  if (mode === 'ease-in-out') return value < 0.5
    ? 2 * value * value
    : 1 - ((-2 * value + 2) ** 2) / 2;
  const match = typeof mode === 'string' && /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);
  if (!match) throw new Error('Unsupported rig readback easing: ' + mode);
  const [x1, y1, x2, y2] = match.slice(1).map(Number);
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1 || ![y1, y2].every(Number.isFinite)) {
    throw new Error('Invalid cubic Bézier controls in rig readback');
  }
  const sample = (a, b, t) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t ** 2 * b + t ** 3;
  let low = 0, high = 1;
  for (let iteration = 0; iteration < 24; iteration += 1) {
    const middle = (low + high) / 2;
    if (sample(x1, x2, middle) < value) low = middle;
    else high = middle;
  }
  return sample(y1, y2, (low + high) / 2);
}

function sampleTransform(keys, frame, fallback = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }) {
  const ordered = [...(keys ?? [])].sort((a, b) => a.frame - b.frame);
  if (!ordered.length) return { ...fallback };
  const fields = ['x', 'y', 'rotation', 'scaleX', 'scaleY'];
  const first = ordered[0], last = ordered.at(-1);
  if (frame <= first.frame) return Object.fromEntries(fields.map(key => [key, first[key] ?? (key.startsWith('scale') ? 1 : 0)]));
  if (frame >= last.frame) return Object.fromEntries(fields.map(key => [key, last[key] ?? (key.startsWith('scale') ? 1 : 0)]));
  const index = ordered.findIndex(key => key.frame >= frame);
  const left = ordered[index - 1], right = ordered[index];
  const raw = (frame - left.frame) / (right.frame - left.frame);
  const t = easeProgress(raw, left.easing);
  return Object.fromEntries(fields.map(key => {
    const a = left[key] ?? (key.startsWith('scale') ? 1 : 0);
    const b = right[key] ?? (key.startsWith('scale') ? 1 : 0);
    const delta = key === 'rotation' ? ((b - a + 540) % 360) - 180 : b - a;
    return [key, a + delta * t];
  }));
}

function transformPoint(point, transform) {
  const x = point.x * transform.scaleX;
  const y = point.y * transform.scaleY;
  const radians = transform.rotation * DEG;
  return {
    x: transform.x + x * Math.cos(radians) - y * Math.sin(radians),
    y: transform.y + x * Math.sin(radians) + y * Math.cos(radians),
  };
}

export function getProportionAdjustedRig(character) {
  const rig = character?.skeleton;
  if (!rig?.bones?.length) throw new Error('Character DNA has no skeleton rig');
  const scale = value => Number.isFinite(value) ? Math.max(0.25, Math.min(3, value)) : 1;
  const headScale = scale(character.proportions?.headScale);
  const torsoScale = scale(character.proportions?.torsoScale);
  const limbScale = scale(character.proportions?.limbScale);
  return {
    ...rig,
    bones: rig.bones.map(bone => ({
      ...bone,
      length: bone.length * (bone.id === 'head' ? headScale : bone.id === 'torso' ? torsoScale : limbScale),
    })),
  };
}

export function buildRigReadback(character, options = {}) {
  const sourceRig = character?.skeleton;
  if (!sourceRig?.bones?.length) throw new Error('Character DNA has no skeleton rig');
  const rig = getProportionAdjustedRig(character);
  const bones = rig.bones;
  const sourceById = new Map(sourceRig.bones.map(bone => [bone.id, bone]));
  const byId = new Map(bones.map(bone => [bone.id, bone]));
  if (byId.size !== bones.length) throw new Error('Rig contains duplicate bone IDs');
  const childrenById = new Map(bones.map(bone => [bone.id, []]));
  for (const bone of bones) {
    if (bone.parentId) {
      if (!byId.has(bone.parentId)) throw new Error('Rig hierarchy references a missing parent: ' + bone.parentId);
      childrenById.get(bone.parentId).push(bone.id);
    }
  }
  const evaluate = pose => {
    const cache = new Map(), visiting = new Set();
    const visit = id => {
      if (cache.has(id)) return cache.get(id);
      if (visiting.has(id)) throw new Error('Rig hierarchy contains a parent cycle at bone: ' + id);
      visiting.add(id);
      const bone = byId.get(id);
      if (!bone) throw new Error('Rig hierarchy references a missing bone: ' + id);
      const parent = bone.parentId ? visit(bone.parentId) : null;
      const localRotation = pose ? (pose[id] ?? bone.rotation) : 0;
      const worldAngle = (parent?.worldAngle ?? 0) + bone.restAngle + localRotation;
      const start = parent
        ? { x: parent.start.x + Math.cos(parent.worldAngle * DEG) * byId.get(bone.parentId).length * (bone.attachment ?? 1),
            y: parent.start.y + Math.sin(parent.worldAngle * DEG) * byId.get(bone.parentId).length * (bone.attachment ?? 1) }
        : { x: 0, y: 0 };
      const end = { x: start.x + Math.cos(worldAngle * DEG) * bone.length,
        y: start.y + Math.sin(worldAngle * DEG) * bone.length };
      const result = { start, end, worldAngle, localRotation };
      visiting.delete(id);
      cache.set(id, result);
      return result;
    };
    for (const bone of bones) visit(bone.id);
    return cache;
  };
  const restWorld = evaluate(null);
  const defaultPose = Object.fromEntries(bones.map(bone => [bone.id, bone.rotation]));
  const defaultWorld = evaluate(defaultPose);
  const currentPose = options.poseByBoneId ? evaluate(options.poseByBoneId) : null;
  const instanceTransform = options.instance
    ? (options.instanceTransform ?? sampleTransform(options.instance.keyframes, options.frame ?? 1, options.instanceFallback))
    : null;
  const toWorld = poseMap => poseMap && Object.fromEntries([...poseMap].map(([id, value]) => {
    const bone = byId.get(id), angle = value.worldAngle * DEG;
    const dx = Math.cos(angle) * bone.length * (instanceTransform?.scaleX ?? 1);
    const dy = Math.sin(angle) * bone.length * (instanceTransform?.scaleY ?? 1);
    const worldAngle = Math.atan2(dy, dx) / DEG + (instanceTransform?.rotation ?? 0);
    return [id, {
      ...value,
      start: instanceTransform ? transformPoint(value.start, instanceTransform) : value.start,
      end: instanceTransform ? transformPoint(value.end, instanceTransform) : value.end,
      worldAngle,
      boneLength: bone.length,
      scaledLength: Math.hypot(dx, dy),
    }];
  }));
  const currentWorld = currentPose ? toWorld(currentPose) : null;
  const restWorldSpace = instanceTransform ? toWorld(restWorld) : null;
  const defaultWorldSpace = instanceTransform ? toWorld(defaultWorld) : null;
  const depthOf = bone => {
    let depth = 0, current = bone;
    while (current.parentId) { depth++; current = byId.get(current.parentId); }
    return depth;
  };
  const describe = (bone, depth, ancestors) => {
    const childIds = childrenById.get(bone.id) ?? [];
    const path = [...ancestors, bone.name];
    return { ...sourceById.get(bone.id), effectiveLength: bone.length, parentName: bone.parentId ? byId.get(bone.parentId).name : null,
      children: childIds.map(id => byId.get(id).name), childIds, depth, chainPath: path,
      restWorld: restWorld.get(bone.id), defaultWorld: defaultWorld.get(bone.id),
      hierarchy: childIds.map(id => describe(byId.get(id), depth + 1, path)) };
  };
  const roots = bones.filter(bone => !bone.parentId);
  return {
    rootBoneId: rig.rootBoneId,
    proportions: {
      headScale: Number.isFinite(character.proportions?.headScale) ? Math.max(0.25, Math.min(3, character.proportions.headScale)) : 1,
      torsoScale: Number.isFinite(character.proportions?.torsoScale) ? Math.max(0.25, Math.min(3, character.proportions.torsoScale)) : 1,
      limbScale: Number.isFinite(character.proportions?.limbScale) ? Math.max(0.25, Math.min(3, character.proportions.limbScale)) : 1,
    },
    coordinateSystem: { xAxis: 'right', yAxis: 'down', positiveRotation: 'clockwise', angleUnit: 'degrees', worldOrigin: 'character-root' },
    restPose: Object.fromEntries(bones.map(bone => [bone.id, bone.restAngle])),
    defaultPose,
    bones: bones.map(bone => ({
      ...sourceById.get(bone.id), effectiveLength: bone.length, parentName: bone.parentId ? byId.get(bone.parentId).name : null,
      children: (childrenById.get(bone.id) ?? []).map(id => byId.get(id).name),
      childIds: childrenById.get(bone.id) ?? [], depth: depthOf(bone),
      chainPath: (() => { const path = []; let current = bone; while (current) { path.unshift(current.name); current = current.parentId ? byId.get(current.parentId) : null; } return path; })(),
      restWorld: restWorld.get(bone.id), defaultWorld: defaultWorld.get(bone.id),
      currentWorld: currentWorld?.[bone.id] ?? null,
    })),
    hierarchy: roots.map(root => describe(root, 0, [])),
    currentPose: options.poseByBoneId ?? null,
    instance: options.instance ? { id: options.instance.id, name: options.instance.name, frame: options.frame ?? 1, transform: instanceTransform } : null,
    worldSpace: instanceTransform ? { origin: { x: instanceTransform.x, y: instanceTransform.y }, rotation: instanceTransform.rotation, scaleX: instanceTransform.scaleX, scaleY: instanceTransform.scaleY, restBones: restWorldSpace, defaultBones: defaultWorldSpace, currentBones: currentWorld } : null,
  };
}

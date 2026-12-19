const EPSILON = 1e-6;
const MAX_REPORT_ITEMS = 200;

function finite(value, label) {
  if (!Number.isFinite(value)) throw new TypeError(label + ' must be finite');
  return value;
}

function ease(value, mode) {
  const match=typeof mode==='string'&&/^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);if(match){const [x1,y1,x2,y2]=match.slice(1).map(Number);if(x1<0||x1>1||x2<0||x2>1||Math.abs(y1)>10||Math.abs(y2)>10)throw new Error('Invalid cubic Bézier controls');const c=(t,a,b)=>3*(1-t)*(1-t)*t*a+3*(1-t)*t*t*b+t*t*t;let t=value,lo=0,hi=1;for(let i=0;i<24;i++){const x=c(t,x1,x2);if(Math.abs(x-value)<1e-7)break;if(x<value)lo=t;else hi=t;t=(lo+hi)/2;}return c(t,y1,y2);}
  if (mode === 'ease-in') return value * value;
  if (mode === 'ease-out') return 1 - (1 - value) ** 2;
  if (mode === 'ease-in-out') return value < 0.5 ? 2 * value * value : 1 - ((-2 * value + 2) ** 2) / 2;
  if (mode === undefined || mode === 'linear') return value;
  throw new Error('Unsupported keyframe easing: ' + mode);
}

function angleDelta(from, to) {
  const delta = ((to - from) % 360 + 360) % 360;
  return delta > 180 ? delta - 360 : delta;
}

function evaluateTrack(keysValue, frame, fallback, label) {
  const keys = keysValue ?? [];
  if (!Array.isArray(keys) || keys.length > 1000) throw new RangeError(label + ' must contain at most 1,000 keyframes');
  const seen = new Set();
  const ordered = [...keys].sort((a, b) => a.frame - b.frame);
  for (const key of ordered) {
    if (!key || !Number.isInteger(key.frame) || key.frame < 1 || seen.has(key.frame)) {
      throw new Error(label + ' must use unique positive integer frames');
    }
    seen.add(key.frame);
    for (const [field, value] of Object.entries(key)) {
      if (['id', 'frame', 'easing'].includes(field)) continue;
      finite(value, label + ' ' + field);
    }
    ease(0.5, key.easing);
  }
  if (!ordered.length) return { ...fallback };
  const read = key => Object.fromEntries(Object.keys(fallback).map(field => [field, key[field] ?? fallback[field]]));
  if (frame <= ordered[0].frame) return { ...fallback, ...read(ordered[0]) };
  if (frame >= ordered.at(-1).frame) return { ...fallback, ...read(ordered.at(-1)) };
  const index = ordered.findIndex(key => key.frame >= frame);
  const left = ordered[index - 1], right = ordered[index];
  const raw = (frame - left.frame) / (right.frame - left.frame);
  const t = ease(raw, left.easing);
  const a = read(left), b = read(right), result = {};
  for (const field of Object.keys(fallback)) {
    if (field === 'rotation') result[field] = a[field] + angleDelta(a[field], b[field]) * t;
    else result[field] = a[field] + (b[field] - a[field]) * t;
  }
  return result;
}

function evaluatePoseTrack(rig, keysValue, frame) {
  const base=Object.fromEntries(rig.bones.map(bone=>[bone.id,bone.rotation])),keys=keysValue??[];
  if(!Array.isArray(keys)||keys.length>1000)throw new RangeError('Character pose track must contain at most 1,000 keyframes');
  const byId=new Map(rig.bones.map(bone=>[bone.id,bone])),ordered=[...keys].sort((a,b)=>a.frame-b.frame),seen=new Set();
  for(const key of ordered){if(!key||!Number.isInteger(key.frame)||key.frame<1||seen.has(key.frame)||!key.pose||typeof key.pose!=='object'||Array.isArray(key.pose))throw new Error('Character pose keyframes must have unique positive integer frames and pose objects');seen.add(key.frame);ease(.5,key.easing);for(const [id,angle] of Object.entries(key.pose)){const bone=byId.get(id);if(!bone)throw new Error('Pose keyframe references unknown skeleton bone: '+id);finite(angle,'Pose rotation for '+id);if(angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Pose keyframe rotation violates joint limits for bone: '+id);}}
  if(!ordered.length)return base;if(frame<=ordered[0].frame)return{...base,...ordered[0].pose};if(frame>=ordered.at(-1).frame)return{...base,...ordered.at(-1).pose};
  const i=ordered.findIndex(key=>key.frame>=frame),a=ordered[i-1],b=ordered[i],t=ease((frame-a.frame)/(b.frame-a.frame),a.easing),out={};
  for(const bone of rig.bones){const x=a.pose[bone.id]??bone.rotation,y=b.pose[bone.id]??bone.rotation;out[bone.id]=x+angleDelta(x,y)*t;}return out;
}
function evaluatePose(character,instance,frame,fps) {
 const rig=character?.skeleton;if(!rig?.bones?.length)return{};const byId=new Map(rig.bones.map(bone=>[bone.id,bone]));let pose=evaluatePoseTrack(rig,instance.poseKeyframes,frame);
 for(const layer of instance.animationLayers??[]){if(!layer.enabled||layer.weight===0||!layer.poseKeyframes?.length)continue;const sampled=evaluatePoseTrack(rig,layer.poseKeyframes,frame),w=layer.weight;for(const id of new Set(layer.poseKeyframes.flatMap(key=>Object.keys(key.pose??{})))){const bone=byId.get(id);if(!bone)continue;const value=sampled[id]??bone.rotation;const current=pose[id]??bone.rotation;pose[id]=layer.mode==='additive'?current+value*w:current+angleDelta(current,value)*w;}}
 for(const setting of instance.secondaryMotion??[]){if(!['breathing','idle','overlap'].includes(setting.type)||!Number.isFinite(setting.amplitude)||setting.amplitude<0||setting.amplitude>20||!Number.isFinite(setting.frequency)||setting.frequency<=0||setting.frequency>8)throw new Error('Invalid secondary motion setting');for(const id of setting.boneIds?.length?setting.boneIds:rig.bones.map(b=>b.id)){const bone=rig.bones.find(item=>item.id===id);if(!bone)throw new Error('Secondary motion references unknown bone: '+id);let depth=0,parent=bone;while(parent.parentId){parent=rig.bones.find(item=>item.id===parent.parentId);if(!parent)break;depth++;}const gain=setting.type==='breathing'?(id.includes('torso')||id.includes('chest')?1:id.includes('head')?.25:.12):setting.type==='idle'?.45:1/(1+depth*.35),lag=setting.type==='overlap'?depth*.22:0;pose[id]=(pose[id]??bone.rotation)+Math.sin(((frame-1)/fps)*Math.PI*2*setting.frequency+(setting.phase??0)-lag)*setting.amplitude*gain;}}
 for(const bone of rig.bones)pose[bone.id]=Math.max(bone.minRotation,Math.min(bone.maxRotation,pose[bone.id]??bone.rotation));return pose;
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function numericChanges(before, after, angular = false) {
  const changes = {};
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const a = before?.[key], b = after?.[key];
    if (typeof a === 'number' && typeof b === 'number') {
      const rawDelta = angular || key === 'rotation' ? angleDelta(a, b) : b - a;
      // Stable report values avoid exposing binary floating-point noise (for example 1.2 - 1).
      const delta = Number(rawDelta.toFixed(12));
      if (Math.abs(delta) > EPSILON) changes[key] = { before: a, after: b, delta };
    } else if (!same(a, b)) changes[key] = { before: a ?? null, after: b ?? null };
  }
  return changes;
}

function summarizeMap(before, after, compare) {
  const added = [], removed = [], modified = [];
  for (const [id, value] of after) if (!before.has(id)) added.push({ id, status: 'added', after: value });
  for (const [id, value] of before) if (!after.has(id)) removed.push({ id, status: 'removed', before: value });
  for (const [id, a] of before) {
    if (!after.has(id)) continue;
    const changes = compare(a, after.get(id));
    if (Object.keys(changes).length) modified.push({ id, status: 'modified', changes });
  }
  const all = [...added, ...removed, ...modified];
  return { added: added.length, removed: removed.length, modified: modified.length, items: all.slice(0, MAX_REPORT_ITEMS), truncated: all.length > MAX_REPORT_ITEMS };
}

function frameState(project, scene, frame) {
  const layers = new Map(), objects = new Map(), rasterCels = new Map(), characters = new Map();
  scene.layers.forEach((layer, index) => {
    layers.set(layer.id, { name: layer.name, visible: layer.visible, locked: layer.locked, opacity: layer.opacity, zIndex: layer.zIndex ?? index });
    for (const object of layer.objects) {
      const transform = evaluateTrack(object.keyframes, frame, {
        x: object.x, y: object.y, rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity,
      }, 'Object transform track');
      objects.set(object.id, {
        layerId: layer.id, kind: object.kind,
        geometry: { x: object.x, y: object.y, width: object.width, height: object.height, points: object.points ?? null, assetId: object.assetId ?? null },
        style: { stroke: object.stroke, fill: object.fill, strokeWidth: object.strokeWidth },
        visibleAtFrame: frame >= (object.frameStart ?? 1) && frame <= (object.frameEnd ?? Number.POSITIVE_INFINITY),
        transform,
      });
    }
    // Keep stored cels in the semantic state and compare their per-frame exposure flag.
    for (const cel of layer.rasterCels ?? []) {
      rasterCels.set(cel.id, { layerId: layer.id, frame: cel.frame, visibleAtFrame: cel.frame === frame, width: cel.width, height: cel.height, format: cel.format });
    }
  });
  const characterById = new Map((project.characters ?? []).map(character => [character.id, character]));
  scene.characters.forEach((instance, index) => {
    const character = characterById.get(instance.characterId);
    if (!character) throw new Error('Scene character references missing Character DNA: ' + instance.characterId);
    const transform = evaluateTrack(instance.keyframes, frame, {
      x: project.settings.width * (0.32 + index * 0.24), y: project.settings.height * 0.72,
      rotation: 0, scaleX: 1, scaleY: 1,
    }, 'Character transform track');
    let layeredTransform={...transform};
    for(const animationLayer of instance.animationLayers??[]){if(!animationLayer.enabled||animationLayer.weight===0||!animationLayer.transformKeyframes?.length)continue;const sampled=evaluateTrack(animationLayer.transformKeyframes,frame,{x:0,y:0,rotation:0,scaleX:1,scaleY:1},'Animation layer transform track'),w=animationLayer.weight;if(animationLayer.mode==='additive')layeredTransform={x:layeredTransform.x+sampled.x*w,y:layeredTransform.y+sampled.y*w,rotation:layeredTransform.rotation+sampled.rotation*w,scaleX:layeredTransform.scaleX*Math.pow(Math.max(.01,Math.abs(sampled.scaleX)),w),scaleY:layeredTransform.scaleY*Math.pow(Math.max(.01,Math.abs(sampled.scaleY)),w)};else{const mix=(a,b)=>a+(b-a)*w;layeredTransform={x:mix(layeredTransform.x,sampled.x),y:mix(layeredTransform.y,sampled.y),rotation:mix(layeredTransform.rotation,sampled.rotation),scaleX:mix(layeredTransform.scaleX,sampled.scaleX),scaleY:mix(layeredTransform.scaleY,sampled.scaleY)};}}
    const poseByBoneId=evaluatePose(character,instance,frame,project.settings.fps??24);
    const pose=Object.fromEntries((character.skeleton?.bones??[]).map(bone=>[bone.name,poseByBoneId[bone.id]??bone.rotation]));
    characters.set(instance.id,{characterId:character.id,name:instance.name,zIndex:instance.zIndex??scene.layers.length+index,transform:layeredTransform,pose});
  });
  const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
  const cameraTransform = evaluateTrack(camera.keyframes, frame, { x: camera.x, y: camera.y, zoom: camera.zoom, rotation: camera.rotation }, 'Camera track');
  return { layers, objects, rasterCels, characters, camera: cameraTransform };
}

/**
 * Compare two evaluated frames without mutating the project. The report is semantic:
 * it identifies layer, drawing, raster-cel, character, pose and camera changes.
 */
export function diffSceneFrames(project, scene, fromFrame, toFrame) {
  if (!project || !scene) throw new TypeError('A project and scene are required');
  if (!Number.isInteger(fromFrame) || fromFrame < 1 || fromFrame > scene.durationFrames) throw new RangeError('fromFrame must be inside the scene duration');
  if (!Number.isInteger(toFrame) || toFrame < 1 || toFrame > scene.durationFrames) throw new RangeError('toFrame must be inside the scene duration');
  const before = frameState(project, scene, fromFrame), after = frameState(project, scene, toFrame);
  const layerDiff = summarizeMap(before.layers, after.layers, (a, b) => numericChanges(a, b));
  const objectDiff = summarizeMap(before.objects, after.objects, (a, b) => {
    const changes = {};
    if (a.layerId !== b.layerId) changes.layerId = { before: a.layerId, after: b.layerId };
    if (a.kind !== b.kind) changes.kind = { before: a.kind, after: b.kind };
    if (!same(a.geometry, b.geometry)) changes.geometryChanged = true;
    if (!same(a.style, b.style)) changes.styleChanged = true;
    if (a.visibleAtFrame !== b.visibleAtFrame) changes.visibleAtFrame = { before: a.visibleAtFrame, after: b.visibleAtFrame };
    const transform = numericChanges(a.transform, b.transform);
    if (Object.keys(transform).length) changes.transform = transform;
    return changes;
  });
  const rasterDiff = summarizeMap(before.rasterCels, after.rasterCels, (a, b) => numericChanges(a, b));
  const characterDiff = summarizeMap(before.characters, after.characters, (a, b) => {
    const changes = {};
    if (a.characterId !== b.characterId) changes.characterId = { before: a.characterId, after: b.characterId };
    if (a.name !== b.name) changes.name = { before: a.name, after: b.name };
    if (a.zIndex !== b.zIndex) changes.zIndex = { before: a.zIndex, after: b.zIndex };
    const transform = numericChanges(a.transform, b.transform);
    if (Object.keys(transform).length) changes.transform = transform;
    const pose = numericChanges(a.pose, b.pose, true);
    if (Object.keys(pose).length) changes.pose = pose;
    return changes;
  });
  const camera = numericChanges(before.camera, after.camera);
  return {
    sceneId: scene.id, fromFrame, toFrame,
    summary: {
      layers: layerDiff.added + layerDiff.removed + layerDiff.modified,
      objects: objectDiff.added + objectDiff.removed + objectDiff.modified,
      rasterCelsAdded: rasterDiff.added, rasterCelsRemoved: rasterDiff.removed, rasterCelsModified: rasterDiff.modified,
      characters: characterDiff.added + characterDiff.removed + characterDiff.modified,
      cameraProperties: Object.keys(camera).length,
    },
    changedLayers: layerDiff.items, changedObjects: objectDiff.items,
    changedRasterCels: rasterDiff.items, changedCharacters: characterDiff.items,
    cameraChanges: camera,
    truncated: {
      layers: layerDiff.truncated, objects: objectDiff.truncated,
      rasterCels: rasterDiff.truncated, characters: characterDiff.truncated,
    },
  };
}

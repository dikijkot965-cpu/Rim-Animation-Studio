import { getProportionAdjustedRig } from '../../src/animation/rigReadback.mjs';
import { rasterLine, rasterPolygon } from './headlessRenderer.mjs';

function cubicBezier(value,mode){const m=typeof mode==='string'&&/^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);if(!m)return null;const [x1,y1,x2,y2]=m.slice(1).map(Number);if(![x1,y1,x2,y2].every(Number.isFinite)||x1<0||x1>1||x2<0||x2>1||Math.abs(y1)>10||Math.abs(y2)>10)throw new Error('Invalid cubic Bézier controls');const c=(t,a,b)=>3*(1-t)*(1-t)*t*a+3*(1-t)*t*t*b+t*t*t,s=(t,a,b)=>3*(1-t)*(1-t)*a+6*(1-t)*t*(b-a)+3*t*t*(1-b);let t=Math.max(0,Math.min(1,value));for(let i=0;i<8;i++){const e=c(t,x1,x2)-value,d=s(t,x1,x2);if(Math.abs(e)<1e-7||Math.abs(d)<1e-7)break;const n=t-e/d;if(n<0||n>1)break;t=n;}let lo=0,hi=1;for(let i=0;i<18;i++){const x=c(t,x1,x2);if(Math.abs(x-value)<1e-7)break;if(x<value)lo=t;else hi=t;t=(lo+hi)/2;}return c(t,y1,y2);}
const RAD = Math.PI / 180;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const normalizeDegrees = value => {
  let result = value % 360;
  if (result > 180) result -= 360;
  if (result < -180) result += 360;
  return result;
};
const safeScale = value => Math.max(0.25, Math.min(3, Number.isFinite(value) ? value : 1));
function vector(angleDegrees, length) {
  const angle = angleDegrees * RAD;
  return { x: Math.cos(angle) * length, y: Math.sin(angle) * length };
}
function orderedBones(rig) {
  const byId = new Map(rig.bones.map(bone => [bone.id, bone]));
  const state = new Map();
  const ordered = [];
  const visit = bone => {
    const mark = state.get(bone.id) ?? 0;
    if (mark === 1) throw new Error('Character skeleton contains a parent cycle');
    if (mark === 2) return;
    state.set(bone.id, 1);
    if (bone.parentId !== null) {
      const parent = byId.get(bone.parentId);
      if (!parent) throw new Error('Character bone references missing parent: ' + bone.parentId);
      visit(parent);
    }
    state.set(bone.id, 2);
    ordered.push(bone);
  };
  for (const bone of rig.bones) visit(bone);
  const roots = rig.bones.filter(bone => bone.parentId === null);
  if (roots.length !== 1 || roots[0].id !== rig.rootBoneId) throw new Error('Character skeleton must have exactly one declared root');
  return ordered;
}
function validateRig(rig) {
  if (!rig || !Array.isArray(rig.bones) || rig.bones.length < 1 || rig.bones.length > 256) throw new Error('Character skeleton must contain 1 to 256 bones');
  const ids = new Set();
  for (const bone of rig.bones) {
    if (typeof bone.id !== 'string' || !bone.id || ids.has(bone.id)) throw new Error('Character skeleton bone IDs must be unique and non-empty');
    ids.add(bone.id);
    if (!Number.isFinite(bone.length) || bone.length <= 0 || !Number.isFinite(bone.restAngle) || !Number.isFinite(bone.rotation)) throw new Error('Character skeleton contains invalid bone geometry');
    if (!Number.isFinite(bone.minRotation) || !Number.isFinite(bone.maxRotation) || bone.minRotation < -180 || bone.maxRotation > 180 || bone.minRotation > bone.maxRotation) throw new Error('Character skeleton contains invalid joint limits');
    if (bone.attachment !== undefined && (!Number.isFinite(bone.attachment) || bone.attachment < 0 || bone.attachment > 1)) throw new Error('Character bone attachment must be between zero and one');
  }
  return orderedBones(rig);
}
function evaluateSkeleton(rig, rootPosition, pose = {}) {
  if (!Number.isFinite(rootPosition.x) || !Number.isFinite(rootPosition.y)) throw new Error('Character root position must be finite');
  const ordered = validateRig(rig);
  const byId = new Map(rig.bones.map(bone => [bone.id, bone]));
  for (const [boneId, rotation] of Object.entries(pose)) {
    if (!byId.has(boneId) || !Number.isFinite(rotation)) throw new Error('Character pose contains an unknown bone or non-finite rotation');
  }
  const transforms = new Map();
  for (const bone of ordered) {
    const requested = pose[bone.id] ?? bone.rotation;
    const localRotation = clamp(normalizeDegrees(requested), bone.minRotation, bone.maxRotation);
    const parent = bone.parentId ? transforms.get(bone.parentId) : null;
    let start = parent ? { ...parent.end } : { ...rootPosition };
    if (parent) {
      const parentBone = byId.get(bone.parentId);
      const offset = vector(parent.worldAngle, parentBone.length * (bone.attachment ?? 1));
      start = { x: parent.start.x + offset.x, y: parent.start.y + offset.y };
    }
    const worldAngle = (parent?.worldAngle ?? 0) + bone.restAngle + localRotation;
    const offset = vector(worldAngle, bone.length);
    transforms.set(bone.id, {
      boneId: bone.id, start,
      end: { x: start.x + offset.x, y: start.y + offset.y },
      worldAngle, localRotation,
    });
  }
  return rig.bones.map(bone => transforms.get(bone.id));
}
export function evaluateSecondaryMotion(rig,basePose,frame,fps,settings=[]){if(!Number.isFinite(frame)||frame<1||!Number.isFinite(fps)||fps<=0||fps>120)throw new RangeError('Invalid secondary motion frame/FPS');if(!Array.isArray(settings)||settings.length>16)throw new RangeError('At most 16 secondary motion layers are supported');const result={...basePose},byId=new Map(rig.bones.map(b=>[b.id,b]));for(const s of settings){if(!['breathing','idle','overlap'].includes(s.type)||!Number.isFinite(s.amplitude)||s.amplitude<0||s.amplitude>20||!Number.isFinite(s.frequency)||s.frequency<=0||s.frequency>8||(s.phase!==undefined&&!Number.isFinite(s.phase)))throw new RangeError('Invalid secondary motion settings');for(const id of s.boneIds?.length?s.boneIds:rig.bones.map(b=>b.id)){const bone=byId.get(id);if(!bone)throw new RangeError('Unknown secondary motion bone: '+id);let depth=0,parent=bone;while(parent.parentId){const next=byId.get(parent.parentId);if(!next)break;depth++;parent=next;}const gain=s.type==='breathing'?(id.includes('torso')||id.includes('chest')?1:id.includes('head')?.25:.12):s.type==='idle'?.45:1/(1+depth*.35),lag=s.type==='overlap'?depth*.22:0;result[id]=(result[id]??0)+Math.sin(((frame-1)/fps)*Math.PI*2*s.frequency+(s.phase??0)-lag)*s.amplitude*gain;}}for(const bone of rig.bones)result[bone.id]=Math.max(bone.minRotation,Math.min(bone.maxRotation,result[bone.id]??bone.rotation));return result;}
export function evaluateCharacterPose(keyframes, frame) {
  if (!Number.isFinite(frame)) throw new TypeError('Character pose frame must be finite');
  if (keyframes === undefined || (Array.isArray(keyframes) && keyframes.length === 0)) return {};
  if (!Array.isArray(keyframes) || keyframes.length > 1000) throw new Error('Character pose keyframes must be an array of at most 1,000 entries');
  const seenFrames = new Set();
  for (const key of keyframes) {
    if (!key || !Number.isInteger(key.frame) || key.frame < 1 || seenFrames.has(key.frame)) {
      throw new Error('Character pose keyframes must use unique positive integer frames');
    }
    seenFrames.add(key.frame);
    if (!key.pose || typeof key.pose !== 'object' || Array.isArray(key.pose)) throw new Error('Character pose keyframe pose must be an object');
    const entries = Object.entries(key.pose);
    if (entries.length > 256) throw new Error('Character pose keyframe exceeds the 256 bone rotation limit');
    for (const [boneId, rotation] of entries) {
      if (!boneId || boneId.length > 128 || !Number.isFinite(rotation) || Math.abs(rotation) > 360000) {
        throw new Error('Character pose keyframe contains an invalid bone identifier or rotation');
      }
    }
    if (key.easing !== undefined && !['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing) && cubicBezier(.5,key.easing)===null) {
      throw new Error('Unsupported character pose keyframe easing');
    }
  }
  const ordered = [...keyframes].sort((a, b) => a.frame - b.frame);
  if (frame <= ordered[0].frame) return { ...ordered[0].pose };
  const last = ordered[ordered.length - 1];
  if (frame >= last.frame) return { ...last.pose };
  const rightIndex = ordered.findIndex(key => key.frame >= frame);
  const left = ordered[rightIndex - 1];
  const right = ordered[rightIndex];
  const progress = (frame - left.frame) / (right.frame - left.frame);
  const easing = left.easing ?? 'linear';
  const t = cubicBezier(progress,easing) ?? (easing === 'ease-in' ? progress * progress
    : easing === 'ease-out' ? 1 - (1 - progress) ** 2
      : easing === 'ease-in-out' ? progress < 0.5 ? 2 * progress * progress : 1 - ((-2 * progress + 2) ** 2) / 2
        : progress);
  const ids = new Set([...Object.keys(left.pose ?? {}), ...Object.keys(right.pose ?? {})]);
  const result = {};
  for (const id of ids) result[id] = (left.pose?.[id] ?? 0) + normalizeDegrees((right.pose?.[id] ?? 0) - (left.pose?.[id] ?? 0)) * t;
  return result;
}
function deformMesh(character, rootPosition, pose) {
  const mesh = character.mesh;
  if (!mesh) return null;
  if (!character.skeleton) throw new Error('Weighted character mesh requires a skeleton');
  if (!Array.isArray(mesh.vertices) || mesh.vertices.length > 50000 || !Array.isArray(mesh.polygons) || mesh.polygons.length > 5000) throw new Error('Character mesh exceeds the headless geometry limits');
  const bind = evaluateSkeleton(character.skeleton, { x: 0, y: 0 }, {});
  const currentRig = getProportionAdjustedRig(character);
  const current = evaluateSkeleton(currentRig, rootPosition, pose);
  const bindById = new Map(bind.map(bone => [bone.boneId, bone]));
  const currentById = new Map(current.map(bone => [bone.boneId, bone]));
  const originalLengths = new Map(character.skeleton.bones.map(bone => [bone.id, bone.length]));
  const adjustedLengths = new Map(currentRig.bones.map(bone => [bone.id, bone.length]));
  const vertexIds = new Set();
  const vertices = mesh.vertices.map(vertex => {
    if (typeof vertex.id !== 'string' || !vertex.id || vertexIds.has(vertex.id)) throw new Error('Character mesh vertex IDs must be unique and non-empty');
    vertexIds.add(vertex.id);
    if (!Number.isFinite(vertex.x) || !Number.isFinite(vertex.y)) throw new Error('Character mesh vertex has non-finite coordinates');
    if (!vertex.weights || typeof vertex.weights !== 'object' || Array.isArray(vertex.weights)) throw new Error('Character mesh vertex weights must be an object');
    const influences = Object.entries(vertex.weights);
    if (influences.length > 256) throw new Error('Character mesh vertex exceeds the 256 bone influence limit');
    const total = influences.reduce((sum, [, weight]) => sum + weight, 0);
    if (!influences.length || !Number.isFinite(total) || total <= 0) throw new Error('Character mesh vertex has no positive bone weights');
    let x = 0;
    let y = 0;
    for (const [boneId, weight] of influences) {
      if (!Number.isFinite(weight) || weight < 0) throw new Error('Character mesh vertex has invalid bone weights');
      if (weight === 0) continue;
      const bindBone = bindById.get(boneId);
      const currentBone = currentById.get(boneId);
      if (!bindBone || !currentBone) throw new Error('Character mesh vertex references an unknown bone: ' + boneId);
      const radians = -bindBone.worldAngle * RAD;
      const dx = vertex.x - bindBone.start.x;
      const dy = vertex.y - bindBone.start.y;
      const localX = dx * Math.cos(radians) - dy * Math.sin(radians);
      const localY = dx * Math.sin(radians) + dy * Math.cos(radians);
      const longitudinal = localX * (adjustedLengths.get(boneId) / originalLengths.get(boneId));
      const angle = currentBone.worldAngle * RAD;
      const worldX = currentBone.start.x + longitudinal * Math.cos(angle) - localY * Math.sin(angle);
      const worldY = currentBone.start.y + longitudinal * Math.sin(angle) + localY * Math.cos(angle);
      const normalizedWeight = weight / total;
      x += worldX * normalizedWeight;
      y += worldY * normalizedWeight;
    }
    return { id: vertex.id, x, y };
  });
  const polygonIds = new Set();
  for (const polygon of mesh.polygons) {
    if (typeof polygon.id !== 'string' || !polygon.id || polygonIds.has(polygon.id)) throw new Error('Character mesh polygon IDs must be unique and non-empty');
    polygonIds.add(polygon.id);
    if (!Array.isArray(polygon.vertexIds) || polygon.vertexIds.length < 3 || polygon.vertexIds.length > 512) {
      throw new Error('Character mesh polygon must contain 3 to 512 vertices');
    }
    if (new Set(polygon.vertexIds).size !== polygon.vertexIds.length) throw new Error('Character mesh polygon contains duplicate vertex references');
    for (const vertexId of polygon.vertexIds) {
      if (!vertexIds.has(vertexId)) throw new Error('Character mesh polygon references an unknown vertex: ' + vertexId);
    }
    if (!Number.isFinite(polygon.layer) || !Number.isFinite(polygon.strokeWidth) || polygon.strokeWidth < 0 || polygon.strokeWidth > 1000) {
      throw new Error('Character mesh polygon contains invalid layer or stroke geometry');
    }
    if (typeof polygon.fill !== 'string' || typeof polygon.stroke !== 'string') throw new Error('Character mesh polygon styles must be strings');
  }
  const polygons = [...mesh.polygons].sort((a, b) => a.layer - b.layer || String(a.id).localeCompare(String(b.id)));
  return { vertices, polygons };
}
function transformPoint(point, root, transform) {
  const dx = (point.x - root.x) * transform.scaleX;
  const dy = (point.y - root.y) * transform.scaleY;
  const angle = transform.rotation * RAD;
  return {
    x: root.x + dx * Math.cos(angle) - dy * Math.sin(angle),
    y: root.y + dx * Math.sin(angle) + dy * Math.cos(angle),
  };
}
function ellipsePoints(center, rx, ry, rotation = 0, count = 48) {
  const angle = rotation * RAD;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const t = (i / count) * Math.PI * 2;
    const x = Math.cos(t) * rx;
    const y = Math.sin(t) * ry;
    points.push({
      x: center.x + x * Math.cos(angle) - y * Math.sin(angle),
      y: center.y + x * Math.sin(angle) + y * Math.cos(angle),
    });
  }
  return points;
}
function quadraticPoints(start, control, end, steps = 16) {
  const points = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const u = 1 - t;
    points.push({
      x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
      y: u * u * start.y + 2 * u * t * control.y + t * t * end.y,
    });
  }
  return points;
}
function rotateLocal(center, point, angleDegrees) {
  const angle = angleDegrees * RAD;
  return {
    x: center.x + point.x * Math.cos(angle) - point.y * Math.sin(angle),
    y: center.y + point.x * Math.sin(angle) + point.y * Math.cos(angle),
  };
}
function drawCharacterMesh(data, width, height, character, root, pose, outer, opacity, budget) {
  const mesh = deformMesh(character, root, pose);
  const vertices = new Map(mesh.vertices.map(vertex => [vertex.id, transformPoint(vertex, root, outer)]));
  let operations = 0;
  let primitives = 0;
  for (const polygon of mesh.polygons) {
    const points = polygon.vertexIds.map(id => vertices.get(id));
    if (points.some(point => !point)) continue;
    const strokeWidth = Math.max(0, Number(polygon.strokeWidth) || 0) * (Math.abs(outer.scaleX) + Math.abs(outer.scaleY)) / 2;
    operations += rasterPolygon(data, width, height, points, polygon.fill, polygon.stroke, strokeWidth, opacity, budget - operations);
    primitives += 1;
  }
  return { operations, primitives };
}

function drawMouthViseme(data, width, height, center, headAngle, radius, root, outer, opacity, budget, viseme = 'rest', mouthY = radius * 0.4) {
  if (budget <= 0) return { operations: 0, primitives: 0 };
  const mouthOffset = mouthY - radius * 0.4;
  const localY = value => value + mouthOffset;
  const scale = (Math.abs(outer.scaleX) + Math.abs(outer.scaleY)) / 2;
  const mouthCenter = rotateLocal(center, { x: 0, y: localY(radius * 0.40) }, headAngle);
  const map = point => transformPoint(point, root, outer);
  if (viseme === 'rest' || viseme === 'closed' || viseme === 'fv') {
    const y = viseme === 'rest' ? 0.46 : 0.40;
    const points = viseme === 'rest'
      ? quadraticPoints(
        rotateLocal(center, { x: -radius * 0.16, y: localY(radius * 0.38) }, headAngle),
        rotateLocal(center, { x: 0, y: localY(radius * y) }, headAngle),
        rotateLocal(center, { x: radius * 0.16, y: localY(radius * 0.38) }, headAngle),
        16,
      )
      : [
        rotateLocal(center, { x: -radius * 0.16, y: localY(radius * y) }, headAngle),
        rotateLocal(center, { x: radius * 0.16, y: localY(radius * y) }, headAngle),
      ];
    return { operations: rasterLine(data, width, height, points.map(map), '#704b40', Math.max(1, 1.6 * scale), opacity, budget), primitives: 1 };
  }
  const sizes = {
    open: [radius * 0.19, radius * 0.25],
    wide: [radius * 0.26, radius * 0.12],
    round: [radius * 0.13, radius * 0.20],
    teeth: [radius * 0.22, radius * 0.18],
    tongue: [radius * 0.20, radius * 0.22],
  };
  const [rx, ry] = sizes[viseme] ?? sizes.open;
  const points = ellipsePoints(mouthCenter, rx, ry, headAngle).map(map);
  let operations = rasterPolygon(data, width, height, points, '#442323', null, 0, opacity, budget);
  let primitives = 1;
  if (viseme === 'teeth') {
    const teeth = [
      rotateLocal(center, { x: -rx * 0.72, y: localY(radius * 0.39) }, headAngle),
      rotateLocal(center, { x: rx * 0.72, y: localY(radius * 0.39) }, headAngle),
    ].map(map);
    operations += rasterLine(data, width, height, teeth, '#f4e7d8', Math.max(1, ry * 0.28 * scale), opacity, Math.max(0, budget - operations));
    primitives += 1;
  } else if (viseme === 'tongue') {
    const tongue = ellipsePoints(rotateLocal(center, { x: 0, y: localY(radius * 0.49) }, headAngle), rx * 0.55, ry * 0.30, headAngle).map(map);
    operations += rasterPolygon(data, width, height, tongue, '#c96d78', null, 0, opacity, Math.max(0, budget - operations));
    primitives += 1;
  }
  return { operations, primitives };
}

function drawFaceControls(data,width,height,center,headAngle,radius,root,outer,opacity,budget,face,skin){
 if(!face||budget<=0)return{operations:0,primitives:0};let operations=0,primitives=0;
 const map=p=>transformPoint(p,root,outer);
 const addEllipse=(point,rx,ry,fill)=>{operations+=rasterPolygon(data,width,height,ellipsePoints(point,Math.max(.1,rx),Math.max(.1,ry),headAngle).map(map),fill,null,0,opacity,Math.max(0,budget-operations));primitives++;};
 const addLine=(points,stroke,w)=>{operations+=rasterLine(data,width,height,points.map(map),stroke,w*(Math.abs(outer.scaleX)+Math.abs(outer.scaleY))/2,opacity,Math.max(0,budget-operations));primitives++;};
 for(const eye of [{x:-radius*.28,open:face.eyeOpenLeft},{x:radius*.28,open:face.eyeOpenRight}]){
  const open=clamp(Number(eye.open)||0,0,1),point=rotateLocal(center,{x:eye.x,y:-radius*.02},headAngle);addEllipse(point,radius*.105,radius*.105*open,'#fffaf2');
  const pupil=rotateLocal(center,{x:eye.x+clamp(face.gazeX,-1,1)*radius*.045,y:-radius*.02+clamp(face.gazeY,-1,1)*radius*.035},headAngle);addEllipse(pupil,radius*.047,radius*.065*open,'#252525');
  if(open<.98)addLine([rotateLocal(center,{x:eye.x-radius*.11,y:-radius*.02},headAngle),rotateLocal(center,{x:eye.x,y:-radius*.02+radius*.12*(1-open)},headAngle),rotateLocal(center,{x:eye.x+radius*.11,y:-radius*.02},headAngle)],skin,Math.max(1,radius*.07));
 }
 for(const [x,value] of [[-radius*.28,face.browLeft],[radius*.28,face.browRight]]){const lift=clamp(value,-1,1)*radius*.10;addLine([rotateLocal(center,{x:x-radius*.13,y:-radius*.20-lift},headAngle),rotateLocal(center,{x,y:-radius*.25-lift},headAngle),rotateLocal(center,{x:x+radius*.13,y:-radius*.20-lift},headAngle)],'#352a25',Math.max(1.2,radius*.075));}
 if(Math.abs(face.smile)>.02){const curve=clamp(face.smile,-1,1)*radius*.10;addLine([rotateLocal(center,{x:-radius*.17,y:radius*.52},headAngle),rotateLocal(center,{x:0,y:radius*.52+curve},headAngle),rotateLocal(center,{x:radius*.17,y:radius*.52},headAngle)],'#704b40',Math.max(1,radius*.07));}
 return{operations,primitives};
}
export function renderCharacterRaster(data,width,height,character,rootPosition,pose,transform,opacity=1,operationBudget=50_000_000,mouthViseme='rest',faceState=null){
  if (!character?.skeleton) return { operations: 0, primitives: 0 };
  const root = { x: rootPosition.x, y: rootPosition.y };
  const outer = {
    rotation: Number.isFinite(transform.rotation) ? clamp(transform.rotation, -360000, 360000) : 0,
    scaleX: Number.isFinite(transform.scaleX) ? transform.scaleX : 1,
    scaleY: Number.isFinite(transform.scaleY) ? transform.scaleY : 1,
  };
  if (Math.abs(outer.scaleX) > 100 || Math.abs(outer.scaleY) > 100) throw new Error('Character instance scale exceeds the headless renderer limit');
  if (character.mesh) {
    const rendered=drawCharacterMesh(data,width,height,character,root,pose,outer,opacity,operationBudget);
    const headBone=evaluateSkeleton(getProportionAdjustedRig(character),root,pose).find(item=>item.boneId==='head');
    if(headBone) {
      const mouthRadius=22*safeScale(character.proportions?.headScale);
      // Mesh rigs anchor the head bone above the mouth; offset the mouth slightly below the face centre.
      const mouth=drawMouthViseme(data,width,height,headBone.end,headBone.worldAngle+90,mouthRadius,root,outer,opacity,Math.max(0,operationBudget-rendered.operations),faceState?.jawOpen>.15&&mouthViseme==='rest'?'open':mouthViseme,mouthRadius*-0.1);
      const face=drawFaceControls(data,width,height,headBone.end,headBone.worldAngle+90,mouthRadius,root,outer,opacity,Math.max(0,operationBudget-rendered.operations-mouth.operations),faceState,character.palette?.[1]??'#d9b99a');
      return {operations:rendered.operations+mouth.operations+face.operations,primitives:rendered.primitives+mouth.primitives+face.primitives};
    }
    return rendered;
  }

  const transforms = evaluateSkeleton(getProportionAdjustedRig(character), root, pose);
  const byId = new Map(transforms.map(bone => [bone.boneId, bone]));
  const bone = id => byId.get(id);
  const palette = character.palette ?? [];
  const clothing = palette[0] || '#35594e';
  const skin = palette[1] || '#d9b99a';
  const hair = palette[2] || '#292522';
  const outline = '#252a28';
  const headScale = safeScale(character.proportions?.headScale);
  let operations = 0;
  let primitives = 0;
  const addLine = (points, stroke, lineWidth, alpha = opacity) => {
    const transformed = points.map(point => transformPoint(point, root, outer));
    const widthScale = (Math.abs(outer.scaleX) + Math.abs(outer.scaleY)) / 2;
    operations += rasterLine(data, width, height, transformed, stroke, lineWidth * widthScale, alpha, operationBudget - operations);
    primitives += 1;
  };
  const addEllipse = (center, rx, ry, fill, rotation = 0) => {
    const points = ellipsePoints(center, rx, ry, rotation).map(point => transformPoint(point, root, outer));
    operations += rasterPolygon(data, width, height, points, fill, null, 0, opacity, operationBudget - operations);
    primitives += 1;
  };
  const segment = (id, lineWidth, color = clothing) => {
    const item = bone(id);
    if (!item) return;
    addLine([item.start, item.end], outline, lineWidth + 4);
    addLine([item.start, item.end], color, lineWidth);
  };

  for (const [id, lineWidth] of [
    ['thigh-left', 23], ['shin-left', 18], ['thigh-right', 23], ['shin-right', 18],
    ['upper-arm-left', 17], ['forearm-left', 14], ['upper-arm-right', 17], ['forearm-right', 14],
  ]) segment(id, lineWidth);

  for (const id of ['foot-left', 'foot-right']) {
    const foot = bone(id);
    if (foot) addEllipse(foot.end, 17, 8, '#252a28', foot.worldAngle);
  }

  segment('pelvis', 39);
  segment('torso', 47);
  segment('neck', 17, skin);

  const torso = bone('torso');
  if (torso) {
    const middle = { x: (torso.start.x + torso.end.x) / 2, y: (torso.start.y + torso.end.y) / 2 };
    const a = rotateLocal(middle, { x: -17, y: -27 }, torso.worldAngle);
    const b = rotateLocal(middle, { x: 17, y: -27 }, torso.worldAngle);
    const c = rotateLocal(middle, { x: -15, y: 0 }, torso.worldAngle);
    const d = rotateLocal(middle, { x: 15, y: 0 }, torso.worldAngle);
    addLine([a, b], '#ffffff', 2, opacity * 0.22);
    addLine([c, d], '#ffffff', 2, opacity * 0.22);
  }

  for (const id of ['hand-left', 'hand-right']) {
    const hand = bone(id);
    if (hand) addEllipse(hand.end, 8, 8, skin);
  }

  const head = bone('head');
  if (head) {
    const center = head.end;
    const radius = 22 * headScale;
    const headAngle = head.worldAngle + 90;
    addEllipse(center, radius * 0.82, radius, skin);
    const hairPoints = [];
    const hairCenter = { x: 0, y: -radius * 0.38 };
    for (let i = 0; i <= 32; i += 1) {
      const angle = Math.PI + (Math.PI * i / 32);
      hairPoints.push(rotateLocal(center, {
        x: hairCenter.x + Math.cos(angle) * radius * 0.84,
        y: hairCenter.y + Math.sin(angle) * radius * 0.55,
      }, headAngle));
    }
    const hairRight = rotateLocal(center, { x: radius * 0.72, y: -radius * 0.12 }, headAngle);
    const hairLeft = rotateLocal(center, { x: -radius * 0.72, y: -radius * 0.12 }, headAngle);
    const fringe = quadraticPoints(hairRight, rotateLocal(center, { x: 0, y: -radius * 0.55 }, headAngle), hairLeft, 16).slice(1);
    const hairPolygon = [...hairPoints, hairRight, ...fringe];
    operations += rasterPolygon(data, width, height, hairPolygon.map(point => transformPoint(point, root, outer)), hair, null, 0, opacity, operationBudget - operations);
    primitives += 1;

    for (const eyeX of [-radius * 0.28, radius * 0.28]) {
      const eyeCenter = rotateLocal(center, { x: eyeX, y: -radius * 0.02 }, headAngle);
      addEllipse(eyeCenter, 2.2 * headScale, 2.8 * headScale, '#252525');
    }
    const mouth = drawMouthViseme(data,width,height,center,headAngle,radius,root,outer,opacity,Math.max(0,operationBudget-operations),faceState?.jawOpen>.15&&mouthViseme==='rest'?'open':mouthViseme);
    operations += mouth.operations; primitives += mouth.primitives;
    const face=drawFaceControls(data,width,height,center,headAngle,radius,root,outer,opacity,Math.max(0,operationBudget-operations),faceState,skin);operations+=face.operations;primitives+=face.primitives;
  }
  return { operations, primitives };
}

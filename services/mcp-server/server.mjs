#!/usr/bin/env node
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readdir, readFile, writeFile, rename, rm, stat, lstat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createInterface } from 'node:readline';
import { renderSceneFramePng, evaluateCameraSettings } from './headlessRenderer.mjs';
import { projectSchema } from '../../src/core/projectSchema.mjs';
import { evaluateRigConstraints, validateRigConstraints } from '../../src/animation/constraints.mjs';
import { createRasterCel, readRasterCel, duplicateRasterCel, patchRasterCel, strokeRasterCel, batchStrokeRasterCel, fillRasterCel, diffRgbaFrames } from '../../src/core/rasterCel.mjs';
import { saveMotionClip, applyMotionClipToProject, deleteMotionClip, animateTransformOnProject, animatePoseClipOnProject, animatePathOnProject, generateCharacterCycleOnProject, cameraShotOnProject, cameraMoveOnProject, cameraShakeOnProject, cameraFollowOnProject } from '../../src/animation/motionLibrary.mjs';
import { DurableTaskStore, TASK_STAGES } from './taskOrchestrator.mjs';
import { SupabaseRenderQueue } from '../render-worker/distributedQueue.mjs';
import { buildDirectorPlan } from '../../src/production/directorPlanner.mjs';
import { planMinimalRepairs } from '../../src/quality/continuityAnalyzer.mjs';
import { buildSceneReviewPack } from '../../src/quality/sceneReviewPack.mjs';
import { renderSceneAudioWavNode, slicePcmWav } from '../../src/audio/audioExportNode.mjs';
import { buildAssetRecord, verifyAssetRecord, publicAssetMetadata, MAX_PROJECT_ASSETS } from '../../src/core/assetPipeline.mjs';
import { getMcpRegistryVersion } from '../../src/core/mcpRegistryVersion.mjs';
import { diffSceneFrames } from '../../src/animation/sceneDiff.mjs';
import { createSceneTemplate, layoutSceneCharacters, applyPropInteraction } from '../../src/animation/sceneComposition.mjs';
import { buildRigReadback, getProportionAdjustedRig } from './rigReadback.mjs';
import { manageCharacterPoseLibrary, readCharacterPoseLibrary } from '../../src/animation/poseLibrary.mjs';
import { AUDIO_MCP_TOOLS, dispatchAudioTool } from './audioTools.mjs';

const SERVER_NAME = 'rim-animation-studio';
const SERVER_VERSION = '0.2.0';
const PROTOCOL_VERSION = '2025-03-26';
const projectRoot = resolve(process.env.RIM_PROJECT_DIR ?? './projects');
const workerUrl = (process.env.RIM_RENDER_WORKER_URL ?? '').replace(/\/$/, '');
const workerToken = process.env.RIM_RENDER_TOKEN ?? '';
const MAX_PROJECT_BYTES = 64 * 1024 * 1024;
const taskStore = new DurableTaskStore({ rootDir: process.env.RIM_TASK_DIR ?? join(projectRoot, '.rim-tasks') });
let distributedQueue;
function getDistributedQueue() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and server-only SUPABASE_SERVICE_ROLE_KEY are required for distributed rendering');
  distributedQueue ??= new SupabaseRenderQueue({ url: process.env.SUPABASE_URL, serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY, workerId: process.env.RIM_MCP_QUEUE_WORKER_ID ?? 'rim-mcp-enqueuer' });
  return distributedQueue;
}

function safeJobId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new Error('Invalid render job ID');
  return value;
}
function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}
function safeProjectPath(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.rimanim$/.test(name) || name.includes('..')) {
    throw new Error('Project name must be a simple .rimanim filename');
  }
  const path = resolve(projectRoot, name);
  const rel = relative(projectRoot, path);
  if (!rel || rel.startsWith('..') || rel.includes(sep)) throw new Error('Project path is outside the project directory');
  return path;
}
async function projectFiles() {
  await mkdir(projectRoot, { recursive: true, mode: 0o700 });
  const files = await readdir(projectRoot, { withFileTypes: true });
  const result = [];
  for (const entry of files) {
    if (!entry.isFile() || extname(entry.name) !== '.rimanim') continue;
    const path = safeProjectPath(entry.name);
    const info = await stat(path);
    result.push({ name: entry.name, bytes: info.size, updatedAt: info.mtime.toISOString() });
  }
  return result;
}
function validateProject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Project must be a JSON object');
  const parsed = projectSchema.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues.slice(0, 8)
      .map(issue => `${issue.path.join('.') || 'project'}: ${issue.message}`)
      .join('; ');
    throw new Error('Project schema validation failed: ' + details);
  }
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return parsed.data;
}
async function historyDirectory(name) {
  safeProjectPath(name);
  const base = join(projectRoot, '.rim-history');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const baseInfo = await lstat(base);
  if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) throw new Error('Project history root must be a regular directory');
  const directory = join(base, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Project history entry must be a regular directory');
  return directory;
}
async function saveAtomic(path, content) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const handle = await import('node:fs/promises').then(fs => fs.open(temporary, 'wx', 0o600));
    try { await handle.writeFile(content); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
async function snapshotProject(name, bytes) {
  const directory = await historyDirectory(name);
  const revisionId = randomUUID();
  const path = join(directory, revisionId + '.rimanim');
  const handle = await import('node:fs/promises').then(fs => fs.open(path, 'wx', 0o600));
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
  return { revisionId, sha256: digest(bytes), bytes: bytes.length };
}

async function readProjectForMutation(name, expectedSha256) {
  const path = safeProjectPath(name);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
  const bytes = await readFile(path);
  const actualSha256 = digest(bytes);
  if (actualSha256 !== expectedSha256) throw new Error('Project changed since it was read; refresh the project and retry with its current SHA-256');
  return { path, bytes, project: validateProject(JSON.parse(bytes.toString('utf8'))) };
}
async function commitProjectMutation(name, currentBytes, path, project) {
  await snapshotProject(name, currentBytes);
  project.updatedAt = new Date().toISOString();
  const serialized = Buffer.from(JSON.stringify(project, null, 2));
  if (serialized.length > MAX_PROJECT_BYTES) throw new Error('Updated project exceeds the 64 MiB MCP write limit');
  await saveAtomic(path, serialized);
  return { name, sha256: digest(serialized), bytes: serialized.length, snapshotCreated: true };
}
function finiteNumber(value, label, min = -100000, max = 100000) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(label + ' must be a finite number from ' + min + ' to ' + max);
  return value;
}
function capabilityFlags(registry) {
  const names = new Set(registry.map(tool => tool.name));
  const has = (...required) => required.every(name => names.has(name));
  const hasAny = (...candidates) => candidates.some(name => names.has(name));
  return {
    frameReadback: has('studio_get_frame'),
    frameRangeReadback: has('studio_get_frames'),
    characterRigReadback: has('studio_read_character_rig'),
    characterPoseLibrary: has('studio_read_character_pose_library', 'studio_manage_character_pose_library'),
    namedBonePoseAuthoring: has('studio_set_character_pose_by_name'),
    mouthKeyframeAuthoring: has('studio_set_character_mouth_keyframes'),
    faceKeyframeAuthoring: has('studio_set_character_face_keyframes'),
    audioTimelineManagement: has('studio_audio_read_timeline','studio_audio_create_track','studio_audio_create_clip','studio_audio_batch_update_clips'),
    dialogueDucking: has('studio_audio_generate_ducking'),
    dialogueBlocks: has('studio_audio_create_dialogue_block'),
    lipSyncAuthoring: has('studio_audio_read_lipsync','studio_audio_set_lipsync'),
    transcriptGuidedLipSync: has('studio_audio_align_lipsync_from_transcript'),
    characterTimelineReadback: has('studio_read_character_timeline'),
    layerTimelineReadback: has('studio_read_layer_timeline'),
    layerTimelineBatchEditing: has('studio_batch_edit_layer_timeline'),
    timelineBatchEditing: has('studio_batch_edit_character_timeline'),
    transformBlocks: has('studio_animate_transform'),
    poseClipAuthoring: has('studio_animate_pose_clip'),
    cameraFollow: has('studio_camera_follow'),
    cameraShots: has('studio_camera_shot'),
    cameraMoves: has('studio_camera_move'),
    cameraShake: has('studio_camera_shake'),
    pathAnimation: has('studio_animate_path'),
    sceneTemplates: has('studio_create_scene_template'),
    characterLayout: has('studio_layout_characters'),
    propInteraction: has('studio_prop_interaction'),
    proceduralCycles: has('studio_generate_character_cycle'),
    motionLibrary: has('studio_list_motion_clips', 'studio_save_motion_clip', 'studio_apply_motion_clip', 'studio_delete_motion_clip'),
    rasterCelAuthoring: has('studio_create_raster_cel', 'studio_read_raster_cel', 'studio_patch_raster_cel', 'studio_brush_raster_cel', 'studio_fill_raster_cel', 'studio_duplicate_raster_cel', 'studio_delete_raster_cel'),
    renderJobs: hasAny('studio_enqueue_scene_render', 'studio_enqueue_render') && has('studio_get_render_job', 'studio_cancel_render_job'),
    renderTakeManagement: has('studio_list_render_takes'),
    sceneDiff: has('studio_diff_scene_frames'),
    animationLayers: has('studio_upsert_animation_layer'),
    bezierCurves: has('studio_set_bezier_curve'),
    secondaryMotion: has('studio_set_secondary_motion'),
    rigConstraints: has('studio_set_rig_constraints'),
    ikPoseAuthoring: has('studio_solve_character_ik'),
    footPlant: has('studio_solve_foot_plant'),
    sceneQualityReview: has('studio_analyze_scene_quality'),
  };
}

const SAFE_NAMED_COLORS = new Set(['black', 'white', 'red', 'green', 'blue', 'yellow', 'gray', 'grey', 'silver', 'maroon', 'purple', 'fuchsia', 'lime', 'olive', 'navy', 'teal', 'aqua', 'orange', 'transparent']);
function safeSvgColor(value, label) {
  if (typeof value !== 'string' || value.length > 64 ||
      (!/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value) && !SAFE_NAMED_COLORS.has(value.toLowerCase()))) {
    throw new Error(label + ' must be a supported named color or hex value');
  }
  return value;
}
function xml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}
function applyTimelineRangeEdit(keys,args,durationFrames,createId) {
  if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
  if(args.toFrame>durationFrames)throw new Error('Timeline source range exceeds scene duration');
  const selected=keys.filter(key=>key.frame>=args.fromFrame&&key.frame<=args.toFrame);
  if(!selected.length)throw new Error('No keyframes exist inside the selected frame range');
  if(args.operation==='shift'&&!Number.isInteger(args.offsetFrames))throw new Error('shift requires integer offsetFrames');
  if(args.operation==='scale'&&(!Number.isFinite(args.scaleFactor)||args.scaleFactor<0.01||args.scaleFactor>100))throw new Error('scale requires scaleFactor from 0.01 to 100');
  if(args.operation==='copy'&&(!Number.isInteger(args.targetFrame)||args.targetFrame<1||args.targetFrame>durationFrames))throw new Error('copy requires targetFrame inside the scene duration');
  if(args.operation==='delete')return {keys:keys.filter(key=>key.frame<args.fromFrame||key.frame>args.toFrame),affected:selected.length,inserted:0,deleted:selected.length};
  const moved=selected.map(key=>{
    const frame=args.operation==='shift'?key.frame+args.offsetFrames:args.operation==='scale'?args.fromFrame+Math.round((key.frame-args.fromFrame)*args.scaleFactor):args.targetFrame+(key.frame-args.fromFrame);
    if(!Number.isInteger(frame)||frame<1||frame>durationFrames)throw new Error('Timeline edit would move a keyframe outside scene duration');
    return {...key,frame,...(args.operation==='copy'?{id:createId()}: {})};
  });
  const movedFrames=new Set();for(const key of moved){if(movedFrames.has(key.frame))throw new Error('Timeline edit maps multiple keyframes to the same frame');movedFrames.add(key.frame);}
  const copy=args.operation==='copy';
  let base=copy?[...keys]:keys.filter(key=>!selected.includes(key));
  if(copy&&selected.some(key=>movedFrames.has(key.frame)))throw new Error('copy destination overlaps source range');
  const collisions=base.filter(key=>movedFrames.has(key.frame));
  if(collisions.length&&!args.replaceExisting)throw new Error('Timeline edit collides with existing keyframes; set replaceExisting=true to replace destination keys');
  if(args.replaceExisting)base=base.filter(key=>!movedFrames.has(key.frame)||(copy&&selected.includes(key)));
  const result=[...base,...moved].sort((a,b)=>a.frame-b.frame);
  if(result.length>1000)throw new Error('Timeline track would exceed the 1,000-keyframe limit');
  return {keys:result,affected:selected.length,inserted:moved.length,deleted:copy?0:selected.length};
}
function buildCharacterRigReadback(character, options = {}) { return buildRigReadback(character, options); }

function evaluateCharacterPoseAtFrame(character, instance, requestedFrame, durationFrames, fps = 24, instanceFallback = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }) {
  const rig=character?.skeleton;if(!rig?.bones?.length)throw new Error('Character DNA has no skeleton rig');
  const constraintRig=getProportionAdjustedRig(character);
  if(!Number.isInteger(requestedFrame)||requestedFrame<1||requestedFrame>durationFrames)throw new Error('Pose evaluation frame must be inside the scene duration');
  const byId=new Map(rig.bones.map(bone=>[bone.id,bone]));
  const ease=(value,mode)=>{const match=typeof mode==='string'&&/^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);if(match){const [x1,y1,x2,y2]=match.slice(1).map(Number),c=(t,a,b)=>3*(1-t)*(1-t)*t*a+3*(1-t)*t*t*b+t*t*t;let t=value,lo=0,hi=1;for(let i=0;i<24;i++){const x=c(t,x1,x2);if(Math.abs(x-value)<1e-7)break;if(x<value)lo=t;else hi=t;t=(lo+hi)/2;}return c(t,y1,y2);}return mode==='ease-in'?value*value:mode==='ease-out'?1-(1-value)**2:mode==='ease-in-out'?(value<.5?2*value*value:1-((-2*value+2)**2)/2):value;};
  const sample=(keys,base)=>{const ordered=[...(keys??[])].sort((a,b)=>a.frame-b.frame);for(const key of ordered)for(const [id,angle] of Object.entries(key.pose??[])){const bone=byId.get(id);if(!bone||!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Pose keyframe violates bone identity or joint limits: '+id);}if(!ordered.length)return{...base};const a=ordered[0],last=ordered.at(-1);if(requestedFrame<=a.frame)return{...base,...a.pose};if(requestedFrame>=last.frame)return{...base,...last.pose};const i=ordered.findIndex(k=>k.frame>=requestedFrame),left=ordered[i-1],right=ordered[i],t=ease((requestedFrame-left.frame)/(right.frame-left.frame),left.easing),out={};for(const bone of rig.bones){const x=left.pose?.[bone.id]??base[bone.id]??bone.rotation,y=right.pose?.[bone.id]??base[bone.id]??bone.rotation,delta=((y-x+540)%360)-180;out[bone.id]=x+delta*t;}return out;};
  const base=Object.fromEntries(rig.bones.map(bone=>[bone.id,bone.rotation]));let pose=sample(instance.poseKeyframes,base);
  for(const layer of instance.animationLayers??[]){if(!layer.enabled||layer.weight===0||!layer.poseKeyframes?.length)continue;const p=sample(layer.poseKeyframes,base),w=layer.weight;for(const id of new Set((layer.poseKeyframes??[]).flatMap(key=>Object.keys(key.pose??{})))){const v=p[id]??base[id]??byId.get(id)?.rotation??0;const current=pose[id]??base[id]??0,delta=((v-current+540)%360)-180;pose[id]=layer.mode==='additive'?current+v*w:current+delta*w;}}
  for(const setting of instance.secondaryMotion??[]){if(!Number.isFinite(setting.amplitude)||setting.amplitude<0||setting.amplitude>20||!Number.isFinite(setting.frequency)||setting.frequency<=0||setting.frequency>8)throw new Error('Invalid secondary motion setting');for(const id of setting.boneIds?.length?setting.boneIds:rig.bones.map(b=>b.id)){const bone=byId.get(id);if(!bone)throw new Error('Secondary motion references unknown bone: '+id);let depth=0,parent=bone;while(parent.parentId){parent=byId.get(parent.parentId);if(!parent)break;depth++;}const gain=setting.type==='breathing'?(id.includes('torso')||id.includes('chest')?1:id.includes('head')?.25:.12):setting.type==='idle'?.45:1/(1+depth*.35),lag=setting.type==='overlap'?depth*.22:0;pose[id]=(pose[id]??bone.rotation)+Math.sin(((requestedFrame-1)/fps)*Math.PI*2*setting.frequency+(setting.phase??0)-lag)*setting.amplitude*gain;}}
  for(const bone of rig.bones)pose[bone.id]=Math.max(bone.minRotation,Math.min(bone.maxRotation,pose[bone.id]??bone.rotation));
  const fallback={...instanceFallback};
  const sampleTransform=(keys,base)=>{
    const ordered=[...(keys??[])].sort((a,b)=>a.frame-b.frame);
    if(!ordered.length)return null;
    const first=ordered[0],last=ordered.at(-1);
    const read=key=>Object.fromEntries(['x','y','rotation','scaleX','scaleY'].map(field=>[field,key[field]??base[field]]));
    if(requestedFrame<=first.frame)return read(first);
    if(requestedFrame>=last.frame)return read(last);
    const rightIndex=ordered.findIndex(key=>key.frame>=requestedFrame),left=ordered[rightIndex-1],right=ordered[rightIndex],t=ease((requestedFrame-left.frame)/(right.frame-left.frame),left.easing);
    return Object.fromEntries(['x','y','rotation','scaleX','scaleY'].map(field=>{const a=left[field]??base[field],b=right[field]??base[field],delta=field==='rotation'?((b-a+540)%360)-180:b-a;return[field,a+delta*t];}));
  };
  let instanceTransform=sampleTransform(instance.keyframes,fallback)??fallback;
  for(const layer of instance.animationLayers??[]){
    if(!layer.enabled||layer.weight===0||!layer.transformKeyframes?.length)continue;
    if(!Number.isFinite(layer.weight)||layer.weight<0||layer.weight>1)throw new Error('Animation layer weight must be between 0 and 1');
    const sampled=sampleTransform(layer.transformKeyframes,{x:0,y:0,rotation:0,scaleX:1,scaleY:1});
    if(!sampled)continue;
    const weight=layer.weight;
    if(layer.mode==='additive')instanceTransform={x:instanceTransform.x+sampled.x*weight,y:instanceTransform.y+sampled.y*weight,rotation:instanceTransform.rotation+sampled.rotation*weight,scaleX:instanceTransform.scaleX*Math.pow(Math.max(.01,Math.abs(sampled.scaleX)),weight),scaleY:instanceTransform.scaleY*Math.pow(Math.max(.01,Math.abs(sampled.scaleY)),weight)};
    else{const mix=(a,b)=>a+(b-a)*weight;instanceTransform={x:mix(instanceTransform.x,sampled.x),y:mix(instanceTransform.y,sampled.y),rotation:mix(instanceTransform.rotation,sampled.rotation),scaleX:mix(instanceTransform.scaleX,sampled.scaleX),scaleY:mix(instanceTransform.scaleY,sampled.scaleY)};}
  }
  pose=evaluateRigConstraints(constraintRig,pose,instance.constraints??[],requestedFrame,instanceTransform);
  return {frame:requestedFrame,poseByBoneId:pose,instanceTransform,constraints:instance.constraints??[]};
}
function evaluateDirectorObject(object, requestedFrame) {
  const keys = [...(object.keyframes ?? [])].sort((a, b) => a.frame - b.frame);
  const seen = new Set();
  for (const key of keys) {
    if (!Number.isInteger(key.frame) || key.frame < 1 || seen.has(key.frame)) throw new Error('Object keyframes must use unique positive integer frames');
    seen.add(key.frame);
    for (const field of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'opacity']) finiteNumber(key[field], 'Keyframe ' + field, field === 'opacity' ? 0 : -100000, field === 'opacity' ? 1 : 100000);
    if (key.easing !== undefined && !['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing)) throw new Error('Unsupported keyframe easing');
  }
  if (!keys.length) return { x: object.x, y: object.y, rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity };
  const frame = Math.max(1, requestedFrame);
  if (frame <= keys[0].frame) return keys[0];
  if (frame >= keys[keys.length - 1].frame) return keys[keys.length - 1];
  const rightIndex = keys.findIndex(key => key.frame >= frame);
  const left = keys[rightIndex - 1];
  const right = keys[rightIndex];
  const raw = (frame - left.frame) / (right.frame - left.frame);
  const easing = left.easing ?? 'linear';
  const t = easing === 'ease-in' ? raw * raw
    : easing === 'ease-out' ? 1 - (1 - raw) * (1 - raw)
      : easing === 'ease-in-out' ? raw < 0.5 ? 2 * raw * raw : 1 - Math.pow(-2 * raw + 2, 2) / 2
        : raw;
  const lerp = key => left[key] + (right[key] - left[key]) * t;
  return { x: lerp('x'), y: lerp('y'), rotation: lerp('rotation'), scaleX: lerp('scaleX'), scaleY: lerp('scaleY'), opacity: lerp('opacity') };
}
function renderSceneFrameSvg(project, scene, requestedFrame) {
  if (scene.characters?.length) throw new Error('SVG headless renderer currently supports vector drawing layers only; character rig/mesh rendering remains in the browser renderer');
  if (scene.layers?.some(layer => layer.rasterCels?.length)) throw new Error('SVG renderer cannot include raster cels; use studio_render_frame_readback or the PNG/MP4 renderer');
  const width = project.settings?.width;
  const height = project.settings?.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16 || width > 3840 || height > 2160 || width * height > 3840 * 2160) {
    throw new Error('Project render dimensions must be valid integers within 3840×2160');
  }
  if (!Number.isInteger(scene.durationFrames) || scene.durationFrames < 1 || scene.durationFrames > 10800) throw new Error('Scene duration is outside the headless render limit');
  if (!Number.isFinite(project.settings?.fps) || project.settings.fps < 1 || project.settings.fps > 60) throw new Error('Project FPS is outside the headless render limit');
  if (!Number.isFinite(requestedFrame)) throw new Error('Requested frame must be finite');
  const frame = Math.max(1, Math.min(scene.durationFrames, Math.round(requestedFrame)));
  const layers = scene.layers.map((layer, index) => ({ layer, index, z: layer.zIndex ?? index }))
    .filter(item => item.layer.visible)
    .sort((a, b) => a.z - b.z || a.index - b.index);
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="' + xml(scene.name) + ' frame ' + frame + '">',
    '<rect width="100%" height="100%" fill="' + xml(safeSvgColor(scene.background, 'Scene background')) + '"/>',
  ];
  const camera = evaluateCameraSettings(scene.camera, width, height, frame);
  parts.push('<g transform="translate(' + (width / 2) + ' ' + (height / 2) + ') rotate(' + (-camera.rotation) + ') scale(' + camera.zoom + ') translate(' + (-camera.x) + ' ' + (-camera.y) + ')">');
  let objectCount = 0;
  for (const { layer } of layers) {
    const layerOpacity = finiteNumber(layer.opacity, 'Layer opacity', 0, 1);
    for (const object of layer.objects ?? []) {
      if (frame < (object.frameStart ?? 1) || frame > (object.frameEnd ?? scene.durationFrames)) continue;
      objectCount += 1;
      if (objectCount > 5000) throw new Error('SVG headless render limit is 5,000 visible drawing objects per frame');
      const transform = evaluateDirectorObject(object, frame);
      const opacity = Math.max(0, Math.min(1, finiteNumber(transform.opacity, 'Object opacity', 0, 1) * layerOpacity));
      const x = finiteNumber(transform.x, 'Object x');
      const y = finiteNumber(transform.y, 'Object y');
      const rotation = finiteNumber(transform.rotation, 'Object rotation', -360000, 360000);
      const scaleX = finiteNumber(transform.scaleX, 'Object scaleX', -100, 100);
      const scaleY = finiteNumber(transform.scaleY, 'Object scaleY', -100, 100);
      const objectX = finiteNumber(object.x, 'Object geometry x');
      const objectY = finiteNumber(object.y, 'Object geometry y');
      const objectWidth = finiteNumber(object.width, 'Object width', 0, 100000);
      const objectHeight = finiteNumber(object.height, 'Object height', 0, 100000);
      const stroke = xml(safeSvgColor(object.stroke, 'Object stroke'));
      const fill = object.fill === 'transparent' ? 'none' : xml(safeSvgColor(object.fill, 'Object fill'));
      const strokeWidth = finiteNumber(object.strokeWidth, 'Stroke width', 0, 1000);
      const cx = objectX + objectWidth / 2;
      const cy = objectY + objectHeight / 2;
      const transformAttr = 'translate(' + (x + objectWidth / 2) + ' ' + (y + objectHeight / 2) + ') rotate(' + rotation + ') scale(' + scaleX + ' ' + scaleY + ') translate(' + (-cx) + ' ' + (-cy) + ')';
      const common = ' transform="' + transformAttr + '" opacity="' + opacity + '" stroke="' + stroke + '" stroke-width="' + strokeWidth + '" fill="' + fill + '"';
      if (object.kind === 'rect') parts.push('<rect x="' + objectX + '" y="' + objectY + '" width="' + objectWidth + '" height="' + objectHeight + '"' + common + '/>');
      else if (object.kind === 'ellipse') parts.push('<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + Math.abs(objectWidth / 2) + '" ry="' + Math.abs(objectHeight / 2) + '"' + common + '/>');
      else if (object.kind === 'path') {
        if (!Array.isArray(object.points) || object.points.length < 2 || object.points.length > 10000) throw new Error('Path object must contain 2 to 10,000 points');
        const d = object.points.map((point, index) => (index ? 'L ' : 'M ') + finiteNumber(point.x, 'Path point x') + ' ' + finiteNumber(point.y, 'Path point y')).join(' ');
        parts.push('<path d="' + d + '"' + common.replace(' fill="' + fill + '"', ' fill="none"') + '/>');
      } else throw new Error('Unsupported drawing object kind: ' + object.kind);
    }
  }
  parts.push('</g>', '</svg>');
  return { frame, width, height, objectCount, svg: parts.join('') };
}
function validateDirectorScenePlan(plan, project) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('Scene plan must be an object');
  if (typeof plan.sceneId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(plan.sceneId)) throw new Error('sceneId must be a simple 1-80 character identifier');
  if (project.scenes.some(scene => scene.id === plan.sceneId)) throw new Error('A scene with this sceneId already exists; refusing to duplicate it');
  if (typeof plan.name !== 'string' || !plan.name.trim() || plan.name.length > 120) throw new Error('Scene name must contain 1 to 120 characters');
  if (!Number.isInteger(plan.durationFrames) || plan.durationFrames < 1 || plan.durationFrames > 10800) throw new Error('durationFrames must be an integer from 1 to 10,800');
  safeSvgColor(plan.background, 'Scene background');
  const cameraInput = plan.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
  const seenCameraFrames = new Set();
  const cameraKeyframes = (cameraInput.keyframes ?? []).map(key => {
    if (!Number.isInteger(key.frame) || key.frame < 1 || key.frame > plan.durationFrames || seenCameraFrames.has(key.frame)) throw new Error('Camera keyframes must use unique integer frames inside the scene duration');
    seenCameraFrames.add(key.frame);
    const easing = key.easing ?? 'linear';
    if (!['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(easing)) throw new Error('Unsupported camera keyframe easing');
    return { id: randomUUID(), frame: key.frame, x: finiteNumber(key.x, 'Camera keyframe x', -100000, 100000), y: finiteNumber(key.y, 'Camera keyframe y', -100000, 100000), zoom: finiteNumber(key.zoom, 'Camera keyframe zoom', 0.1, 8), rotation: finiteNumber(key.rotation, 'Camera keyframe rotation', -360, 360), easing };
  }).sort((a, b) => a.frame - b.frame);
  if (!Array.isArray(cameraInput.keyframes ?? []) || cameraKeyframes.length > 1000) throw new Error('Camera keyframes must be an array of at most 1,000 entries');
  const camera = {
    x: finiteNumber(cameraInput.x, 'Camera x', -100000, 100000),
    y: finiteNumber(cameraInput.y, 'Camera y', -100000, 100000),
    zoom: finiteNumber(cameraInput.zoom, 'Camera zoom', 0.1, 8),
    rotation: finiteNumber(cameraInput.rotation, 'Camera rotation', -360, 360),
    ...(cameraKeyframes.length ? { keyframes: cameraKeyframes } : {}),
  };
  if (!Array.isArray(plan.layers) || plan.layers.length < 1 || plan.layers.length > 100) throw new Error('Scene plan must contain 1 to 100 layers');
  let totalObjects = 0;
  const layers = plan.layers.map((layer, layerIndex) => {
    if (!layer || typeof layer.name !== 'string' || !layer.name.trim() || layer.name.length > 120) throw new Error('Each layer needs a name of at most 120 characters');
    if (!Array.isArray(layer.objects) || layer.objects.length > 1000) throw new Error('Each layer must contain at most 1,000 objects');
    const zIndex = layer.zIndex === undefined ? layerIndex : finiteNumber(layer.zIndex, 'Layer zIndex', -100000, 100000);
    const objects = layer.objects.map(object => {
      totalObjects += 1;
      if (totalObjects > 5000) throw new Error('A scene plan may contain at most 5,000 drawing objects');
      if (!['rect', 'ellipse', 'path'].includes(object.kind)) throw new Error('Object kind must be rect, ellipse or path');
      const x = finiteNumber(object.x, 'Object x');
      const y = finiteNumber(object.y, 'Object y');
      const width = finiteNumber(object.width, 'Object width', 0, 100000);
      const height = finiteNumber(object.height, 'Object height', 0, 100000);
      const stroke = safeSvgColor(object.stroke ?? '#222222', 'Object stroke');
      const fill = object.fill === 'transparent' ? 'transparent' : safeSvgColor(object.fill ?? 'transparent', 'Object fill');
      const strokeWidth = finiteNumber(object.strokeWidth ?? 2, 'Stroke width', 0, 1000);
      const opacity = finiteNumber(object.opacity ?? 1, 'Object opacity', 0, 1);
      const points = object.kind === 'path' ? object.points : undefined;
      if (object.kind === 'path' && (!Array.isArray(points) || points.length < 2 || points.length > 10000)) throw new Error('Path objects require 2 to 10,000 points');
      if (points) for (const point of points) { finiteNumber(point.x, 'Path point x'); finiteNumber(point.y, 'Path point y'); }
      const keyframes = object.keyframes ?? [];
      if (!Array.isArray(keyframes) || keyframes.length > 1000) throw new Error('Object keyframes must be an array of at most 1,000 entries');
      const seenFrames = new Set();
      const normalizedKeys = keyframes.map(key => {
        if (!Number.isInteger(key.frame) || key.frame < 1 || key.frame > plan.durationFrames || seenFrames.has(key.frame)) throw new Error('Keyframe positions must be unique integers inside the scene duration');
        seenFrames.add(key.frame);
        const easing = key.easing ?? 'linear';
        if (!['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(easing)) throw new Error('Unsupported keyframe easing');
        return { id: randomUUID(), frame: key.frame, x: finiteNumber(key.x, 'Keyframe x'), y: finiteNumber(key.y, 'Keyframe y'),
          rotation: finiteNumber(key.rotation ?? 0, 'Keyframe rotation', -360000, 360000),
          scaleX: finiteNumber(key.scaleX ?? 1, 'Keyframe scaleX', -100, 100),
          scaleY: finiteNumber(key.scaleY ?? 1, 'Keyframe scaleY', -100, 100),
          opacity: finiteNumber(key.opacity ?? opacity, 'Keyframe opacity', 0, 1), easing };
      }).sort((a, b) => a.frame - b.frame);
      return { id: randomUUID(), kind: object.kind, x, y, width, height, stroke, fill, strokeWidth, opacity, ...(points ? { points: points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(normalizedKeys.length ? { keyframes: normalizedKeys } : {}) };
    });
    return { id: randomUUID(), name: layer.name.trim(), visible: layer.visible !== false, locked: Boolean(layer.locked), opacity: finiteNumber(layer.opacity ?? 1, 'Layer opacity', 0, 1), zIndex, objects };
  });
  return { id: plan.sceneId, name: plan.name.trim(), durationFrames: plan.durationFrames, background: plan.background, camera, layers, characters: [] };
}

async function workerBinaryRequest(path, method = 'GET', body, timeoutMs = 120000, contentType = 'image/png') {
  if (!workerUrl || !workerToken) throw new Error('Set RIM_RENDER_WORKER_URL and RIM_RENDER_TOKEN to enable server-side MP4 rendering');
  const headers = { authorization: 'Bearer ' + workerToken };
  if (body) headers['content-type'] = contentType;
  const response = await fetch(workerUrl + path, {
    method, headers, body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const type = response.headers.get('content-type') ?? '';
    const detail = type.includes('json') ? (await response.json().catch(() => ({}))).error : null;
    throw new Error(detail ?? 'Render worker returned HTTP ' + response.status);
  }
  if (method === 'PUT') await response.arrayBuffer();
  return response;
}
async function renderOutputDirectory(name, sceneId, outputStem = sceneId) {
  if (typeof sceneId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(sceneId)) throw new Error('Scene ID cannot be used as a render output filename');
  if (typeof outputStem !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(outputStem)) throw new Error('Render output stem is invalid');
  const root = join(projectRoot, '.rim-renders');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Render output root must be a regular directory');
  const directory = join(root, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Render output project entry must be a regular directory');
  return { directory, outputPath: join(directory, outputStem + '.mp4') };
}
async function downloadWorkerJobOutput(jobId, name, sceneId, outputStem = sceneId) {
  const id = safeJobId(jobId);
  const status = await workerRequest('/v1/jobs/' + id);
  if (status.status !== 'complete') throw new Error('Render job must be complete before output download; current state: ' + status.status);
  if (!/^[0-9a-f]{64}$/i.test(status.outputSha256 ?? '')) throw new Error('Completed render job has no valid SHA-256 artifact checksum');
  const response = await workerBinaryRequest('/v1/jobs/' + id + '/output');
  if (response.headers.get('x-rim-output-sha256') !== status.outputSha256) throw new Error('Render artifact checksum header does not match the persisted job manifest');
  const headerAudioIncluded = response.headers.get('x-rim-audio-included');
  const audioIncluded = status.audioIncluded === true;
  if (headerAudioIncluded !== (audioIncluded ? 'true' : 'false')) throw new Error('Render artifact audio metadata does not match the persisted job manifest');
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('video/mp4')) throw new Error('Render worker did not return an MP4 file');
  const { directory, outputPath } = await renderOutputDirectory(name, sceneId, outputStem);
  const temporary = join(directory, sceneId + '.' + randomUUID() + '.tmp');
  const hash = createHash('sha256');
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024 * 1024) return callback(new Error('MP4 output exceeds the 2 GiB storage limit'));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    if (bytes < 1) throw new Error('Render worker returned an empty MP4 file');
    const sha256 = hash.digest('hex');
    if (sha256 !== status.outputSha256) throw new Error('Downloaded MP4 SHA-256 does not match the completed render job manifest');
    await rename(temporary, outputPath);
    return {
      outputPath: relative(projectRoot, outputPath), bytes, sha256, outputSha256: sha256,
      checksumAlgorithm: 'sha256', audioIncluded, jobId: id,
    };
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
async function renderSceneToWorker(project, scene, name, timeoutMs = 30 * 60 * 1000, fromFrame = 1, toFrame = scene.durationFrames) {
  if (!Number.isInteger(project.settings.width) || !Number.isInteger(project.settings.height) ||
      project.settings.width % 2 || project.settings.height % 2 || !Number.isInteger(project.settings.fps)) {
    throw new Error('Server MP4 render requires even integer dimensions and integer FPS');
  }
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 1 || toFrame < fromFrame || toFrame > scene.durationFrames) {
    throw new Error('Render frame range must be an inclusive interval inside the scene duration');
  }
  const frameCount = toFrame - fromFrame + 1;
  const fullAudio = renderSceneAudioWavNode(project, scene.id);
  const audio = fullAudio ? slicePcmWav(fullAudio, {
    startSample: Math.round((fromFrame - 1) * 44100 / project.settings.fps),
    sampleCount: Math.round(frameCount * 44100 / project.settings.fps),
  }) : null;
  const created = await workerRequest('/v1/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ width: project.settings.width, height: project.settings.height, fps: project.settings.fps, frameCount, hasAudio: Boolean(audio) }),
  });
  const jobId = safeJobId(created.id);
  try {
    for (let frame = fromFrame; frame <= toFrame; frame += 1) {
      const outputFrame = frame - fromFrame + 1;
      const rendered = renderSceneFramePng(project, scene, frame);
      if (rendered.bytes > 12 * 1024 * 1024) throw new Error('PNG frame ' + frame + ' exceeds the Render Worker 12 MiB per-frame limit');
      await workerBinaryRequest('/v1/jobs/' + jobId + '/frames/' + outputFrame, 'PUT', rendered.png);
    }
    if (audio) await workerBinaryRequest('/v1/jobs/' + jobId + '/audio', 'PUT', audio, 120000, 'audio/wav');
    await workerRequest('/v1/jobs/' + jobId + '/complete', { method: 'POST' });
    const deadline = Date.now() + Math.max(10000, Math.min(timeoutMs, 35 * 60 * 1000));
    let status;
    while (Date.now() < deadline) {
      status = await workerRequest('/v1/jobs/' + jobId);
      if (status.status === 'complete') break;
      if (status.status === 'failed') throw new Error(status.error || 'FFmpeg encoding failed');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (status?.status !== 'complete') throw new Error('Timed out waiting for FFmpeg output; job remains in the durable Worker queue');
    const recorded = await persistRenderTake(name, scene.id, {
      jobId, fromFrame, toFrame, frameCount, sceneDurationFrames: scene.durationFrames, fps: project.settings.fps,
      width: project.settings.width, height: project.settings.height, audioIncluded: status.audioIncluded === true,
    });
    await workerRequest('/v1/jobs/' + jobId, { method: 'DELETE' }).catch(() => {});
    return {
      ...recorded.output, sceneId: scene.id, sceneName: scene.name, fromFrame, toFrame, frameCount, fps: project.settings.fps,
      takeId: recorded.take.id, takeNumber: recorded.take.takeNumber, takeManifestPath: relative(projectRoot, recorded.manifestPath),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message + '; durable Worker job retained for inspection/retry: ' + jobId);
  }
}
const renderTakeQueues = new Map();
const MAX_RENDER_TAKES = 1000;
async function withRenderTakeLock(key, operation) {
  const previous = renderTakeQueues.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const queued = previous.then(() => gate);
  renderTakeQueues.set(key, queued);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (renderTakeQueues.get(key) === queued) renderTakeQueues.delete(key);
  }
}
async function loadRenderTakeManifest(directory, sceneId) {
  const manifestPath = join(directory, sceneId + '.takes.json');
  const info = await lstat(manifestPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!info) return { manifestPath, manifest: { version: 1, sceneId, updatedAt: null, takes: [] } };
  if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) throw new Error('Render take manifest must be a regular file no larger than 2 MiB');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.version !== 1 || manifest.sceneId !== sceneId || !Array.isArray(manifest.takes) || manifest.takes.length > MAX_RENDER_TAKES) {
    throw new Error('Render take manifest has an unsupported or invalid structure');
  }
  const numbers = new Set(), ids = new Set(), names = new Set();
  for (const take of manifest.takes) {
    if (!take || typeof take !== 'object' || !Number.isInteger(take.takeNumber) || take.takeNumber < 1 ||
        typeof take.id !== 'string' || !/^take-[0-9]{4,6}$/.test(take.id) ||
        typeof take.fileName !== 'string' || !/^[A-Za-z0-9_-]{1,140}\.mp4$/.test(take.fileName) ||
        !/^[0-9a-f]{64}$/.test(take.sha256 ?? '') || !Number.isSafeInteger(take.bytes) || take.bytes < 1 ||
        !Number.isInteger(take.fromFrame) || !Number.isInteger(take.toFrame) || take.fromFrame < 1 || take.toFrame < take.fromFrame ||
        !Number.isInteger(take.frameCount) || take.frameCount !== take.toFrame - take.fromFrame + 1 ||
        !Number.isInteger(take.fps) || take.fps < 1 || take.fps > 60 || !Number.isInteger(take.width) || take.width < 16 || take.width > 3840 || !Number.isInteger(take.height) || take.height < 16 || take.height > 2160 || typeof take.audioIncluded !== 'boolean' || typeof take.createdAt !== 'string') {
      throw new Error('Render take manifest contains an invalid take record');
    }
    if (numbers.has(take.takeNumber) || ids.has(take.id) || names.has(take.fileName)) throw new Error('Render take manifest contains duplicate take identities');
    numbers.add(take.takeNumber); ids.add(take.id); names.add(take.fileName);
  }
  return { manifestPath, manifest };
}
async function persistRenderTake(name, sceneId, metadata) {
  const { directory } = await renderOutputDirectory(name, sceneId);
  return withRenderTakeLock(directory, async () => {
    const { manifestPath, manifest } = await loadRenderTakeManifest(directory, sceneId);
    if (manifest.takes.length >= MAX_RENDER_TAKES) throw new Error('Scene has reached the 1,000 versioned render take limit');
    let takeNumber = manifest.takes.reduce((maximum, take) => Math.max(maximum, take.takeNumber), 0) + 1;
    let outputStem, outputPath;
    while (takeNumber <= 999999) {
      const suffix = metadata.fromFrame === 1 && metadata.toFrame === metadata.sceneDurationFrames
        ? '' : '-f' + String(metadata.fromFrame).padStart(5, '0') + '-f' + String(metadata.toFrame).padStart(5, '0');
      outputStem = sceneId + '-take-' + String(takeNumber).padStart(4, '0') + suffix;
      outputPath = join(directory, outputStem + '.mp4');
      const existing = await lstat(outputPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (!existing) break;
      takeNumber += 1;
    }
    if (takeNumber > 999999) throw new Error('No safe render take number remains');
    const output = await downloadWorkerJobOutput(metadata.jobId, name, sceneId, outputStem);
    const createdAt = new Date().toISOString();
    const take = {
      id: 'take-' + String(takeNumber).padStart(4, '0'), takeNumber, fileName: outputStem + '.mp4',
      fromFrame: metadata.fromFrame, toFrame: metadata.toFrame, frameCount: metadata.frameCount,
      fps: metadata.fps, width: metadata.width, height: metadata.height, audioIncluded: output.audioIncluded,
      bytes: output.bytes, sha256: output.sha256, checksumAlgorithm: 'sha256', createdAt,
    };
    const nextManifest = { version: 1, sceneId, updatedAt: createdAt, takes: [...manifest.takes, take] };
    const temporary = manifestPath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(nextManifest, null, 2), { flag: 'wx', mode: 0o600 });
      await rename(temporary, manifestPath);
    } catch (error) {
      await rm(temporary, { force: true });
      await rm(outputPath, { force: true });
      throw error;
    }
    return { output, take, manifestPath };
  });
}
async function readRenderTakeManifest(name, sceneId) {
  const root = join(projectRoot, '.rim-renders');
  const rootInfo = await lstat(root).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!rootInfo) return { version: 1, sceneId, updatedAt: null, takes: [] };
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Render output root must be a regular directory');
  const directory = join(root, name);
  const directoryInfo = await lstat(directory).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!directoryInfo) return { version: 1, sceneId, updatedAt: null, takes: [] };
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Render output project entry must be a regular directory');
  return (await loadRenderTakeManifest(directory, sceneId)).manifest;
}

async function workerRequest(path, options = {}) {
  if (!workerUrl || !workerToken) throw new Error('Set RIM_RENDER_WORKER_URL and RIM_RENDER_TOKEN to enable render queue tools');
  const response = await fetch(workerUrl + path, {
    ...options,
    headers: { authorization: 'Bearer ' + workerToken, ...(options.headers ?? {}) },
    signal: AbortSignal.timeout(15000),
  });
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok) {
    const body = type.includes('json') ? await response.json().catch(() => ({})) : {};
    throw new Error(body.error ?? `Render worker returned HTTP ${response.status}`);
  }
  if (type.includes('json')) return response.json();
  return { status: response.status };
}

const tools = [
  { name: 'studio_capabilities', description: 'Discover the current local RIM Studio MCP tool registry, version fingerprint and supported feature domains.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_list_projects', description: 'List .rimanim projects in the configured project directory.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_register_asset', description: 'Register a bounded, content-addressed image/audio asset in the self-contained .rimanim project and optionally attach it to a scene. Payload limit: 2 MiB per asset and 9 MiB total.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, assetName: { type: 'string', minLength: 1, maxLength: 120 }, category: { type: 'string', enum: ['character-reference','background','prop','texture','effect','audio','storyboard','other'] }, mimeType: { type: 'string', enum: ['image/png','image/jpeg','image/webp','image/gif','audio/mpeg','audio/wav','audio/ogg'] }, dataBase64: { type: 'string', minLength: 4, maxLength: 2796204 }, description: { type: 'string', maxLength: 2000 }, tags: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 40 } }, sceneId: { type: 'string' } }, required: ['name','expectedSha256','assetName','category','mimeType','dataBase64'], additionalProperties: false } },
  { name: 'studio_list_assets', description: 'List project asset metadata, content hashes and scene-independent tags without transferring binary payloads.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_read_asset', description: 'Read one asset binary and verify its byte length, MIME metadata and SHA-256 before returning base64.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, assetId: { type: 'string' } }, required: ['name','assetId'], additionalProperties: false } },
  { name: 'studio_set_scene_asset', description: 'Attach or detach an existing project asset from one scene without duplicating its binary payload.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, assetId: { type: 'string' }, attached: { type: 'boolean' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','assetId','attached','expectedSha256'], additionalProperties: false } },
  { name: 'studio_set_character_reference_asset', description: 'Attach or detach an asset from an unlocked Character DNA reference set, incrementing its design revision.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, assetId: { type: 'string' }, attached: { type: 'boolean' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','characterId','assetId','attached','expectedSha256'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Return project settings and counts of scenes, characters and assets without returning full drawing data.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_read_scene', description: 'Read one scene by ID from a project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_read_character', description: 'Read one Character DNA record by ID from a project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name', 'characterId'], additionalProperties: false } },
  { name: 'studio_read_character_pose_library', description: 'Read the bounded, character-specific named pose library without transferring unrelated project data.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_manage_character_pose_library', description: 'Save, delete, apply or blend named poses for one Character DNA. Applying/blending writes a guarded pose keyframe to an instance of that same character.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, action: { type: 'string', enum: ['save','delete','apply','blend'] }, characterId: { type: 'string' }, poseName: { type: 'string', maxLength: 80 }, description: { type: 'string', maxLength: 500 }, poseByBoneId: { type: 'object', maxProperties: 256, additionalProperties: { type: 'number' } }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, fromPoseName: { type: 'string', maxLength: 80 }, toPoseName: { type: 'string', maxLength: 80 }, blend: { type: 'number', minimum: 0, maximum: 1 }, replaceExisting: { type: 'boolean' } }, required: ['name','expectedSha256','action','characterId'], additionalProperties: false } },
  { name: 'studio_read_character_rig', description: 'Read the complete Character DNA rig and, optionally, one scene instance at an exact frame: hierarchy, rest pose, joint limits, attachment points, bone lengths, interpolated pose and instance world-space bone endpoints.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, frame: { type: 'integer', minimum: 1, maximum: 10800 } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_read_character_timeline', description: 'Read every transform and pose keyframe for one character instance in chronological order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' } }, required: ['name','sceneId','instanceId'], additionalProperties: false } },
  { name: 'studio_read_layer_timeline', description: 'Read all drawing-object transform keyframes and raster cel frame exposures for one scene layer in chronological order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' } }, required: ['name','sceneId','layerId'], additionalProperties: false } },
  { name: 'studio_batch_edit_layer_timeline', description: 'Apply a bounded shift, time-scale, copy or delete operation to one drawing-object transform track. Frame ranges are inclusive; collisions require replaceExisting.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, operation: { type: 'string', enum: ['shift','scale','copy','delete'] }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 }, offsetFrames: { type: 'integer', minimum: -10800, maximum: 10800 }, scaleFactor: { type: 'number', minimum: 0.01, maximum: 100 }, targetFrame: { type: 'integer', minimum: 1, maximum: 10800 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','operation','fromFrame','toFrame'], additionalProperties: false } },
  { name: 'studio_evaluate_character_pose', description: 'Evaluate the interpolated skeleton pose at an exact one-based frame, returning named and ID-keyed bone rotations.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, frame: { type: 'integer', minimum: 1, maximum: 10800 } }, required: ['name','sceneId','instanceId','frame'], additionalProperties: false } },
  { name: 'studio_set_character_mouth_keyframes', description: 'Replace the estimated or manually authored viseme timeline for one character instance. Frames are one-based, unique and bounded by the scene duration.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, keyframes: { type: 'array', maxItems: 1000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, viseme: { type: 'string', enum: ['rest','closed','open','wide','round','teeth','fv','tongue'] } }, required: ['id','frame','viseme'], additionalProperties: false } } }, required: ['name','sceneId','instanceId','expectedSha256','keyframes'], additionalProperties: false } },
  { name: 'studio_set_character_face_keyframes', description: 'Replace the bounded facial performance track for one character instance. Supports eye openness, gaze, brows, jaw and smile with one-based unique frames.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64} description: 'Create or replace a skeleton pose keyframe using exact bone names. Ambiguous duplicate names are rejected; use the ID-based pose tool for those rigs.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, poseByBoneName: { type: 'object', maxProperties: 256, additionalProperties: { type: 'number' } }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','poseByBoneName'], additionalProperties: false } },
  { name: 'studio_read_character_mesh', description: 'Read one character weighted mesh and compact skeleton bone catalog with revision, lock state and topology counts.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_create_character_dna', description: 'Create a new editable Character DNA record at revision 1. Requires the latest project SHA-256, a unique character ID and an initially unlocked record.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, character: { type: 'object' } }, required: ['name','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_layout_characters', description: 'Apply a non-destructive layout to 2–8 character instances while preserving all authored animation timing and easing. Supports bottom/center alignment, even horizontal spacing, facing each other and a fixed two-character distance.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, instanceIds: { type: 'array', minItems: 2, maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 } }, operation: { type: 'string', enum: ['align-bottom','align-center-y','space-evenly-x','face-each-other','keep-distance'] }, margin: { type: 'number', minimum: 0, maximum: 100000 }, distance: { type: 'number', minimum: 1, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 } }, required: ['name','sceneId','expectedSha256','instanceIds','operation'], additionalProperties: false } },
  { name: 'studio_prop_interaction', description: 'Author a take, put or snap-hand prop interaction using the evaluated world-space endpoint of a selected character hand bone. Creates bounded object transform keys, preserves unrelated keys and requires explicit replacement for frame collisions.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, instanceId: { type: 'string' }, handBoneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, action: { type: 'string', enum: ['take','put','snap-hand'] }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, targetX: { type: 'number', minimum: -100000, maximum: 100000 }, targetY: { type: 'number', minimum: -100000, maximum: 100000 }, offsetX: { type: 'number', minimum: -10000, maximum: 10000 }, offsetY: { type: 'number', minimum: -10000, maximum: 10000 }, rotationOffset: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','instanceId','handBoneId','expectedSha256','action'], additionalProperties: false } },
  { name: 'studio_add_character_to_scene', description: 'Create a scene instance of an existing Character DNA record with an initial transform keyframe.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, instanceName: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 } }, required: ['name','sceneId','characterId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_remove_character_instance', description: 'Remove exactly one scene instance while preserving the reusable Character DNA record and other instances.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 } }, required: ['name','sceneId','instanceId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_update_character_dna', description: 'Update one unlocked Character DNA record. The server increments its monotonic revision, preserves ID/lock state, revalidates the project and snapshots the previous project revision.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, character: { type: 'object' } }, required: ['name','characterId','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_update_character_mesh', description: 'Atomically replace only the weighted mesh of an unlocked Character DNA record with project SHA-256 and character revision checks.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, expectedCharacterRevision: { type: 'integer', minimum: 1, maximum: 1000000 }, mesh: { type: 'object', properties: { vertices: { type: 'array', maxItems: 20000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, x: { type: 'number', minimum: -100000, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 }, weights: { type: 'object' } }, required: ['id','x','y','weights'], additionalProperties: false } }, polygons: { type: 'array', maxItems: 10000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, vertexIds: { type: 'array', minItems: 3, maxItems: 512, items: { type: 'string', minLength: 1, maxLength: 128 } }, fill: { type: 'string', maxLength: 80 }, stroke: { type: 'string', maxLength: 80 }, strokeWidth: { type: 'number', minimum: 0, maximum: 64 }, layer: { type: 'integer', minimum: 0 } }, required: ['id','vertexIds','fill','stroke','strokeWidth','layer'], additionalProperties: false } } }, required: ['vertices','polygons'], additionalProperties: false } }, required: ['name','characterId','expectedSha256','expectedCharacterRevision','mesh'], additionalProperties: false } },
  { name: 'studio_set_character_lock', description: 'Explicitly lock or unlock a Character DNA record. Requires the current project SHA-256 and expected previous lock state.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, expectedLocked: { type: 'boolean' }, locked: { type: 'boolean' } }, required: ['name','characterId','expectedSha256','expectedLocked','locked'], additionalProperties: false } },
  { name: 'studio_create_layer', description: 'Create a new editable layer inside an existing scene without replacing other layers or objects. Requires the latest project SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerName: { type: 'string', minLength: 1, maxLength: 120 }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerName','expectedSha256'], additionalProperties: false } },
  { name: 'studio_create_drawing_object', description: 'Create an editable vector drawing cel in an unlocked layer. Optional inclusive frameStart/frameEnd bounds make the artwork exist only on the selected timeline exposure; omitted bounds preserve full-scene visibility.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string' }, fill: { type: 'string' }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','kind','x','y','width','height'], additionalProperties: false } },
  { name: 'studio_update_drawing_object', description: 'Apply a minimal geometry/style/exposure patch to one drawing cel without replacing the scene or unrelated objects.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_create_raster_cel', description: 'Create a transparent native RGBA8 cel on one exact scene frame.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},width:{type:'integer',minimum:1,maximum:3840},height:{type:'integer',minimum:1,maximum:2160},data:{type:'string',maxLength:11184812}},required:['name','sceneId','layerId','expectedSha256','frame','width','height'],additionalProperties:false } },
  { name: 'studio_read_raster_cel', description: 'Read one raster cel including canonical base64 RGBA pixels.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'}},required:['name','sceneId','layerId','celId'],additionalProperties:false } },
  { name: 'studio_patch_raster_cel', description: 'Replace a bounded rectangular RGBA pixel region.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},x:{type:'integer',minimum:0},y:{type:'integer',minimum:0},width:{type:'integer',minimum:1},height:{type:'integer',minimum:1},data:{type:'string',maxLength:11184812}},required:['name','sceneId','layerId','celId','expectedSha256','x','y','width','height','data'],additionalProperties:false } },
  { name: 'studio_brush_raster_cel', description: 'Paint or erase a continuous raster brush stroke in cel-local pixel coordinates.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},points:{type:'array',minItems:1,maxItems:4096,items:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false}},size:{type:'integer',minimum:1,maximum:512},color:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:255}},opacity:{type:'number',minimum:0,maximum:1},mode:{type:'string',enum:['paint','erase']}},required:['name','sceneId','layerId','celId','expectedSha256','points','size','color'],additionalProperties:false } },
  { name: 'studio_batch_raster_strokes', description: 'Apply up to 128 ordered paint/erase strokes with tile-local RGBA edits, a shared operation budget and one atomic project revision.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},strokes:{type:'array',minItems:1,maxItems:128,items:{type:'object',properties:{points:{type:'array',minItems:1,maxItems:4096,items:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false}},size:{type:'integer',minimum:1,maximum:512},color:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:255}},opacity:{type:'number',minimum:0,maximum:1},mode:{type:'string',enum:['paint','erase']}},required:['points','size','color'],additionalProperties:false}}},required:['name','sceneId','layerId','celId','expectedSha256','strokes'],additionalProperties:false } },
  { name: 'studio_fill_raster_cel', description: 'Four-connected flood fill with optional per-channel color tolerance.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},x:{type:'integer',minimum:0},y:{type:'integer',minimum:0},color:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:255}},tolerance:{type:'integer',minimum:0,maximum:255}},required:['name','sceneId','layerId','celId','expectedSha256','x','y','color'],additionalProperties:false } },
{ name: 'studio_duplicate_raster_cel', description: 'Duplicate an independent raster cel to another exact frame, preserving its pixel data and source frame.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},sourceFrame:{type:'integer',minimum:1,maximum:10800},targetFrame:{type:'integer',minimum:1,maximum:10800},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},replaceExisting:{type:'boolean'}},required:['name','sceneId','layerId','sourceFrame','targetFrame','expectedSha256'],additionalProperties:false } },
  { name: 'studio_delete_raster_cel', description: 'Delete one raster cel from an unlocked layer.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'}},required:['name','sceneId','layerId','celId','expectedSha256'],additionalProperties:false } },
  { name: 'studio_diff_scene_frames', description: 'Compare two evaluated frames and report changed layers, drawing objects, raster cels, character transforms, named bone poses and camera properties. Read-only and bounded.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 } }, required: ['name','sceneId','fromFrame','toFrame'], additionalProperties: false } },
  { name: 'studio_get_frame', description: 'Render one exact scene frame and return it as a native PNG image with dimensions and hashes. RGBA pixels are opt-in for small frames.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},frame:{type:'integer',minimum:1,maximum:10800},includeRgba:{type:'boolean'}},required:['name','sceneId','frame'],additionalProperties:false } },
  { name: 'studio_get_frames', description: 'Render a bounded frame range as native PNG image blocks. At most 8 frames and 3.5 MiB total PNG data are returned per call.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},fromFrame:{type:'integer',minimum:1,maximum:10800},toFrame:{type:'integer',minimum:1,maximum:10800},step:{type:'integer',minimum:1,maximum:10800}},required:['name','sceneId','fromFrame','toFrame'],additionalProperties:false } },
  { name: 'studio_render_frame_readback', description: 'Legacy alias for one-frame PNG readback; raw RGBA is opt-in and limited to 1 MiB.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},frame:{type:'integer',minimum:1,maximum:10800},includeRgba:{type:'boolean'}},required:['name','sceneId','frame'],additionalProperties:false } },
  { name: 'studio_pixel_diff', description: 'Compare two same-sized RGBA frame buffers and report mismatch pixels/ratio, max channel difference, MAE and per-channel MAE.', inputSchema: { type:'object',properties:{width:{type:'integer',minimum:1,maximum:3840},height:{type:'integer',minimum:1,maximum:2160},expectedRgba:{type:'string',maxLength:11184812},actualRgba:{type:'string',maxLength:11184812}},required:['width','height','expectedRgba','actualRgba'],additionalProperties:false } },
  { name: 'studio_upsert_object_keyframe', description: 'Add or explicitly replace one isolated vector-object keyframe; signed scale values support mirroring.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update the name, visibility, opacity, z-order or lock state of one scene layer. Requires the latest project SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_animate_pose_clip', description: 'Create a bounded, sampled transition between two named poses on a character instance, respecting joint limits and shortest angular paths.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, fromPoseName: { type: 'string', minLength: 1, maxLength: 80 }, toPoseName: { type: 'string', minLength: 1, maxLength: 80 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, sampleCount: { type: 'integer', minimum: 1, maximum: 999 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','characterId','expectedSha256','fromPoseName','toPoseName','startFrame','durationFrames'], additionalProperties: false } },
  { name: 'studio_generate_character_cycle', description: 'Generate bounded, deterministic walk/run/idle transform and optional bone-pose cycles. speed is cycles per second; stride is scene units per cycle. Bone roles are mapped explicitly by ID.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, cycleType: { type: 'string', enum: ['walk','run','idle'] }, speed: { type: 'number', minimum: 0.05, maximum: 8 }, stride: { type: 'number', minimum: 0, maximum: 2000 }, bodyBob: { type: 'number', minimum: 0, maximum: 100 }, armSwing: { type: 'number', minimum: 0, maximum: 120 }, kneeBend: { type: 'number', minimum: 0, maximum: 150 }, sampleCount: { type: 'integer', minimum: 1, maximum: 999 }, boneIds: { type: 'object', properties: { leftHip: { type: 'string' }, rightHip: { type: 'string' }, leftKnee: { type: 'string' }, rightKnee: { type: 'string' }, leftShoulder: { type: 'string' }, rightShoulder: { type: 'string' } }, additionalProperties: false }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','durationFrames','cycleType'], additionalProperties: false } },
  { name: 'studio_animate_path', description: 'Generate bounded character transform keys along a Catmull-Rom scene-space path, optionally orienting to its tangent.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 128, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } }, sampleCount: { type: 'integer', minimum: 1, maximum: 999 }, autoOrient: { type: 'boolean' }, rotation: { type: 'number', minimum: -360, maximum: 360 }, orientationOffset: { type: 'number', minimum: -360, maximum: 360 }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','durationFrames','points'], additionalProperties: false } },
  { name: 'studio_camera_move', description: 'Create a bounded cinematic camera pan, tilt, dolly, roll or 2D orbit. Orbit moves the camera around an explicit scene-space focus point; all modes preserve keys outside the range and require explicit collision replacement.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, moveType: { type: 'string', enum: ['pan','tilt','dolly','roll','orbit'] }, amount: { type: 'number' }, focusX: { type: 'number' }, focusY: { type: 'number' }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','startFrame','endFrame','moveType','amount'], additionalProperties: false } },
  { name: 'studio_camera_shake', description: 'Generate deterministic damped handheld camera shake across a bounded scene frame range. The sampled camera returns to the underlying track at both boundaries and preserves keys outside the range.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 2, maximum: 10800 }, amplitude: { type: 'number', minimum: 0, maximum: 1000 }, rotationAmplitude: { type: 'number', minimum: 0, maximum: 30 }, frequency: { type: 'number', minimum: 0.1, maximum: 30 }, decay: { type: 'number', minimum: 0, maximum: 8 }, sampleCount: { type: 'integer', minimum: 2, maximum: 999 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','startFrame','durationFrames'], additionalProperties: false } },
  { name: 'studio_camera_shot', description: 'Create a cinematic wide, medium, close or insert camera shot that automatically frames one to eight animated character instances across a bounded frame range.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, targetInstanceIds: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'string' } }, shotType: { type: 'string', enum: ['wide','medium','close','insert'] }, padding: { type: 'number', minimum: 0, maximum: 2 }, subjectRadius: { type: 'number', minimum: 5, maximum: 2000 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','startFrame','endFrame','targetInstanceIds'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or explicitly replace one camera keyframe while preserving all other camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one vector object from an unlocked layer without replacing other scene content.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_batch_edit_character_timeline', description: 'Apply a bounded shift, time-scale, copy or delete operation to a character transform track, pose track or both. Frame ranges are inclusive; collisions require replaceExisting.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, track: { type: 'string', enum: ['transform','pose','both'] }, operation: { type: 'string', enum: ['shift','scale','copy','delete'] }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 }, offsetFrames: { type: 'integer', minimum: -10800, maximum: 10800 }, scaleFactor: { type: 'number', minimum: 0.01, maximum: 100 }, targetFrame: { type: 'integer', minimum: 1, maximum: 10800 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','track','operation','fromFrame','toFrame'], additionalProperties: false } },
  { name:'studio_upsert_animation_layer',description:'Create or replace an ordered Override/Additive animation layer with independent transform and pose tracks on a character instance.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},layer:{type:'object',properties:{id:{type:'string',minLength:1,maxLength:128},name:{type:'string',minLength:1,maxLength:120},mode:{type:'string',enum:['override','additive']},weight:{type:'number',minimum:0,maximum:1},enabled:{type:'boolean'},transformKeyframes:{type:'array',maxItems:1000,items:{type:'object'}},poseKeyframes:{type:'array',maxItems:1000,items:{type:'object'}}},required:['id','name','mode','weight','enabled','transformKeyframes','poseKeyframes'],additionalProperties:false},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','layer'],additionalProperties:false}},
  { name:'studio_set_secondary_motion',description:'Replace deterministic breathing, idle or overlap secondary-motion settings on a character instance.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},settings:{type:'array',maxItems:16,items:{type:'object',properties:{type:{type:'string',enum:['breathing','idle','overlap']},amplitude:{type:'number',minimum:0,maximum:20},frequency:{type:'number',minimum:0.000001,maximum:8},phase:{type:'number'},boneIds:{type:'array',maxItems:256,items:{type:'string',minLength:1,maxLength:128}}},required:['type','amplitude','frequency'],additionalProperties:false}}},required:['name','sceneId','instanceId','expectedSha256','settings'],additionalProperties:false}},
  { name:'studio_set_rig_constraints',description:'Replace up to 128 deterministic rig constraints for a character instance. Supports aim/look-at targets, two-bone world-space pins, and parent-bone orientation; constraints are evaluated in frame order after animation layers and secondary motion.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},constraints:{type:'array',maxItems:128,items:{type:'object',properties:{id:{type:'string',minLength:1,maxLength:128},type:{type:'string',enum:['aim','look-at','pin','parent']},boneId:{type:'string'},rootBoneId:{type:'string'},childBoneId:{type:'string'},targetBoneId:{type:'string'},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},targetSpace:{type:'string',enum:['scene','character']},offsetDegrees:{type:'number',minimum:-360,maximum:360},bendDirection:{type:'integer',enum:[-1,1]},weight:{type:'number',minimum:0,maximum:1},enabled:{type:'boolean'},startFrame:{type:'integer',minimum:1,maximum:10800},endFrame:{type:'integer',minimum:1,maximum:10800}},required:['id','type'],additionalProperties:false}}},required:['name','sceneId','instanceId','expectedSha256','constraints'],additionalProperties:false}},
  { name:'studio_set_bezier_curve',description:'Set cubic Bézier easing on a character base or animation-layer transform/pose keyframe.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},track:{type:'string',enum:['transform','pose','layer-transform','layer-pose']},layerId:{type:'string'},keyframeId:{type:'string'},x1:{type:'number',minimum:0,maximum:1},y1:{type:'number',minimum:-10,maximum:10},x2:{type:'number',minimum:0,maximum:1},y2:{type:'number',minimum:-10,maximum:10}},required:['name','sceneId','instanceId','expectedSha256','track','keyframeId','x1','y1','x2','y2'],additionalProperties:false}},
  { name:'studio_solve_character_ik',description:'Solve a two-bone IK chain in character-local rig coordinates at an absolute scene frame and persist the constrained pose keyframe. Returns reachability and endpoint error.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},rootBoneId:{type:'string'},childBoneId:{type:'string'},rootPosition:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},bendDirection:{type:'integer',enum:[-1,1]},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','frame','rootBoneId','childBoneId','rootPosition','target'],additionalProperties:false}},
  { name:'studio_solve_foot_plant',description:'Solve a two-bone leg IK chain in character-local rig coordinates and orient the foot bone horizontally at the supplied planted endpoint. Persists a pose keyframe and returns endpoint error.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},rootBoneId:{type:'string'},childBoneId:{type:'string'},footBoneId:{type:'string'},rootPosition:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},bendDirection:{type:'integer',enum:[-1,1]},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','frame','rootBoneId','childBoneId','footBoneId','rootPosition','target'],additionalProperties:false}},
  { name: 'studio_upsert_character_pose_keyframe', description: 'Create or explicitly replace a character skeleton pose keyframe. Enforces scene duration, bone identity and each bone rotation limit; Character DNA Lock preserves design but does not freeze animation.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, pose: { type: 'object' }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','pose'], additionalProperties: false } },
  { name: 'studio_animate_transform', description: 'Create a deterministic two-key transform block for one character instance. Uses explicit from/to transforms, one-based frames, easing and revision-guarded range replacement.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, from: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 } }, required: ['x','y','rotation','scaleX','scaleY'], additionalProperties: false }, to: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 } }, required: ['x','y','rotation','scaleX','scaleY'], additionalProperties: false }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','durationFrames','from','to'], additionalProperties: false } },
  { name: 'studio_upsert_character_transform_keyframe', description: 'Create or explicitly replace a character instance transform keyframe (position, rotation and scale). Requires the latest project SHA-256 and preserves Character DNA Lock because it changes scene animation, not character design.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number' }, scaleY: { type: 'number' }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','x','y','rotation','scaleX','scaleY'], additionalProperties: false } },
  { name: 'studio_read_project', description: 'Read a project and return its content hash for safe optimistic-concurrency updates.', inputSchema: { type: 'object', properties: { name: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\\.rimanim$' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_list_project_revisions', description: 'List immutable project snapshots created before previous writes and restores.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_restore_project_revision', description: 'Restore a prior project snapshot, requiring the current project SHA to prevent overwriting concurrent edits.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, revisionId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'revisionId', 'expectedSha256'], additionalProperties: false } },
  { name: 'studio_create_scene_template', description: 'Append a validated blank, dialog two-shot, walk-through or room scene scaffold. Optional Character DNA IDs are instantiated with usable starting transforms and camera framing.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, sceneId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' }, template: { type: 'string', enum: ['blank','dialog-two-shot','walk-through','room-preset'] }, sceneName: { type: 'string', minLength: 1, maxLength: 120 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, characterIds: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 } } }, required: ['name','expectedSha256','sceneId','template'], additionalProperties: false } },
  { name: 'studio_create_scene_from_plan', description: 'AI Director: append a validated vector scene with transform keyframes. Requires the latest project SHA-256 and snapshots the project before writing.', inputSchema: { type: 'object', properties: {
    name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    plan: { type: 'object', properties: {
      sceneId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' }, name: { type: 'string', minLength: 1, maxLength: 120 },
      durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, background: { type: 'string', maxLength: 64 },
      camera: { type: 'object', properties: { x: { type: 'number', minimum: -100000, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, keyframes: { type: 'array', maxItems: 1000, items: { type: 'object', properties: { frame: { type: 'integer', minimum: 1 }, x: { type: 'number', minimum: -100000, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear', 'ease-in', 'ease-out', 'ease-in-out'] } }, required: ['frame', 'x', 'y', 'zoom', 'rotation'], additionalProperties: false } } }, required: ['x', 'y', 'zoom', 'rotation'], additionalProperties: false },
      layers: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' },
        opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number' },
        objects: { type: 'array', maxItems: 1000, items: { type: 'object', properties: {
          kind: { type: 'string', enum: ['rect', 'ellipse', 'path'] }, x: { type: 'number' }, y: { type: 'number' },
          width: { type: 'number', minimum: 0 }, height: { type: 'number', minimum: 0 },
          stroke: { type: 'string' }, fill: { type: 'string' }, strokeWidth: { type: 'number', minimum: 0 },
          opacity: { type: 'number', minimum: 0, maximum: 1 },
          points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false } },
          keyframes: { type: 'array', maxItems: 1000, items: { type: 'object', properties: {
            frame: { type: 'integer', minimum: 1 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' },
            scaleX: { type: 'number' }, scaleY: { type: 'number' }, opacity: { type: 'number', minimum: 0, maximum: 1 },
            easing: { type: 'string', enum: ['linear', 'ease-in', 'ease-out', 'ease-in-out'] },
          }, required: ['frame', 'x', 'y'], additionalProperties: false } },
        }, required: ['kind', 'x', 'y', 'width', 'height'], additionalProperties: false } },
      }, required: ['name', 'objects'], additionalProperties: false } },
    }, required: ['sceneId', 'name', 'durationFrames', 'background', 'layers'], additionalProperties: false },
  }, required: ['name', 'expectedSha256', 'plan'], additionalProperties: false } },
  { name: 'studio_render_scene_svg', description: 'Render one vector-only scene frame as deterministic headless SVG. Scenes containing raster cels or character rigs/meshes are explicitly rejected; use PNG readback or MP4 rendering for those scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, frame: { type: 'integer', minimum: 1 } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_render_scene_to_mp4', description: 'Render an inclusive scene frame range headlessly, including procedural skeleton rigs, weighted meshes and the matching WAV audio mix. Source frame numbers remain absolute; every successful render is stored as a versioned take with an immutable artifact and checksum.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 }, timeoutMs: { type: 'integer', minimum: 10000, maximum: 2100000 } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_list_render_takes', description: 'List immutable, versioned MP4 takes for one scene, including frame range, audio inclusion, dimensions, checksum and artifact filename.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'render_job_download', description: 'Download a completed durable Worker MP4 job into the project render output directory. Use this after a previous MCP call timed out or disconnected.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['name', 'sceneId', 'jobId'], additionalProperties: false } },
  { name: 'studio_write_project', description: 'Create or replace a structurally checked .rimanim project. Existing files require the current expectedSha256 returned by studio_read_project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'content'], additionalProperties: false } },
  { name: 'render_queue_list', description: 'List durable render jobs and their persisted lifecycle state.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'render_job_status', description: 'Get status and progress for one render job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_retry', description: 'Retry a failed or recovered render job when all source frames are present.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_cancel', description: 'Cancel and remove a render job. Completed jobs should be downloaded before cancellation.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_worker_health', description: 'Check connectivity and health of the configured FFmpeg render worker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'AI Director: inspect a project scene and create an ordered production plan connected to Character Studio, Scene Studio, Animation, Quality Control and Render. Read-only; never mutates the project.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 124 }, sceneId: { type: 'string', minLength: 1, maxLength: 120 } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a validated QC report into minimal, revision-bound repair proposals. Proposal-only; does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string', minLength: 2, maxLength: 262144 }, sceneRevision: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_analyze_scene_quality', description: 'Render up to 16 evenly spaced frames and produce a revision-bound technical QC report plus authored animation-graph summary, including joint-limit violations. Read-only; bounded to 2,097,152 pixels per sample.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 124 }, sceneId: { type: 'string', minLength: 1, maxLength: 120 }, sampleCount: { type: 'integer', minimum: 2, maximum: 16 } }, required: ['name','sceneId'], additionalProperties: false } }, 
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips with frame duration, loopability and track counts without returning every keyframe.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip in the project motion library. Clip tracks are frame-bounded and reusable across compatible character rigs.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one scene character instance. Supports repeated loopable clips, relative root transforms, bone-pose tracks, conflict detection and explicit range replacement.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, ordered multi-stage AI production task.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered stage.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the running stage.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string', maxLength: 16000 } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a task after a stage failure.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal durable AI production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
  { name: 'distributed_render_enqueue', description: 'Enqueue a render whose immutable PNG frames are already uploaded to the private Supabase render-artifact bucket. Multiple worker replicas can claim and encode it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string', minLength: 1, maxLength: 120 }, sceneId: { type: 'string', minLength: 1, maxLength: 120 }, idempotencyKey: { type: 'string', minLength: 1, maxLength: 120 }, ownerId: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, inputPrefix: { type: 'string', minLength: 1, maxLength: 700 }, outputPrefix: { type: 'string', minLength: 1, maxLength: 700 }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, maxOutputBytes: { type: 'integer', minimum: 1, maximum: 2147483648 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','ownerId','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'distributed_render_status', description: 'Read the durable status, attempts, progress and result of a distributed render job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'distributed_render_cancel', description: 'Cancel a queued or running distributed render; the worker lease is invalidated and the worker stops at its next cancellation check.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
];
tools.push(...AUDIO_MCP_TOOLS);

const READ_ONLY_TOOLS = new Set([
  'studio_capabilities',
  'studio_list_projects',
  'studio_project_summary',
  'studio_read_scene',
  'studio_read_character',
  'studio_read_character_mesh',
  'studio_list_motion_clips',
  'studio_read_project',
  'studio_list_project_revisions',
  'studio_render_scene_svg',
  'studio_list_render_takes',
  'studio_list_assets',
  'studio_read_asset',
  'studio_audio_voiceover_status',
  'studio_audio_read_lipsync',
  'studio_audio_read_timeline',
  'studio_read_raster_cel',
  'studio_render_frame_readback',
  'studio_get_frame',
  'studio_get_frames',
  'studio_diff_scene_frames',
  'studio_pixel_diff',
  'render_queue_list',
  'render_job_status',
  'render_worker_health',
  'studio_task_status',
  'studio_ai_director_plan',
  'studio_quality_repair_plan',
  'studio_analyze_scene_quality',
  'distributed_render_status',
  'studio_read_character_rig',
  'studio_read_character_pose_library',
  'studio_read_character_timeline',
  'studio_read_layer_timeline',
  'studio_evaluate_character_pose',
]);

function isReadOnlyTool(name) {
  return READ_ONLY_TOOLS.has(name);
}

function validateToolInput(value, schema, path = 'arguments') {
  const fail = message => { throw new Error('Invalid ' + path + ': ' + message); };
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('must be an object');
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) fail('missing required property "' + key + '"');
    }
    for (const key of Object.keys(value)) {
      if (!schema.properties?.[key] && schema.additionalProperties === false) fail('unexpected property "' + key + '"');
    }
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) validateToolInput(value[key], childSchema, path + '.' + key);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) fail('must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) fail('must contain at least ' + schema.minItems + ' items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail('must contain at most ' + schema.maxItems + ' items');
    if (schema.items) value.forEach((item, index) => validateToolInput(item, schema.items, path + '[' + index + ']'));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') fail('must be a string');
    if (schema.minLength !== undefined && value.length < schema.minLength) fail('is shorter than ' + schema.minLength + ' characters');
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail('is longer than ' + schema.maxLength + ' characters');
    if (schema.pattern && !(new RegExp(schema.pattern)).test(value)) fail('does not match the required format');
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value)) fail('must be an integer');
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail('must be a finite number');
  } else if (schema.type === 'boolean' && typeof value !== 'boolean') {
    fail('must be a boolean');
  }
  if (schema.enum && !schema.enum.includes(value)) fail('must be one of: ' + schema.enum.join(', '));
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail('must be at least ' + schema.minimum);
    if (schema.maximum !== undefined && value > schema.maximum) fail('must be at most ' + schema.maximum);
  }
}

async function callToolUnlocked(name, args = {}) {
  const definition = tools.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateToolInput(args, definition.inputSchema);
  if (name.startsWith('studio_audio_')) {
    const currentProject = async (_client, _userId, projectName) => {
      const path = safeProjectPath(projectName);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const bytes = await readFile(path);
      return { project: validateProject(JSON.parse(bytes.toString('utf8'))), revision: { sha256: digest(bytes) } };
    };
    const mutateProject = async (_client, _userId, toolArgs, mutate) => {
      const { path, bytes, project } = await readProjectForMutation(toolArgs.name, toolArgs.expectedSha256);
      const result = await mutate(project);
      const saved = await commitProjectMutation(toolArgs.name, bytes, path, validateProject(project));
      return { ...saved, ...(result ?? {}) };
    };
    return dispatchAudioTool(null, null, name, args, { currentProject, mutateProject });
  }
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Local MCP', transport: 'stdio-or-streamable-http', registryVersion: getMcpRegistryVersion(tools, SERVER_VERSION), toolCount: tools.length, tools: tools.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(tools), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','distributed-rendering','audio-mixer','lip-sync'] };
    case 'studio_list_projects':
      return await projectFiles();
    case 'studio_list_assets': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      return { assets: (project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      const asset = (project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { asset };
    }
    case 'studio_register_asset': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      project.assets ??= [];
      if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
      const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, randomUUID());
      if ((project.assets ?? []).some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
      if (args.sceneId) {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        scene.assetIds ??= [];
        if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds.push(asset.id);
      }
      project.assets.push(asset);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
    }
    case 'studio_set_scene_asset': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
      const ids = scene.assetIds ?? [];
      const exists = ids.includes(args.assetId);
      if (args.attached && exists) throw new Error('Asset is already attached to this scene');
      if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
      if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
      scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, assetId: args.assetId, attached: args.attached };
    }

    case 'studio_set_character_reference_asset': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      if (character.locked) throw new Error('Character is locked; unlock it before changing reference assets');
      if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
      const refs = character.referenceAssetIds ?? [];
      const exists = refs.includes(args.assetId);
      if (args.attached && exists) throw new Error('Asset is already attached to this Character DNA');
      if (!args.attached && !exists) throw new Error('Asset is not attached to this Character DNA');
      character.referenceAssetIds = args.attached ? [...refs, args.assetId] : refs.filter(id => id !== args.assetId);
      character.revision = (character.revision ?? 1) + 1;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), character };
    }
    case 'studio_project_summary': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion,
        settings: project.settings, scenes: project.scenes.length, characters: project.characters.length,
        assets: Array.isArray(project.assets) ? project.assets.length : 0 };
    }
    case 'studio_read_scene': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      const scene = project.scenes.find(item => item?.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return scene;
    }
    case 'studio_read_character': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      const character = project.characters.find(item => item?.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return character;
    }
    case 'studio_read_character_pose_library': {
      const path = safeProjectPath(args.name), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      return readCharacterPoseLibrary(project, args.characterId);
    }
    case 'studio_read_character_rig': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),character=project.characters.find(item=>item.id===args.characterId);
      if(!character)throw new Error('Character DNA not found');if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const hasScene=typeof args.sceneId==='string',hasInstance=typeof args.instanceId==='string';
      if(hasScene!==hasInstance)throw new Error('sceneId and instanceId must be supplied together');
      let instance=null,poseByBoneId=null,instanceTransform=null,instanceFallback=null,frame=args.frame??1;
      if(hasScene){
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        if(instance.characterId!==character.id)throw new Error('Character instance does not reference the requested Character DNA');
        if(!Number.isInteger(frame)||frame<1||frame>scene.durationFrames)throw new Error('Rig readback frame must be inside the scene duration');
        instanceFallback={x:project.settings.width*(0.32+scene.characters.indexOf(instance)*0.24),y:project.settings.height*0.72,rotation:0,scaleX:1,scaleY:1};
        const evaluated=evaluateCharacterPoseAtFrame(character,instance,frame,scene.durationFrames,project.settings.fps??24,instanceFallback);poseByBoneId=evaluated.poseByBoneId;instanceTransform=evaluated.instanceTransform;
      } else if(args.frame!==undefined) throw new Error('frame requires sceneId and instanceId');
      const rig=buildCharacterRigReadback(character,{instance,instanceTransform,poseByBoneId,frame,instanceFallback:instanceFallback??{x:project.settings.width/2,y:project.settings.height/2,rotation:0,scaleX:1,scaleY:1}});
      return { characterId:character.id,characterName:character.name,characterRevision:character.revision??1,locked:character.locked,...rig };
    }
    case 'studio_read_character_timeline': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),mouthKeyframes:[...(instance.mouthKeyframes??[])].sort((a,b)=>a.frame-b.frame),faceKeyframes:[...(instance.faceKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length,mouthKeyCount:(instance.mouthKeyframes??[]).length,faceKeyCount:(instance.faceKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const path = safeProjectPath(args.name), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8'))), scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const instanceFallback={x:project.settings.width*(0.32+scene.characters.indexOf(instance)*0.24),y:project.settings.height*0.72,rotation:0,scaleX:1,scaleY:1};
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,project.settings.fps??24,instanceFallback);
      const rig=buildCharacterRigReadback(character,{instance,instanceTransform:evaluated.instanceTransform,poseByBoneId:evaluated.poseByBoneId,frame:args.frame,instanceFallback});
      const worldPoseByBoneId=Object.fromEntries(rig.bones.map(bone=>{const world=rig.worldSpace?.currentBones?.[bone.id];return[bone.id,world?{...world,length:bone.effectiveLength}:null];}));
      const bones=rig.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation,world:worldPoseByBoneId[bone.id]}));
      return {...evaluated,instanceTransform:evaluated.instanceTransform,worldPoseByBoneId,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const bytes = await readFile(path);
      const project = validateProject(JSON.parse(bytes.toString('utf8')));
      const character = project.characters.find(item => item?.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: digest(bytes), characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const inputCharacter = args.character;
      if (!inputCharacter || typeof inputCharacter !== 'object' || Array.isArray(inputCharacter) || typeof inputCharacter.id !== 'string') throw new Error('Character DNA must be a complete object with a string ID');
      const character = { ...inputCharacter, revision: 1 };
      if (character.locked !== false) throw new Error('New Character DNA must start unlocked; use studio_set_character_lock after creation if the design is ready');
      if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
      if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists in this project');
      project.characters.push(character);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), character };
    }
    case 'studio_layout_characters': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = layoutSceneCharacters(project, args, randomUUID);
      const validated = validateProject(result.project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: result.sceneId, operation: result.operation,
        changedInstances: result.changedInstances, changes: result.changes };
    }
    case 'studio_prop_interaction': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const result = applyPropInteraction(project, args, randomUUID, (character, instance, frame, handBoneId) => {
        const instanceIndex=scene.characters.indexOf(instance),instanceFallback={x:project.settings.width*(0.32+instanceIndex*0.24),y:project.settings.height*0.72,rotation:0,scaleX:1,scaleY:1};
        const evaluated = evaluateCharacterPoseAtFrame(character, instance, frame, scene.durationFrames, project.settings.fps, instanceFallback);
        const rig = buildCharacterRigReadback(character, {
          poseByBoneId: evaluated.poseByBoneId, instance, frame, instanceFallback: evaluated.instanceTransform
        });
        const bone = rig.worldSpace?.currentBones?.[handBoneId];
        if (!bone) throw new Error('Hand bone has no evaluated world-space endpoint at the requested frame');
        return { x: bone.end.x, y: bone.end.y, rotation: bone.worldAngle };
      });
      const validated = validateProject(result.project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: result.sceneId, layerId: result.layerId, objectId: result.objectId,
        instanceId: result.instanceId, handBoneId: result.handBoneId, action: result.action,
        keyframes: result.keyframes, contactPoints: result.contactPoints, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_add_character_to_scene': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const instances = scene.characters ?? [];
      if (instances.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
      const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
      if (!instanceName || instanceName.length > 120) throw new Error('Character instance name must contain 1 to 120 characters');
      const instance = {
        id: randomUUID(),
        characterId: character.id,
        name: instanceName,
        keyframes: [{
          id: randomUUID(),
          frame: 1,
          x: finiteNumber(args.x ?? project.settings.width / 2, 'Character instance x', -100000, 100000),
          y: finiteNumber(args.y ?? project.settings.height / 2, 'Character instance y', -100000, 100000),
          rotation: finiteNumber(args.rotation ?? 0, 'Character instance rotation', -360000, 360000),
          scaleX: finiteNumber(args.scaleX ?? 1, 'Character instance scaleX', 0.01, 100),
          scaleY: finiteNumber(args.scaleY ?? 1, 'Character instance scaleY', 0.01, 100),
        }],
        poseKeyframes: [],
      };
      scene.characters = [...instances, instance];
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, instance };
    }
    case 'studio_remove_character_instance': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const index = scene.characters.findIndex(item => item.id === args.instanceId);
      if (index < 0) throw new Error('Character instance not found in the target scene');
      const [removed] = scene.characters.splice(index, 1);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, removedInstanceId: removed.id, characterId: removed.characterId };
    }
    case 'studio_update_character_mesh': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
      const currentRevision = character.revision ?? 1;
      if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
      if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
      if (Buffer.byteLength(JSON.stringify(args.mesh), 'utf8') > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
      character.mesh = structuredClone(args.mesh);
      character.revision = currentRevision + 1;
      const validated = validateProject(project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
    }
    case 'studio_update_character_dna': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const index = project.characters.findIndex(item => item.id === args.characterId);
      if (index < 0) throw new Error('Character DNA not found');
      const current = project.characters[index];
      if (current.locked) throw new Error('Character is locked; explicitly unlock it with studio_set_character_lock before editing DNA');
      if (!args.character || typeof args.character !== 'object' || Array.isArray(args.character)
        || args.character.id !== current.id || args.character.locked !== current.locked) {
        throw new Error('Replacement Character DNA must preserve the character ID and current lock state');
      }
      const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
      project.characters[index] = updatedCharacter;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), character: updatedCharacter };
    }
    case 'studio_set_character_lock': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry with the current SHA-256 and expectedLocked value');
      if (character.locked === args.locked) return { name: args.name, characterId: character.id, locked: character.locked, sha256: args.expectedSha256, unchanged: true };
      character.locked = args.locked;
      return await commitProjectMutation(args.name, bytes, path, validateProject(project));
    }
    case 'studio_create_layer': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
      const layerName = args.layerName.trim();
      if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('A layer with this name already exists in the scene');
      const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
      const layer = { id: randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
      scene.layers.push(layer);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layer };
    }
    case 'studio_create_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
      if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match the exact project canvas dimensions');
      if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
      const cel=createRasterCel({id:randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
      layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);
      const result=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...result,sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
    }
    case 'studio_read_raster_cel': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
      const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
      layer.rasterCels[index]=next;const result=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...result,sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
    }
    case 'studio_duplicate_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
      if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
      const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
      const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
      if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
      const cel=duplicateRasterCel(source,{id:randomUUID(),frame:args.targetFrame});
      if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
      layer.rasterCels.sort((a,b)=>a.frame-b.frame);
      const result=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...result,sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
    }
    case 'studio_delete_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');layer.rasterCels.splice(index,1);
      return {...(await commitProjectMutation(args.name,bytes,path,validateProject(project))),sceneId:scene.id,layerId:layer.id,deletedCelId:args.celId};
    }
    case 'studio_diff_scene_frames': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return diffSceneFrames(project, scene, args.fromFrame, args.toFrame);
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBytes=Buffer.from(rendered.rgba,'base64');
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.length>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:digest(rgbaBytes),pngSha256:digest(rendered.png)};
      if(args.includeRgba===true){if(rgbaBytes.length>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:digest(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_drawing_object': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const objectCount = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
      if (objectCount >= 5000 || layer.objects.length >= 1000) throw new Error('Scene/layer drawing-object limit reached');
      const x = finiteNumber(args.x, 'Object x');
      const y = finiteNumber(args.y, 'Object y');
      const width = finiteNumber(args.width, 'Object width', 0, 100000);
      const height = finiteNumber(args.height, 'Object height', 0, 100000);
      const stroke = safeSvgColor(args.stroke ?? '#222222', 'Object stroke');
      const fill = safeSvgColor(args.fill ?? 'transparent', 'Object fill');
      const strokeWidth = finiteNumber(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000);
      const opacity = finiteNumber(args.opacity ?? 1, 'Object opacity', 0, 1);
      if (args.kind === 'path') {
        if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
        for (const point of args.points) { finiteNumber(point.x, 'Path point x'); finiteNumber(point.y, 'Path point y'); }
      } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
      if (args.kind === 'image') {
        if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
        const asset = project.assets?.find(candidate => candidate.id === args.assetId);
        if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
      } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
      const frameStart = args.frameStart === undefined ? undefined : finiteNumber(args.frameStart, 'Object frameStart', 1, scene.durationFrames);
      const frameEnd = args.frameEnd === undefined ? undefined : finiteNumber(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames);
      if (frameStart !== undefined && frameEnd !== undefined && frameStart > frameEnd) throw new Error('Object frameStart must not exceed frameEnd');
      const object = { id: randomUUID(), kind: args.kind, x, y, width, height, stroke, fill, strokeWidth, opacity,
        ...(frameStart !== undefined ? { frameStart } : {}), ...(frameEnd !== undefined ? { frameEnd } : {}),
        ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}),
        ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
      layer.objects.push(object);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, object };
    }
    case 'studio_update_drawing_object': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const object = layer.objects.find(item => item.id === args.objectId);
      if (!object) throw new Error('Drawing object not found in the target layer');
      const patch = args.patch;
      const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch must contain only supported geometry/style fields');
      const next = { ...object };
      for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
        const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
        next[key] = finiteNumber(patch[key], 'Object ' + key, limits[0], limits[1]);
      }
      if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
      if (patch.stroke !== undefined) next.stroke = safeSvgColor(patch.stroke, 'Object stroke');
      if (patch.fill !== undefined) next.fill = safeSvgColor(patch.fill, 'Object fill');
      if (patch.points !== undefined) {
        if (object.kind !== 'path') throw new Error('Only path objects may update points');
        if (!Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
        next.points = patch.points.map(point => ({ x: finiteNumber(point.x, 'Path point x'), y: finiteNumber(point.y, 'Path point y') }));
      }
      const index = layer.objects.findIndex(item => item.id === object.id);
      layer.objects[index] = next;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, object: next };
    }
    case 'studio_upsert_object_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Object keyframe frame exceeds the scene duration');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const object = layer.objects.find(item => item.id === args.objectId);
      if (!object) throw new Error('Drawing object not found in the target layer');
      const keyframes = object.keyframes ?? [];
      if (keyframes.length > 1000 || (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame))) throw new Error('Object keyframes exceed the 1,000-entry limit');
      if (new Set(keyframes.map(key => key.frame)).size !== keyframes.length) throw new Error('Existing object keyframes contain duplicate frame positions');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('An object keyframe already exists at this frame; set replaceExisting=true to replace it');
      const values = {
        x: finiteNumber(args.x, 'Keyframe x', -100000, 100000),
        y: finiteNumber(args.y, 'Keyframe y', -100000, 100000),
        rotation: finiteNumber(args.rotation, 'Keyframe rotation', -360000, 360000),
        scaleX: finiteNumber(args.scaleX, 'Keyframe scaleX', -100, 100),
        scaleY: finiteNumber(args.scaleY, 'Keyframe scaleY', -100, 100),
        opacity: finiteNumber(args.opacity, 'Keyframe opacity', 0, 1),
      };
      if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const keyframe = { id: previous?.id ?? randomUUID(), frame: args.frame, ...values,
        ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
      object.keyframes = [...keyframes.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
    }
    case 'studio_update_layer': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      const patch = args.patch;
      const allowed = new Set(['name','visible','locked','opacity','zIndex']);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch must contain supported layer metadata only');
      if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing its metadata');
      const next = { ...layer };
      if (patch.name !== undefined) {
        const name = patch.name.trim();
        if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty');
        next.name = name;
      }
      if (patch.visible !== undefined) next.visible = patch.visible;
      if (patch.locked !== undefined) next.locked = patch.locked;
      if (patch.opacity !== undefined) next.opacity = finiteNumber(patch.opacity, 'Layer opacity', 0, 1);
      if (patch.zIndex !== undefined) next.zIndex = finiteNumber(patch.zIndex, 'Layer zIndex', -100000, 100000);
      scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layer: next };
    }
    case 'studio_camera_move': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraMoveOnProject(project, args.sceneId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, moveType: result.moveType, amount: result.amount,
        startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes,
        from: result.from, to: result.to, replacedKeyframes: result.replacedKeyframes };
    }

    case 'studio_camera_shake': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraShakeOnProject(project, args.sceneId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, startFrame: result.startFrame, endFrame: result.endFrame,
        durationFrames: result.durationFrames, amplitude: result.amplitude, rotationAmplitude: result.rotationAmplitude,
        frequency: result.frequency, decay: result.decay, sampleCount: result.sampleCount,
        keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }

    case 'studio_camera_shot': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraShotOnProject(project, args.sceneId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, shotType: result.shotType, targetInstanceIds: result.targetInstanceIds,
        startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes,
        startFraming: result.startFraming, endFraming: result.endFraming, replacedKeyframes: result.replacedKeyframes };
    }

    case 'studio_camera_follow': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_upsert_camera_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Camera keyframe frame exceeds the scene duration');
      const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
      const keyframes = camera.keyframes ?? [];
      if (keyframes.length > 1000 || (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame))) throw new Error('Camera keyframes exceed the 1,000-entry limit');
      if (new Set(keyframes.map(key => key.frame)).size !== keyframes.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('A camera keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const keyframe = {
        id: previous?.id ?? randomUUID(), frame: args.frame,
        x: finiteNumber(args.x, 'Camera x', -100000, 100000),
        y: finiteNumber(args.y, 'Camera y', -100000, 100000),
        zoom: finiteNumber(args.zoom, 'Camera zoom', 0.1, 8),
        rotation: finiteNumber(args.rotation, 'Camera rotation', -360, 360),
        ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}),
      };
      scene.camera = { ...camera, keyframes: [...keyframes.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, keyframe };
    }
    case 'studio_delete_drawing_object': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const index = layer.objects.findIndex(item => item.id === args.objectId);
      if (index < 0) throw new Error('Drawing object not found in the target layer');
      const [deleted] = layer.objects.splice(index, 1);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
    }
    case 'studio_manage_character_pose_library': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = manageCharacterPoseLibrary(project, args, () => randomUUID());
      const saved = await commitProjectMutation(args.name, bytes, path, validateProject(result.project));
      return { ...saved, ...result.result };
    }
    case 'studio_set_character_mouth_keyframes': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Scene character instance not found');
      if(!Array.isArray(args.keyframes)||args.keyframes.length>1000)throw new Error('Mouth keyframes must be an array of at most 1,000 entries');
      if(args.keyframes.some(key=>!Number.isInteger(key.frame)||key.frame<1||key.frame>scene.durationFrames))throw new Error('Mouth keyframe frame must be inside the scene duration');
      instance.mouthKeyframes=[...args.keyframes].sort((a,b)=>a.frame-b.frame);
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...saved,sceneId:scene.id,instanceId:instance.id,mouthKeyframes:instance.mouthKeyframes,mouthKeyCount:instance.mouthKeyframes.length};
    }
    case 'studio_set_character_face_keyframes': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Scene character instance not found');
      if(!Array.isArray(args.keyframes)||args.keyframes.length>1000)throw new Error('Face keyframes must be an array of at most 1,000 entries');
      if(args.keyframes.some(key=>!Number.isInteger(key.frame)||key.frame<1||key.frame>scene.durationFrames))throw new Error('Face keyframe frame must be inside the scene duration');
      instance.faceKeyframes=[...args.keyframes].sort((a,b)=>a.frame-b.frame);
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...saved,sceneId:scene.id,instanceId:instance.id,faceKeyframes:instance.faceKeyframes,faceKeyCount:instance.faceKeyframes.length};
    }
    case 'studio_set_character_pose_by_name': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');if(args.frame>scene.durationFrames)throw new Error('Pose keyframe frame exceeds the scene duration');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Scene character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character DNA has no skeleton rig');
      if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
      const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
      const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Pose rotation for '+bone.name+' must be within ['+bone.minRotation+', '+bone.maxRotation+'] degrees');pose[bone.id]=angle;}
      const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Character pose keyframes exceed the 1,000-entry limit');
      if(index>=0&&args.replaceExisting!==true)throw new Error('A pose keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
      if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,instanceId:instance.id,keyframe};
    }
    case 'studio_batch_edit_character_timeline': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
      for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,instanceId:instance.id,trackResults};
    }
    case 'studio_batch_edit_layer_timeline': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      if(layer.locked)throw new Error('Target layer is locked');
      const object=layer.objects.find(item=>item.id===args.objectId);if(!object)throw new Error('Drawing object not found in the target layer');
      const edit=applyTimelineRangeEdit(object.keyframes??[],args,scene.durationFrames,()=>randomUUID());object.keyframes=edit.keys;
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,layerId:layer.id,objectId:object.id,trackResult:edit};
    }
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_rig_constraints':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
      let result={};
      if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;result={layer:args.layer,layerCount:layers.length};}
      else if(args.settings){instance.secondaryMotion=args.settings;result={secondaryMotion:args.settings};}
      else if(args.constraints){validateRigConstraints(character.skeleton,args.constraints);for(const constraint of args.constraints)if((constraint.startFrame??1)>scene.durationFrames||(constraint.endFrame??scene.durationFrames)>scene.durationFrames)throw new Error('Constraint range exceeds scene duration');instance.constraints=args.constraints;result={constraints:instance.constraints,constraintCount:instance.constraints.length};}
      else if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found in selected track');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;result={keyframe:key};}
      else {if(!character.skeleton)throw new Error('Character DNA has no skeleton');const rig=getProportionAdjustedRig(character);const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires a direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);result={keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};}
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,instanceId:instance.id,...result};
    }
    case 'studio_upsert_character_pose_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Pose keyframe frame exceeds the scene duration');
      const instance = scene.characters.find(item => item.id === args.instanceId);
      if (!instance) throw new Error('Scene character instance not found');
      const character = project.characters.find(item => item.id === instance.characterId);
      if (!character) throw new Error('Character DNA referenced by the scene is missing');
      if (!character.skeleton) throw new Error('Character DNA has no skeleton rig');
      if (!args.pose || typeof args.pose !== 'object' || Array.isArray(args.pose)) throw new Error('Pose must be an object keyed by bone IDs');
      const entries = Object.entries(args.pose);
      if (entries.length > 256) throw new Error('Pose exceeds the 256-bone rotation limit');
      const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
      for (const [boneId, angle] of entries) {
        const bone = bones.get(boneId);
        if (!bone) throw new Error('Pose references an unknown skeleton bone: ' + boneId);
        if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) {
          throw new Error('Pose rotation for bone ' + boneId + ' must be within [' + bone.minRotation + ', ' + bone.maxRotation + '] degrees');
        }
      }
      const keyframes = instance.poseKeyframes ?? [];
      if (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame)) throw new Error('Character pose keyframes exceed the 1,000-entry limit');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('A pose keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const next = {
        id: previous?.id ?? randomUUID(),
        frame: args.frame,
        pose: Object.fromEntries(entries),
        ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}),
      };
      if (existingIndex >= 0) keyframes[existingIndex] = next;
      else keyframes.push(next);
      instance.poseKeyframes = keyframes.sort((a, b) => a.frame - b.frame);
      const validated = validateProject(project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: scene.id, instanceId: instance.id, keyframe: next };
    }
    case 'studio_animate_transform': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_generate_character_cycle': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = generateCharacterCycleOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, cycleType: result.cycleType,
        startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames,
        speed: result.speed, stride: result.stride, sampleCount: result.sampleCount, keyframes: result.keyframes,
        poseKeyframes: result.poseKeyframes, replacedTransformKeyframes: result.replacedTransformKeyframes,
        replacedPoseKeyframes: result.replacedPoseKeyframes };
    }
    case 'studio_animate_path': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = animatePathOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame,
        durationFrames: result.durationFrames, sampleCount: result.sampleCount, interpolation: result.interpolation,
        autoOrient: result.autoOrient, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_upsert_character_transform_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Character transform keyframe frame exceeds the scene duration');
      const instance = scene.characters.find(item => item.id === args.instanceId);
      if (!instance) throw new Error('Scene character instance not found');
      if (!project.characters.some(character => character.id === instance.characterId)) throw new Error('Character DNA referenced by the scene is missing');
      const keyframes = instance.keyframes ?? [];
      if (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame)) throw new Error('Character transform keyframes exceed the 1,000-entry limit');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('A character transform keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const next = {
        id: previous?.id ?? randomUUID(),
        frame: args.frame,
        x: finiteNumber(args.x, 'Character transform x'),
        y: finiteNumber(args.y, 'Character transform y'),
        rotation: finiteNumber(args.rotation, 'Character transform rotation', -360000, 360000),
        scaleX: finiteNumber(args.scaleX, 'Character transform scaleX', -100, 100),
        scaleY: finiteNumber(args.scaleY, 'Character transform scaleY', -100, 100),
      };
      if (existingIndex >= 0) keyframes[existingIndex] = next;
      else keyframes.push(next);
      instance.keyframes = keyframes.sort((a, b) => a.frame - b.frame);
      const validated = validateProject(project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: scene.id, instanceId: instance.id, keyframe: next };
    }
    case 'studio_read_project': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Project entry must be a regular file');
      if (info.size > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 64 MiB MCP read limit');
      const file = await readFile(path);
      if (file.length > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 64 MiB MCP read limit');
      const project = validateProject(JSON.parse(file.toString('utf8')));
      return { name: args.name, project, sha256: digest(file) };
    }
    case 'studio_create_scene_template': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = createSceneTemplate(project, args, randomUUID);
      const validated = validateProject(result.project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, scene: { id: result.scene.id, name: result.scene.name, durationFrames: result.scene.durationFrames,
        template: result.template, layers: result.layerCount, objects: result.objectCount,
        characterInstances: result.createdCharacterInstances } };
    }
    case 'studio_create_scene_from_plan': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = validateDirectorScenePlan(args.plan, project);
      project.scenes.push(scene);
      const saved = await commitProjectMutation(args.name, bytes, path, project);
      return { ...saved, scene: { id: scene.id, name: scene.name, durationFrames: scene.durationFrames, layers: scene.layers.length, objects: scene.layers.reduce((sum, layer) => sum + layer.objects.length, 0) } };
    }
    case 'studio_render_scene_svg': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const rendered = renderSceneFrameSvg(project, scene, args.frame ?? 1);
      return { sceneId: scene.id, sceneName: scene.name, fps: project.settings.fps, ...rendered };
    }
    case 'studio_render_scene_to_mp4': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const fromFrame = args.fromFrame ?? 1, toFrame = args.toFrame ?? scene.durationFrames;
      if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 1 || toFrame < fromFrame || toFrame > scene.durationFrames) throw new Error('Render frame range must be an inclusive interval inside the scene duration');
      return await renderSceneToWorker(project, scene, args.name, args.timeoutMs, fromFrame, toFrame);
    }
    case 'studio_list_render_takes': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      if (!project.scenes.some(scene => scene.id === args.sceneId)) throw new Error('Scene not found');
      return { name: args.name, ...await readRenderTakeManifest(args.name, args.sceneId) };
    }
    case 'render_job_download': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      if (!project.scenes.some(scene => scene.id === args.sceneId)) throw new Error('Scene not found in the selected project');
      const output = await downloadWorkerJobOutput(args.jobId, args.name, args.sceneId);
      await workerRequest('/v1/jobs/' + safeJobId(args.jobId), { method: 'DELETE' }).catch(() => {});
      return output;
    }
    case 'studio_write_project': {
      const path = safeProjectPath(args.name);
      const content = Buffer.from(args.content ?? '', 'utf8');
      if (content.length > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 64 MiB MCP write limit');
      const project = validateProject(JSON.parse(content.toString('utf8')));
      const entryInfo = await lstat(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (entryInfo && (!entryInfo.isFile() || entryInfo.isSymbolicLink())) throw new Error('Project entry must be a regular file');
      if (entryInfo && entryInfo.size > MAX_PROJECT_BYTES) throw new Error('Existing project exceeds the 64 MiB limit');
      const existing = entryInfo ? await readFile(path) : null;
      if (existing && (!args.expectedSha256 || digest(existing) !== args.expectedSha256)) {
        throw new Error('Project changed since it was read; fetch it again and retry with the new expectedSha256');
      }
      if (existing) {
        const previousProject = validateProject(JSON.parse(existing.toString('utf8')));
        const nextCharacters = new Map(project.characters.map(character => [character.id, character]));
        for (const previousCharacter of previousProject.characters) {
          if (!previousCharacter.locked) continue;
          const nextCharacter = nextCharacters.get(previousCharacter.id);
          if (!nextCharacter || !isDeepStrictEqual(previousCharacter, nextCharacter)) {
            throw new Error('Project write cannot alter or remove locked Character DNA; use studio_set_character_lock first');
          }
        }
      }
      if (!existing && args.expectedSha256) throw new Error('Project does not exist; omit expectedSha256 to create it');
      if (existing) await snapshotProject(args.name, existing);
      const serialized = Buffer.from(JSON.stringify(project, null, 2));
      await saveAtomic(path, serialized);
      return { name: args.name, sha256: digest(serialized), bytes: serialized.length, snapshotCreated: Boolean(existing) };
    }
    case 'studio_list_project_revisions': {
      const directory = await historyDirectory(args.name);
      const entries = await readdir(directory, { withFileTypes: true });
      const revisions = [];
      for (const entry of entries) {
        if (!entry.isFile() || !/^[0-9a-f-]{36}\.rimanim$/i.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) continue;
        const bytes = await readFile(path);
        revisions.push({ revisionId: entry.name.slice(0, -8), sha256: digest(bytes), bytes: info.size, createdAt: info.mtime.toISOString() });
      }
      revisions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { name: args.name, revisions };
    }
    case 'studio_restore_project_revision': {
      const path = safeProjectPath(args.name);
      if (typeof args.revisionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.revisionId)) {
        throw new Error('Invalid project revision ID');
      }
      const currentInfo = await lstat(path);
      if (!currentInfo.isFile() || currentInfo.isSymbolicLink() || currentInfo.size > MAX_PROJECT_BYTES) throw new Error('Current project is not a permitted regular file');
      const current = await readFile(path);
      if (digest(current) !== args.expectedSha256) throw new Error('Current project changed; read it again before restoring a revision');
      const directory = await historyDirectory(args.name);
      const revisionPath = join(directory, args.revisionId + '.rimanim');
      const revisionInfo = await lstat(revisionPath);
      if (!revisionInfo.isFile() || revisionInfo.isSymbolicLink() || revisionInfo.size > MAX_PROJECT_BYTES) throw new Error('Revision is not a permitted regular file');
      const revision = await readFile(revisionPath);
      const project = validateProject(JSON.parse(revision.toString('utf8')));
      await snapshotProject(args.name, current);
      const serialized = Buffer.from(JSON.stringify(project, null, 2));
      await saveAtomic(path, serialized);
      return { name: args.name, restoredRevisionId: args.revisionId, sha256: digest(serialized), bytes: serialized.length };
    }
    case 'render_queue_list': {
      const queue = await workerRequest('/v1/jobs');
      return {
        ...queue,
        jobs: (queue.jobs ?? []).map(job => ({
          ...job,
          downloadUrl: job.downloadUrl ? new URL(job.downloadUrl, workerUrl).toString() : null,
          downloadRequiresBearerToken: true,
        })),
      };
    }
    case 'render_job_status': {
      const job = await workerRequest('/v1/jobs/' + safeJobId(args.jobId));
      return {
        ...job,
        downloadUrl: job.downloadUrl ? new URL(job.downloadUrl, workerUrl).toString() : null,
        downloadRequiresBearerToken: true,
      };
    }
    case 'render_job_retry':
      return await workerRequest('/v1/jobs/' + safeJobId(args.jobId) + '/retry', { method: 'POST' });
    case 'render_job_cancel':
      return await workerRequest('/v1/jobs/' + safeJobId(args.jobId), { method: 'DELETE' });
    case 'render_worker_health': {
      if (!workerUrl) throw new Error('RIM_RENDER_WORKER_URL is not configured');
      const response = await fetch(workerUrl + '/healthz', { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Render worker health check failed: HTTP ' + response.status);
      return await response.json();
    }
    case 'studio_ai_director_plan': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      return buildDirectorPlan(project, args.sceneId);
    }
    case 'studio_analyze_scene_quality': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const bytes = await readFile(path);
      const project = validateProject(JSON.parse(bytes.toString('utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return buildSceneReviewPack({
        project, scene, sceneId: scene.id, sceneRevision: digest(bytes), sampleCount: args.sampleCount ?? 8,
        renderFrame: frame => renderSceneFramePng(project, scene, frame),
      });
    }
    case 'studio_quality_repair_plan': {
      if (Buffer.byteLength(args.reportJson, 'utf8') > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      if (!/^[0-9a-f]{64}$/.test(args.sceneRevision)) throw new Error('sceneRevision must be a SHA-256 hex digest');
      if (report.sceneRevision !== args.sceneRevision) throw new Error('QC report revision does not match sceneRevision');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      return (project.motionLibrary ?? []).map(clip => ({
        id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames,
        loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length,
        poseKeyframeCount: clip.poseKeyframes.length,
      }));
    }
    case 'studio_save_motion_clip': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const validated = validateProject(saveMotionClip(project, args.clip));
      const clip = validated.motionLibrary.find(item => item.id === args.clip.id);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), clip };
    }
    case 'studio_apply_motion_clip': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const updated = applyMotionClipToProject(project, args.sceneId, args.instanceId, args.clipId, args.startFrame, {
        loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true,
      });
      const validated = validateProject(updated);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const updated = deleteMotionClip(project, args.clipId);
      const validated = validateProject(updated);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await taskStore.create({ projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await taskStore.get(args.taskId);
    case 'studio_task_start_stage':
      return await taskStore.startStage(args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await taskStore.completeStage(args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await taskStore.failStage(args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await taskStore.cancel(args.taskId, args.expectedRevision);
    case 'distributed_render_enqueue': {
      const allowedOwnerId = process.env.RIM_MCP_CLOUD_OWNER_ID;
      if (!allowedOwnerId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(allowedOwnerId) || args.ownerId !== allowedOwnerId) throw new Error('ownerId must match the valid RIM_MCP_CLOUD_OWNER_ID bound to this MCP instance');
      const safeSegment = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(value) && !value.includes('..');
      const expectedPrefix = args.ownerId + '/' + args.projectId + '/' + args.sceneId + '/';
      if (!safeSegment(args.projectId) || !safeSegment(args.sceneId) || !args.inputPrefix.startsWith(expectedPrefix) || !args.outputPrefix.startsWith(expectedPrefix)) throw new Error('Render prefixes must belong to the configured owner, project and scene');
      const payload = { ownerId: args.ownerId, inputPrefix: args.inputPrefix, outputPrefix: args.outputPrefix, width: args.width, height: args.height, fps: args.fps, frameCount: args.frameCount };
      if (args.maxOutputBytes !== undefined) payload.maxOutputBytes = args.maxOutputBytes;
      return await getDistributedQueue().enqueue({ projectId: args.projectId, sceneId: args.sceneId, idempotencyKey: args.ownerId + ':' + args.idempotencyKey, payload, priority: args.priority ?? 0, maxAttempts: args.maxAttempts ?? 3 });
    }
    case 'distributed_render_status': {
      const allowedOwnerId = process.env.RIM_MCP_CLOUD_OWNER_ID;
      if (!allowedOwnerId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(allowedOwnerId)) throw new Error('A valid RIM_MCP_CLOUD_OWNER_ID is required to scope distributed render status');
      const job = await getDistributedQueue().get(args.jobId);
      if (job.payload?.ownerId !== allowedOwnerId) throw new Error('Distributed render job not found for this MCP owner');
      return job;
    }
    case 'distributed_render_cancel': {
      const allowedOwnerId = process.env.RIM_MCP_CLOUD_OWNER_ID;
      if (!allowedOwnerId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(allowedOwnerId)) throw new Error('A valid RIM_MCP_CLOUD_OWNER_ID is required to scope distributed render cancellation');
      const queue = getDistributedQueue();
      const job = await queue.get(args.jobId);
      if (job.payload?.ownerId !== allowedOwnerId) throw new Error('Distributed render job not found for this MCP owner');
      return await queue.cancel(args.jobId, allowedOwnerId);
    }
    default:
      throw new Error('Unknown tool: ' + name);
  }
}


// Project mutations are serialized per filename for the lifetime of this MCP process.
// The SHA-256 check must run inside this queue, not before it, to prevent lost updates.
const PROJECT_MUTATION_TOOLS = new Set([
  'studio_write_project',
  'studio_register_asset',
  'studio_set_scene_asset',
  'studio_create_character_dna',
  'studio_add_character_to_scene',
  'studio_remove_character_instance',
  'studio_update_character_dna',
  'studio_set_character_lock',
  'studio_create_layer',
  'studio_update_layer',
  'studio_upsert_camera_keyframe',
  'studio_delete_drawing_object',
  'studio_create_drawing_object',
  'studio_create_raster_cel',
  'studio_duplicate_raster_cel',
  'studio_patch_raster_cel',
  'studio_brush_raster_cel',
  'studio_batch_raster_strokes',
  'studio_fill_raster_cel',
  'studio_delete_raster_cel',
  'studio_update_drawing_object',
  'studio_upsert_object_keyframe',
  'studio_upsert_character_pose_keyframe',
  'studio_upsert_character_transform_keyframe',
  'studio_animate_transform',
  'studio_animate_pose_clip',
  'studio_animate_path',
  'studio_generate_character_cycle',
  'studio_camera_shot',
  'studio_camera_move',
  'studio_camera_shake',
  'studio_camera_follow',
  'studio_create_scene_from_plan',
  'studio_save_motion_clip',
  'studio_apply_motion_clip',
  'studio_delete_motion_clip',
  'studio_restore_project_revision',
  'studio_set_character_reference_asset',
  // Keep every project-writing timeline/rig operation inside the same per-file
  // optimistic-concurrency queue. These tools previously bypassed serialization,
  // allowing simultaneous edits to read the same revision and overwrite each other.
  'studio_batch_edit_character_timeline',
  'studio_batch_edit_layer_timeline',
  'studio_set_character_pose_by_name',
  'studio_set_character_mouth_keyframes',
  'studio_set_character_face_keyframes',
  'studio_audio_set_lipsync',
  'studio_audio_align_lipsync_from_transcript',
  'studio_audio_generate_ducking',
  'studio_audio_create_dialogue_block',
  'studio_audio_create_track',
  'studio_audio_update_track',
  'studio_audio_delete_track',
  'studio_audio_create_clip',
  'studio_audio_update_clip',
  'studio_audio_delete_clip',
  'studio_audio_batch_update_clips',
  'studio_audio_attach_voiceover',
  'studio_manage_character_pose_library',
  'studio_update_character_mesh',
  'studio_upsert_animation_layer',
  'studio_set_secondary_motion',
  'studio_set_rig_constraints',
  'studio_set_bezier_curve',
  'studio_solve_character_ik',
]);
const projectMutationQueues = new Map();

async function callTool(name, args = {}) {
  if (!PROJECT_MUTATION_TOOLS.has(name) || typeof args?.name !== 'string') {
    return callToolUnlocked(name, args);
  }
  const key = safeProjectPath(args.name);
  const previous = projectMutationQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => callToolUnlocked(name, args));
  projectMutationQueues.set(key, current);
  try {
    return await current;
  } finally {
    if (projectMutationQueues.get(key) === current) projectMutationQueues.delete(key);
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
async function dispatch(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const { id, method, params = {} } = message;
  if (method.startsWith('notifications/')) return null;
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: getMcpRegistryVersion(tools, SERVER_VERSION) } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools, _meta: { registryVersion: getMcpRegistryVersion(tools, SERVER_VERSION) } } };
  if (method === 'tools/call') {
    try {
      const value = await callTool(params.name, params.arguments ?? {});
      if (params.name === 'studio_read_asset' && value?.asset?.dataBase64) {
        const { dataBase64, ...metadata } = value.asset;
        const mediaType = value.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
        return { jsonrpc: '2.0', id, result: { content: [
          { type: mediaType, data: dataBase64, mimeType: value.asset.mimeType },
          { type: 'text', text: JSON.stringify({ asset: metadata }) },
        ], isError: false } };
      }
      if ((params.name === 'studio_get_frame' || params.name === 'studio_render_frame_readback') && value?.pngBase64) {
        const { pngBase64, ...metadata } = value;
        return { jsonrpc: '2.0', id, result: { content: [
          { type: 'image', data: pngBase64, mimeType: 'image/png' },
          { type: 'text', text: JSON.stringify(metadata) },
        ], isError: false } };
      }
      if (params.name === 'studio_get_frames' && Array.isArray(value?.frames)) {
        const content = value.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
        content.push({ type: 'text', text: JSON.stringify({ ...value, frames: value.frames.map(({ pngBase64, ...frame }) => frame) }) });
        return { jsonrpc: '2.0', id, result: { content, isError: false } };
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false } };
    } catch (error) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
}
async function handle(message) {
  const response = await dispatch(message);
  if (response) send(response);
}
function httpJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}
function bearerRole(req, tokens) {
  const supplied = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!supplied) return null;
  const matches = (expected) => {
    if (typeof expected !== 'string' || !expected) return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(supplied);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  if (matches(tokens.admin)) return 'admin';
  if (matches(tokens.write)) return 'write';
  if (matches(tokens.read)) return 'read';
  return null;
}
async function readHttpJson(req, maxBytes = 70 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('MCP request body exceeds the configured limit');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Malformed JSON-RPC request'); }
}
export function createMcpHttpServer(options = {}) {
  // RIM_MCP_TOKEN remains a backwards-compatible full-access credential.
  // Split credentials allow deployments to issue read-only and write-capable clients.
  const tokens = {
    admin: options.token ?? process.env.RIM_MCP_TOKEN ?? '',
    read: options.readToken ?? process.env.RIM_MCP_READ_TOKEN ?? '',
    write: options.writeToken ?? process.env.RIM_MCP_WRITE_TOKEN ?? '',
  };
  const configured = Object.entries(tokens).filter(([, value]) => value);
  const weakToken = configured.find(([, value]) => value.length < 32);
  if (weakToken) throw new Error(weakToken[0] + ' must contain at least 32 characters');
  if (new Set(configured.map(([, value]) => value)).size !== configured.length) {
    throw new Error('MCP admin, read and write tokens must be distinct');
  }
  const originInput = options.allowedOrigins ?? process.env.RIM_MCP_ALLOWED_ORIGINS ?? '';
  const allowedOrigins = new Set((Array.isArray(originInput) ? originInput : String(originInput).split(','))
    .map(value => String(value).trim()).filter(Boolean));
  return createServer(async (req, res) => {
    try {
      const origin = req.headers.origin;
      if (origin) {
        if (!allowedOrigins.has(origin)) return httpJson(res, 403, { error: 'Origin is not allowed' });
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
        res.setHeader('access-control-allow-headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version');
        res.setHeader('access-control-max-age', '600');
        res.setHeader('vary', 'Origin');
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/healthz') return httpJson(res, 200, { status: 'ok', service: SERVER_NAME, transport: 'streamable-http' });
      if (req.method === 'OPTIONS') {
        if (!origin) return httpJson(res, 400, { error: 'CORS preflight requires Origin' });
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      if (url.pathname === '/mcp' && req.method !== 'POST') {
        res.setHeader('allow', 'POST, OPTIONS');
        return httpJson(res, 405, { error: 'This stateless MCP endpoint accepts POST requests only; SSE streaming and session deletion are not enabled' });
      }
      if (req.method !== 'POST' || url.pathname !== '/mcp') return httpJson(res, 404, { error: 'Route not found' });
      const role = bearerRole(req, tokens);
      if (!role) return httpJson(res, 401, { error: 'Unauthorized' });
      if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
        return httpJson(res, 415, { error: 'MCP requests must use application/json' });
      }
      const accept = String(req.headers.accept ?? '');
      if ((!accept.includes('application/json') && accept !== '*/*') ||
          (accept.includes('text/event-stream') && !accept.includes('application/json'))) {
        return httpJson(res, 406, { error: 'This stateless transport returns application/json; Accept must include application/json' });
      }
      const requestedVersion = req.headers['mcp-protocol-version'];
      if (requestedVersion && requestedVersion !== PROTOCOL_VERSION) {
        return httpJson(res, 400, { error: 'Unsupported MCP-Protocol-Version' });
      }
      const message = await readHttpJson(req);
      if (role === 'read' && message?.method === 'tools/call' &&
          !isReadOnlyTool(message?.params?.name)) {
        return httpJson(res, 403, { error: 'This MCP credential is read-only; a write-capable token is required for this tool' });
      }
      res.setHeader('MCP-Protocol-Version', PROTOCOL_VERSION);
      const response = await dispatch(message);
      if (!response) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        return res.end();
      }
      // A read credential must not discover write-capable tools through tools/list.
      // Invocation is still independently guarded above; this keeps discovery aligned
      // with the same least-privilege boundary.
      if (role === 'read' && message?.method === 'tools/list' && Array.isArray(response.result?.tools)) {
        const visibleTools = response.result.tools.filter(tool => isReadOnlyTool(tool.name));
        response.result.tools = visibleTools;
        if (response.result._meta && typeof response.result._meta === 'object') {
          response.result._meta.registryVersion = getMcpRegistryVersion(visibleTools, SERVER_VERSION);
        }
      }
      return httpJson(res, 200, response);
    } catch (error) {
      return httpJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.RIM_MCP_TRANSPORT === 'http') {
    const tokens = ['RIM_MCP_TOKEN', 'RIM_MCP_READ_TOKEN', 'RIM_MCP_WRITE_TOKEN']
      .map(name => [name, process.env[name] ?? '']).filter(([, value]) => value);
    const invalid = tokens.find(([, value]) => value.length < 32);
    const duplicate = new Set(tokens.map(([, value]) => value)).size !== tokens.length;
    if (!tokens.length || invalid || duplicate) {
      process.stderr.write(invalid
        ? invalid[0] + ' must contain at least 32 characters for HTTP transport\\n'
        : duplicate ? 'MCP admin, read and write tokens must be distinct\\n'
          : 'Configure at least one MCP token (RIM_MCP_TOKEN, RIM_MCP_READ_TOKEN or RIM_MCP_WRITE_TOKEN)\\n');
      process.exitCode = 1;
    } else {
      const server = createMcpHttpServer();
      const port = Number(process.env.PORT ?? process.env.RIM_MCP_PORT ?? 8788);
      server.listen(port, process.env.HOST ?? '0.0.0.0', () => {
        process.stderr.write('RIM MCP HTTP server listening on ' + port + '\n');
      });
    }
  } else {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of input) {
      if (!line.trim()) continue;
      try { await handle(JSON.parse(line)); }
      catch (error) { process.stderr.write('RIM MCP protocol error: ' + (error instanceof Error ? error.message : String(error)) + '\n'); }
    }
  }
}

export function isProjectMutationTool(name) {
  return PROJECT_MUTATION_TOOLS.has(name);
}

export { callTool, handle, tools, safeProjectPath, validateProject, isReadOnlyTool };
 }, keyframes: { type: 'array', maxItems: 1000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, eyeOpenLeft: { type: 'number', minimum: 0, maximum: 1 }, eyeOpenRight: { type: 'number', minimum: 0, maximum: 1 }, gazeX: { type: 'number', minimum: -1, maximum: 1 }, gazeY: { type: 'number', minimum: -1, maximum: 1 }, browLeft: { type: 'number', minimum: -1, maximum: 1 }, browRight: { type: 'number', minimum: -1, maximum: 1 }, jawOpen: { type: 'number', minimum: 0, maximum: 1 }, smile: { type: 'number', minimum: -1, maximum: 1 } }, required: ['id','frame','eyeOpenLeft','eyeOpenRight','gazeX','gazeY','browLeft','browRight','jawOpen','smile'], additionalProperties: false } } }, required: ['name','sceneId','instanceId','expectedSha256','keyframes'], additionalProperties: false } },
  { name: 'studio_set_character_pose_by_name', description: 'Create or replace a skeleton pose keyframe using exact bone names. Ambiguous duplicate names are rejected; use the ID-based pose tool for those rigs.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, poseByBoneName: { type: 'object', maxProperties: 256, additionalProperties: { type: 'number' } }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','poseByBoneName'], additionalProperties: false } },
  { name: 'studio_read_character_mesh', description: 'Read one character weighted mesh and compact skeleton bone catalog with revision, lock state and topology counts.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_create_character_dna', description: 'Create a new editable Character DNA record at revision 1. Requires the latest project SHA-256, a unique character ID and an initially unlocked record.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, character: { type: 'object' } }, required: ['name','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_layout_characters', description: 'Apply a non-destructive layout to 2–8 character instances while preserving all authored animation timing and easing. Supports bottom/center alignment, even horizontal spacing, facing each other and a fixed two-character distance.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, instanceIds: { type: 'array', minItems: 2, maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 } }, operation: { type: 'string', enum: ['align-bottom','align-center-y','space-evenly-x','face-each-other','keep-distance'] }, margin: { type: 'number', minimum: 0, maximum: 100000 }, distance: { type: 'number', minimum: 1, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 } }, required: ['name','sceneId','expectedSha256','instanceIds','operation'], additionalProperties: false } },
  { name: 'studio_prop_interaction', description: 'Author a take, put or snap-hand prop interaction using the evaluated world-space endpoint of a selected character hand bone. Creates bounded object transform keys, preserves unrelated keys and requires explicit replacement for frame collisions.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, instanceId: { type: 'string' }, handBoneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, action: { type: 'string', enum: ['take','put','snap-hand'] }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, targetX: { type: 'number', minimum: -100000, maximum: 100000 }, targetY: { type: 'number', minimum: -100000, maximum: 100000 }, offsetX: { type: 'number', minimum: -10000, maximum: 10000 }, offsetY: { type: 'number', minimum: -10000, maximum: 10000 }, rotationOffset: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','instanceId','handBoneId','expectedSha256','action'], additionalProperties: false } },
  { name: 'studio_add_character_to_scene', description: 'Create a scene instance of an existing Character DNA record with an initial transform keyframe.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, instanceName: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 } }, required: ['name','sceneId','characterId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_remove_character_instance', description: 'Remove exactly one scene instance while preserving the reusable Character DNA record and other instances.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 } }, required: ['name','sceneId','instanceId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_update_character_dna', description: 'Update one unlocked Character DNA record. The server increments its monotonic revision, preserves ID/lock state, revalidates the project and snapshots the previous project revision.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, character: { type: 'object' } }, required: ['name','characterId','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_update_character_mesh', description: 'Atomically replace only the weighted mesh of an unlocked Character DNA record with project SHA-256 and character revision checks.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, expectedCharacterRevision: { type: 'integer', minimum: 1, maximum: 1000000 }, mesh: { type: 'object', properties: { vertices: { type: 'array', maxItems: 20000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, x: { type: 'number', minimum: -100000, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 }, weights: { type: 'object' } }, required: ['id','x','y','weights'], additionalProperties: false } }, polygons: { type: 'array', maxItems: 10000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, vertexIds: { type: 'array', minItems: 3, maxItems: 512, items: { type: 'string', minLength: 1, maxLength: 128 } }, fill: { type: 'string', maxLength: 80 }, stroke: { type: 'string', maxLength: 80 }, strokeWidth: { type: 'number', minimum: 0, maximum: 64 }, layer: { type: 'integer', minimum: 0 } }, required: ['id','vertexIds','fill','stroke','strokeWidth','layer'], additionalProperties: false } } }, required: ['vertices','polygons'], additionalProperties: false } }, required: ['name','characterId','expectedSha256','expectedCharacterRevision','mesh'], additionalProperties: false } },
  { name: 'studio_set_character_lock', description: 'Explicitly lock or unlock a Character DNA record. Requires the current project SHA-256 and expected previous lock state.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, expectedLocked: { type: 'boolean' }, locked: { type: 'boolean' } }, required: ['name','characterId','expectedSha256','expectedLocked','locked'], additionalProperties: false } },
  { name: 'studio_create_layer', description: 'Create a new editable layer inside an existing scene without replacing other layers or objects. Requires the latest project SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerName: { type: 'string', minLength: 1, maxLength: 120 }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerName','expectedSha256'], additionalProperties: false } },
  { name: 'studio_create_drawing_object', description: 'Create an editable vector drawing cel in an unlocked layer. Optional inclusive frameStart/frameEnd bounds make the artwork exist only on the selected timeline exposure; omitted bounds preserve full-scene visibility.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string' }, fill: { type: 'string' }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','kind','x','y','width','height'], additionalProperties: false } },
  { name: 'studio_update_drawing_object', description: 'Apply a minimal geometry/style/exposure patch to one drawing cel without replacing the scene or unrelated objects.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_create_raster_cel', description: 'Create a transparent native RGBA8 cel on one exact scene frame.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},width:{type:'integer',minimum:1,maximum:3840},height:{type:'integer',minimum:1,maximum:2160},data:{type:'string',maxLength:11184812}},required:['name','sceneId','layerId','expectedSha256','frame','width','height'],additionalProperties:false } },
  { name: 'studio_read_raster_cel', description: 'Read one raster cel including canonical base64 RGBA pixels.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'}},required:['name','sceneId','layerId','celId'],additionalProperties:false } },
  { name: 'studio_patch_raster_cel', description: 'Replace a bounded rectangular RGBA pixel region.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},x:{type:'integer',minimum:0},y:{type:'integer',minimum:0},width:{type:'integer',minimum:1},height:{type:'integer',minimum:1},data:{type:'string',maxLength:11184812}},required:['name','sceneId','layerId','celId','expectedSha256','x','y','width','height','data'],additionalProperties:false } },
  { name: 'studio_brush_raster_cel', description: 'Paint or erase a continuous raster brush stroke in cel-local pixel coordinates.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},points:{type:'array',minItems:1,maxItems:4096,items:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false}},size:{type:'integer',minimum:1,maximum:512},color:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:255}},opacity:{type:'number',minimum:0,maximum:1},mode:{type:'string',enum:['paint','erase']}},required:['name','sceneId','layerId','celId','expectedSha256','points','size','color'],additionalProperties:false } },
  { name: 'studio_batch_raster_strokes', description: 'Apply up to 128 ordered paint/erase strokes with tile-local RGBA edits, a shared operation budget and one atomic project revision.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},strokes:{type:'array',minItems:1,maxItems:128,items:{type:'object',properties:{points:{type:'array',minItems:1,maxItems:4096,items:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false}},size:{type:'integer',minimum:1,maximum:512},color:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:255}},opacity:{type:'number',minimum:0,maximum:1},mode:{type:'string',enum:['paint','erase']}},required:['points','size','color'],additionalProperties:false}}},required:['name','sceneId','layerId','celId','expectedSha256','strokes'],additionalProperties:false } },
  { name: 'studio_fill_raster_cel', description: 'Four-connected flood fill with optional per-channel color tolerance.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},x:{type:'integer',minimum:0},y:{type:'integer',minimum:0},color:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:255}},tolerance:{type:'integer',minimum:0,maximum:255}},required:['name','sceneId','layerId','celId','expectedSha256','x','y','color'],additionalProperties:false } },
{ name: 'studio_duplicate_raster_cel', description: 'Duplicate an independent raster cel to another exact frame, preserving its pixel data and source frame.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},sourceFrame:{type:'integer',minimum:1,maximum:10800},targetFrame:{type:'integer',minimum:1,maximum:10800},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},replaceExisting:{type:'boolean'}},required:['name','sceneId','layerId','sourceFrame','targetFrame','expectedSha256'],additionalProperties:false } },
  { name: 'studio_delete_raster_cel', description: 'Delete one raster cel from an unlocked layer.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},layerId:{type:'string'},celId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'}},required:['name','sceneId','layerId','celId','expectedSha256'],additionalProperties:false } },
  { name: 'studio_diff_scene_frames', description: 'Compare two evaluated frames and report changed layers, drawing objects, raster cels, character transforms, named bone poses and camera properties. Read-only and bounded.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 } }, required: ['name','sceneId','fromFrame','toFrame'], additionalProperties: false } },
  { name: 'studio_get_frame', description: 'Render one exact scene frame and return it as a native PNG image with dimensions and hashes. RGBA pixels are opt-in for small frames.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},frame:{type:'integer',minimum:1,maximum:10800},includeRgba:{type:'boolean'}},required:['name','sceneId','frame'],additionalProperties:false } },
  { name: 'studio_get_frames', description: 'Render a bounded frame range as native PNG image blocks. At most 8 frames and 3.5 MiB total PNG data are returned per call.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},fromFrame:{type:'integer',minimum:1,maximum:10800},toFrame:{type:'integer',minimum:1,maximum:10800},step:{type:'integer',minimum:1,maximum:10800}},required:['name','sceneId','fromFrame','toFrame'],additionalProperties:false } },
  { name: 'studio_render_frame_readback', description: 'Legacy alias for one-frame PNG readback; raw RGBA is opt-in and limited to 1 MiB.', inputSchema: { type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},frame:{type:'integer',minimum:1,maximum:10800},includeRgba:{type:'boolean'}},required:['name','sceneId','frame'],additionalProperties:false } },
  { name: 'studio_pixel_diff', description: 'Compare two same-sized RGBA frame buffers and report mismatch pixels/ratio, max channel difference, MAE and per-channel MAE.', inputSchema: { type:'object',properties:{width:{type:'integer',minimum:1,maximum:3840},height:{type:'integer',minimum:1,maximum:2160},expectedRgba:{type:'string',maxLength:11184812},actualRgba:{type:'string',maxLength:11184812}},required:['width','height','expectedRgba','actualRgba'],additionalProperties:false } },
  { name: 'studio_upsert_object_keyframe', description: 'Add or explicitly replace one isolated vector-object keyframe; signed scale values support mirroring.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update the name, visibility, opacity, z-order or lock state of one scene layer. Requires the latest project SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_animate_pose_clip', description: 'Create a bounded, sampled transition between two named poses on a character instance, respecting joint limits and shortest angular paths.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, fromPoseName: { type: 'string', minLength: 1, maxLength: 80 }, toPoseName: { type: 'string', minLength: 1, maxLength: 80 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, sampleCount: { type: 'integer', minimum: 1, maximum: 999 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','characterId','expectedSha256','fromPoseName','toPoseName','startFrame','durationFrames'], additionalProperties: false } },
  { name: 'studio_generate_character_cycle', description: 'Generate bounded, deterministic walk/run/idle transform and optional bone-pose cycles. speed is cycles per second; stride is scene units per cycle. Bone roles are mapped explicitly by ID.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, cycleType: { type: 'string', enum: ['walk','run','idle'] }, speed: { type: 'number', minimum: 0.05, maximum: 8 }, stride: { type: 'number', minimum: 0, maximum: 2000 }, bodyBob: { type: 'number', minimum: 0, maximum: 100 }, armSwing: { type: 'number', minimum: 0, maximum: 120 }, kneeBend: { type: 'number', minimum: 0, maximum: 150 }, sampleCount: { type: 'integer', minimum: 1, maximum: 999 }, boneIds: { type: 'object', properties: { leftHip: { type: 'string' }, rightHip: { type: 'string' }, leftKnee: { type: 'string' }, rightKnee: { type: 'string' }, leftShoulder: { type: 'string' }, rightShoulder: { type: 'string' } }, additionalProperties: false }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','durationFrames','cycleType'], additionalProperties: false } },
  { name: 'studio_animate_path', description: 'Generate bounded character transform keys along a Catmull-Rom scene-space path, optionally orienting to its tangent.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 128, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } }, sampleCount: { type: 'integer', minimum: 1, maximum: 999 }, autoOrient: { type: 'boolean' }, rotation: { type: 'number', minimum: -360, maximum: 360 }, orientationOffset: { type: 'number', minimum: -360, maximum: 360 }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','durationFrames','points'], additionalProperties: false } },
  { name: 'studio_camera_move', description: 'Create a bounded cinematic camera pan, tilt, dolly, roll or 2D orbit. Orbit moves the camera around an explicit scene-space focus point; all modes preserve keys outside the range and require explicit collision replacement.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, moveType: { type: 'string', enum: ['pan','tilt','dolly','roll','orbit'] }, amount: { type: 'number' }, focusX: { type: 'number' }, focusY: { type: 'number' }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','startFrame','endFrame','moveType','amount'], additionalProperties: false } },
  { name: 'studio_camera_shake', description: 'Generate deterministic damped handheld camera shake across a bounded scene frame range. The sampled camera returns to the underlying track at both boundaries and preserves keys outside the range.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 2, maximum: 10800 }, amplitude: { type: 'number', minimum: 0, maximum: 1000 }, rotationAmplitude: { type: 'number', minimum: 0, maximum: 30 }, frequency: { type: 'number', minimum: 0.1, maximum: 30 }, decay: { type: 'number', minimum: 0, maximum: 8 }, sampleCount: { type: 'integer', minimum: 2, maximum: 999 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','startFrame','durationFrames'], additionalProperties: false } },
  { name: 'studio_camera_shot', description: 'Create a cinematic wide, medium, close or insert camera shot that automatically frames one to eight animated character instances across a bounded frame range.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, targetInstanceIds: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'string' } }, shotType: { type: 'string', enum: ['wide','medium','close','insert'] }, padding: { type: 'number', minimum: 0, maximum: 2 }, subjectRadius: { type: 'number', minimum: 5, maximum: 2000 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','startFrame','endFrame','targetInstanceIds'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or explicitly replace one camera keyframe while preserving all other camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one vector object from an unlocked layer without replacing other scene content.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_batch_edit_character_timeline', description: 'Apply a bounded shift, time-scale, copy or delete operation to a character transform track, pose track or both. Frame ranges are inclusive; collisions require replaceExisting.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, track: { type: 'string', enum: ['transform','pose','both'] }, operation: { type: 'string', enum: ['shift','scale','copy','delete'] }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 }, offsetFrames: { type: 'integer', minimum: -10800, maximum: 10800 }, scaleFactor: { type: 'number', minimum: 0.01, maximum: 100 }, targetFrame: { type: 'integer', minimum: 1, maximum: 10800 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','track','operation','fromFrame','toFrame'], additionalProperties: false } },
  { name:'studio_upsert_animation_layer',description:'Create or replace an ordered Override/Additive animation layer with independent transform and pose tracks on a character instance.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},layer:{type:'object',properties:{id:{type:'string',minLength:1,maxLength:128},name:{type:'string',minLength:1,maxLength:120},mode:{type:'string',enum:['override','additive']},weight:{type:'number',minimum:0,maximum:1},enabled:{type:'boolean'},transformKeyframes:{type:'array',maxItems:1000,items:{type:'object'}},poseKeyframes:{type:'array',maxItems:1000,items:{type:'object'}}},required:['id','name','mode','weight','enabled','transformKeyframes','poseKeyframes'],additionalProperties:false},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','layer'],additionalProperties:false}},
  { name:'studio_set_secondary_motion',description:'Replace deterministic breathing, idle or overlap secondary-motion settings on a character instance.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},settings:{type:'array',maxItems:16,items:{type:'object',properties:{type:{type:'string',enum:['breathing','idle','overlap']},amplitude:{type:'number',minimum:0,maximum:20},frequency:{type:'number',minimum:0.000001,maximum:8},phase:{type:'number'},boneIds:{type:'array',maxItems:256,items:{type:'string',minLength:1,maxLength:128}}},required:['type','amplitude','frequency'],additionalProperties:false}}},required:['name','sceneId','instanceId','expectedSha256','settings'],additionalProperties:false}},
  { name:'studio_set_rig_constraints',description:'Replace up to 128 deterministic rig constraints for a character instance. Supports aim/look-at targets, two-bone world-space pins, and parent-bone orientation; constraints are evaluated in frame order after animation layers and secondary motion.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},constraints:{type:'array',maxItems:128,items:{type:'object',properties:{id:{type:'string',minLength:1,maxLength:128},type:{type:'string',enum:['aim','look-at','pin','parent']},boneId:{type:'string'},rootBoneId:{type:'string'},childBoneId:{type:'string'},targetBoneId:{type:'string'},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},targetSpace:{type:'string',enum:['scene','character']},offsetDegrees:{type:'number',minimum:-360,maximum:360},bendDirection:{type:'integer',enum:[-1,1]},weight:{type:'number',minimum:0,maximum:1},enabled:{type:'boolean'},startFrame:{type:'integer',minimum:1,maximum:10800},endFrame:{type:'integer',minimum:1,maximum:10800}},required:['id','type'],additionalProperties:false}}},required:['name','sceneId','instanceId','expectedSha256','constraints'],additionalProperties:false}},
  { name:'studio_set_bezier_curve',description:'Set cubic Bézier easing on a character base or animation-layer transform/pose keyframe.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},track:{type:'string',enum:['transform','pose','layer-transform','layer-pose']},layerId:{type:'string'},keyframeId:{type:'string'},x1:{type:'number',minimum:0,maximum:1},y1:{type:'number',minimum:-10,maximum:10},x2:{type:'number',minimum:0,maximum:1},y2:{type:'number',minimum:-10,maximum:10}},required:['name','sceneId','instanceId','expectedSha256','track','keyframeId','x1','y1','x2','y2'],additionalProperties:false}},
  { name:'studio_solve_character_ik',description:'Solve a two-bone IK chain in character-local rig coordinates at an absolute scene frame and persist the constrained pose keyframe. Returns reachability and endpoint error.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},rootBoneId:{type:'string'},childBoneId:{type:'string'},rootPosition:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},bendDirection:{type:'integer',enum:[-1,1]},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','frame','rootBoneId','childBoneId','rootPosition','target'],additionalProperties:false}},
  { name:'studio_solve_foot_plant',description:'Solve a two-bone leg IK chain in character-local rig coordinates and orient the foot bone horizontally at the supplied planted endpoint. Persists a pose keyframe and returns endpoint error.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},rootBoneId:{type:'string'},childBoneId:{type:'string'},footBoneId:{type:'string'},rootPosition:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},bendDirection:{type:'integer',enum:[-1,1]},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','frame','rootBoneId','childBoneId','footBoneId','rootPosition','target'],additionalProperties:false}},
  { name: 'studio_upsert_character_pose_keyframe', description: 'Create or explicitly replace a character skeleton pose keyframe. Enforces scene duration, bone identity and each bone rotation limit; Character DNA Lock preserves design but does not freeze animation.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, pose: { type: 'object' }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','pose'], additionalProperties: false } },
  { name: 'studio_animate_transform', description: 'Create a deterministic two-key transform block for one character instance. Uses explicit from/to transforms, one-based frames, easing and revision-guarded range replacement.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, from: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 } }, required: ['x','y','rotation','scaleX','scaleY'], additionalProperties: false }, to: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 } }, required: ['x','y','rotation','scaleX','scaleY'], additionalProperties: false }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','durationFrames','from','to'], additionalProperties: false } },
  { name: 'studio_upsert_character_transform_keyframe', description: 'Create or explicitly replace a character instance transform keyframe (position, rotation and scale). Requires the latest project SHA-256 and preserves Character DNA Lock because it changes scene animation, not character design.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number' }, scaleY: { type: 'number' }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','x','y','rotation','scaleX','scaleY'], additionalProperties: false } },
  { name: 'studio_read_project', description: 'Read a project and return its content hash for safe optimistic-concurrency updates.', inputSchema: { type: 'object', properties: { name: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\\.rimanim$' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_list_project_revisions', description: 'List immutable project snapshots created before previous writes and restores.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_restore_project_revision', description: 'Restore a prior project snapshot, requiring the current project SHA to prevent overwriting concurrent edits.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, revisionId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'revisionId', 'expectedSha256'], additionalProperties: false } },
  { name: 'studio_create_scene_template', description: 'Append a validated blank, dialog two-shot, walk-through or room scene scaffold. Optional Character DNA IDs are instantiated with usable starting transforms and camera framing.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, sceneId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' }, template: { type: 'string', enum: ['blank','dialog-two-shot','walk-through','room-preset'] }, sceneName: { type: 'string', minLength: 1, maxLength: 120 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, characterIds: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 } } }, required: ['name','expectedSha256','sceneId','template'], additionalProperties: false } },
  { name: 'studio_create_scene_from_plan', description: 'AI Director: append a validated vector scene with transform keyframes. Requires the latest project SHA-256 and snapshots the project before writing.', inputSchema: { type: 'object', properties: {
    name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    plan: { type: 'object', properties: {
      sceneId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' }, name: { type: 'string', minLength: 1, maxLength: 120 },
      durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, background: { type: 'string', maxLength: 64 },
      camera: { type: 'object', properties: { x: { type: 'number', minimum: -100000, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, keyframes: { type: 'array', maxItems: 1000, items: { type: 'object', properties: { frame: { type: 'integer', minimum: 1 }, x: { type: 'number', minimum: -100000, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear', 'ease-in', 'ease-out', 'ease-in-out'] } }, required: ['frame', 'x', 'y', 'zoom', 'rotation'], additionalProperties: false } } }, required: ['x', 'y', 'zoom', 'rotation'], additionalProperties: false },
      layers: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' },
        opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number' },
        objects: { type: 'array', maxItems: 1000, items: { type: 'object', properties: {
          kind: { type: 'string', enum: ['rect', 'ellipse', 'path'] }, x: { type: 'number' }, y: { type: 'number' },
          width: { type: 'number', minimum: 0 }, height: { type: 'number', minimum: 0 },
          stroke: { type: 'string' }, fill: { type: 'string' }, strokeWidth: { type: 'number', minimum: 0 },
          opacity: { type: 'number', minimum: 0, maximum: 1 },
          points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false } },
          keyframes: { type: 'array', maxItems: 1000, items: { type: 'object', properties: {
            frame: { type: 'integer', minimum: 1 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' },
            scaleX: { type: 'number' }, scaleY: { type: 'number' }, opacity: { type: 'number', minimum: 0, maximum: 1 },
            easing: { type: 'string', enum: ['linear', 'ease-in', 'ease-out', 'ease-in-out'] },
          }, required: ['frame', 'x', 'y'], additionalProperties: false } },
        }, required: ['kind', 'x', 'y', 'width', 'height'], additionalProperties: false } },
      }, required: ['name', 'objects'], additionalProperties: false } },
    }, required: ['sceneId', 'name', 'durationFrames', 'background', 'layers'], additionalProperties: false },
  }, required: ['name', 'expectedSha256', 'plan'], additionalProperties: false } },
  { name: 'studio_render_scene_svg', description: 'Render one vector-only scene frame as deterministic headless SVG. Scenes containing raster cels or character rigs/meshes are explicitly rejected; use PNG readback or MP4 rendering for those scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, frame: { type: 'integer', minimum: 1 } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_render_scene_to_mp4', description: 'Render an inclusive scene frame range headlessly, including procedural skeleton rigs, weighted meshes and the matching WAV audio mix. Source frame numbers remain absolute; every successful render is stored as a versioned take with an immutable artifact and checksum.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 }, timeoutMs: { type: 'integer', minimum: 10000, maximum: 2100000 } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_list_render_takes', description: 'List immutable, versioned MP4 takes for one scene, including frame range, audio inclusion, dimensions, checksum and artifact filename.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'render_job_download', description: 'Download a completed durable Worker MP4 job into the project render output directory. Use this after a previous MCP call timed out or disconnected.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['name', 'sceneId', 'jobId'], additionalProperties: false } },
  { name: 'studio_write_project', description: 'Create or replace a structurally checked .rimanim project. Existing files require the current expectedSha256 returned by studio_read_project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'content'], additionalProperties: false } },
  { name: 'render_queue_list', description: 'List durable render jobs and their persisted lifecycle state.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'render_job_status', description: 'Get status and progress for one render job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_retry', description: 'Retry a failed or recovered render job when all source frames are present.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_cancel', description: 'Cancel and remove a render job. Completed jobs should be downloaded before cancellation.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_worker_health', description: 'Check connectivity and health of the configured FFmpeg render worker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'AI Director: inspect a project scene and create an ordered production plan connected to Character Studio, Scene Studio, Animation, Quality Control and Render. Read-only; never mutates the project.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 124 }, sceneId: { type: 'string', minLength: 1, maxLength: 120 } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a validated QC report into minimal, revision-bound repair proposals. Proposal-only; does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string', minLength: 2, maxLength: 262144 }, sceneRevision: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_analyze_scene_quality', description: 'Render up to 16 evenly spaced frames and produce a revision-bound technical QC report plus authored animation-graph summary, including joint-limit violations. Read-only; bounded to 2,097,152 pixels per sample.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 124 }, sceneId: { type: 'string', minLength: 1, maxLength: 120 }, sampleCount: { type: 'integer', minimum: 2, maximum: 16 } }, required: ['name','sceneId'], additionalProperties: false } }, 
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips with frame duration, loopability and track counts without returning every keyframe.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip in the project motion library. Clip tracks are frame-bounded and reusable across compatible character rigs.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one scene character instance. Supports repeated loopable clips, relative root transforms, bone-pose tracks, conflict detection and explicit range replacement.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string', minLength: 64, maxLength: 64 } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, ordered multi-stage AI production task.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered stage.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the running stage.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string', maxLength: 16000 } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a task after a stage failure.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal durable AI production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
  { name: 'distributed_render_enqueue', description: 'Enqueue a render whose immutable PNG frames are already uploaded to the private Supabase render-artifact bucket. Multiple worker replicas can claim and encode it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string', minLength: 1, maxLength: 120 }, sceneId: { type: 'string', minLength: 1, maxLength: 120 }, idempotencyKey: { type: 'string', minLength: 1, maxLength: 120 }, ownerId: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, inputPrefix: { type: 'string', minLength: 1, maxLength: 700 }, outputPrefix: { type: 'string', minLength: 1, maxLength: 700 }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, maxOutputBytes: { type: 'integer', minimum: 1, maximum: 2147483648 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','ownerId','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'distributed_render_status', description: 'Read the durable status, attempts, progress and result of a distributed render job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'distributed_render_cancel', description: 'Cancel a queued or running distributed render; the worker lease is invalidated and the worker stops at its next cancellation check.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
];
tools.push(...AUDIO_MCP_TOOLS);

const READ_ONLY_TOOLS = new Set([
  'studio_capabilities',
  'studio_list_projects',
  'studio_project_summary',
  'studio_read_scene',
  'studio_read_character',
  'studio_read_character_mesh',
  'studio_list_motion_clips',
  'studio_read_project',
  'studio_list_project_revisions',
  'studio_render_scene_svg',
  'studio_list_render_takes',
  'studio_list_assets',
  'studio_read_asset',
  'studio_audio_voiceover_status',
  'studio_audio_read_lipsync',
  'studio_audio_read_timeline',
  'studio_read_raster_cel',
  'studio_render_frame_readback',
  'studio_get_frame',
  'studio_get_frames',
  'studio_diff_scene_frames',
  'studio_pixel_diff',
  'render_queue_list',
  'render_job_status',
  'render_worker_health',
  'studio_task_status',
  'studio_ai_director_plan',
  'studio_quality_repair_plan',
  'studio_analyze_scene_quality',
  'distributed_render_status',
  'studio_read_character_rig',
  'studio_read_character_pose_library',
  'studio_read_character_timeline',
  'studio_read_layer_timeline',
  'studio_evaluate_character_pose',
]);

function isReadOnlyTool(name) {
  return READ_ONLY_TOOLS.has(name);
}

function validateToolInput(value, schema, path = 'arguments') {
  const fail = message => { throw new Error('Invalid ' + path + ': ' + message); };
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('must be an object');
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) fail('missing required property "' + key + '"');
    }
    for (const key of Object.keys(value)) {
      if (!schema.properties?.[key] && schema.additionalProperties === false) fail('unexpected property "' + key + '"');
    }
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) validateToolInput(value[key], childSchema, path + '.' + key);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) fail('must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) fail('must contain at least ' + schema.minItems + ' items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail('must contain at most ' + schema.maxItems + ' items');
    if (schema.items) value.forEach((item, index) => validateToolInput(item, schema.items, path + '[' + index + ']'));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') fail('must be a string');
    if (schema.minLength !== undefined && value.length < schema.minLength) fail('is shorter than ' + schema.minLength + ' characters');
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail('is longer than ' + schema.maxLength + ' characters');
    if (schema.pattern && !(new RegExp(schema.pattern)).test(value)) fail('does not match the required format');
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value)) fail('must be an integer');
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail('must be a finite number');
  } else if (schema.type === 'boolean' && typeof value !== 'boolean') {
    fail('must be a boolean');
  }
  if (schema.enum && !schema.enum.includes(value)) fail('must be one of: ' + schema.enum.join(', '));
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail('must be at least ' + schema.minimum);
    if (schema.maximum !== undefined && value > schema.maximum) fail('must be at most ' + schema.maximum);
  }
}

async function callToolUnlocked(name, args = {}) {
  const definition = tools.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateToolInput(args, definition.inputSchema);
  if (name.startsWith('studio_audio_')) {
    const currentProject = async (_client, _userId, projectName) => {
      const path = safeProjectPath(projectName);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const bytes = await readFile(path);
      return { project: validateProject(JSON.parse(bytes.toString('utf8'))), revision: { sha256: digest(bytes) } };
    };
    const mutateProject = async (_client, _userId, toolArgs, mutate) => {
      const { path, bytes, project } = await readProjectForMutation(toolArgs.name, toolArgs.expectedSha256);
      const result = await mutate(project);
      const saved = await commitProjectMutation(toolArgs.name, bytes, path, validateProject(project));
      return { ...saved, ...(result ?? {}) };
    };
    return dispatchAudioTool(null, null, name, args, { currentProject, mutateProject });
  }
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Local MCP', transport: 'stdio-or-streamable-http', registryVersion: getMcpRegistryVersion(tools, SERVER_VERSION), toolCount: tools.length, tools: tools.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(tools), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','distributed-rendering','audio-mixer','lip-sync'] };
    case 'studio_list_projects':
      return await projectFiles();
    case 'studio_list_assets': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      return { assets: (project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      const asset = (project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { asset };
    }
    case 'studio_register_asset': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      project.assets ??= [];
      if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
      const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, randomUUID());
      if ((project.assets ?? []).some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
      if (args.sceneId) {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        scene.assetIds ??= [];
        if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds.push(asset.id);
      }
      project.assets.push(asset);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
    }
    case 'studio_set_scene_asset': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
      const ids = scene.assetIds ?? [];
      const exists = ids.includes(args.assetId);
      if (args.attached && exists) throw new Error('Asset is already attached to this scene');
      if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
      if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
      scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, assetId: args.assetId, attached: args.attached };
    }

    case 'studio_set_character_reference_asset': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      if (character.locked) throw new Error('Character is locked; unlock it before changing reference assets');
      if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
      const refs = character.referenceAssetIds ?? [];
      const exists = refs.includes(args.assetId);
      if (args.attached && exists) throw new Error('Asset is already attached to this Character DNA');
      if (!args.attached && !exists) throw new Error('Asset is not attached to this Character DNA');
      character.referenceAssetIds = args.attached ? [...refs, args.assetId] : refs.filter(id => id !== args.assetId);
      character.revision = (character.revision ?? 1) + 1;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), character };
    }
    case 'studio_project_summary': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion,
        settings: project.settings, scenes: project.scenes.length, characters: project.characters.length,
        assets: Array.isArray(project.assets) ? project.assets.length : 0 };
    }
    case 'studio_read_scene': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      const scene = project.scenes.find(item => item?.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return scene;
    }
    case 'studio_read_character': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse((await readFile(path, 'utf8'))));
      const character = project.characters.find(item => item?.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return character;
    }
    case 'studio_read_character_pose_library': {
      const path = safeProjectPath(args.name), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      return readCharacterPoseLibrary(project, args.characterId);
    }
    case 'studio_read_character_rig': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),character=project.characters.find(item=>item.id===args.characterId);
      if(!character)throw new Error('Character DNA not found');if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const hasScene=typeof args.sceneId==='string',hasInstance=typeof args.instanceId==='string';
      if(hasScene!==hasInstance)throw new Error('sceneId and instanceId must be supplied together');
      let instance=null,poseByBoneId=null,instanceTransform=null,instanceFallback=null,frame=args.frame??1;
      if(hasScene){
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        if(instance.characterId!==character.id)throw new Error('Character instance does not reference the requested Character DNA');
        if(!Number.isInteger(frame)||frame<1||frame>scene.durationFrames)throw new Error('Rig readback frame must be inside the scene duration');
        instanceFallback={x:project.settings.width*(0.32+scene.characters.indexOf(instance)*0.24),y:project.settings.height*0.72,rotation:0,scaleX:1,scaleY:1};
        const evaluated=evaluateCharacterPoseAtFrame(character,instance,frame,scene.durationFrames,project.settings.fps??24,instanceFallback);poseByBoneId=evaluated.poseByBoneId;instanceTransform=evaluated.instanceTransform;
      } else if(args.frame!==undefined) throw new Error('frame requires sceneId and instanceId');
      const rig=buildCharacterRigReadback(character,{instance,instanceTransform,poseByBoneId,frame,instanceFallback:instanceFallback??{x:project.settings.width/2,y:project.settings.height/2,rotation:0,scaleX:1,scaleY:1}});
      return { characterId:character.id,characterName:character.name,characterRevision:character.revision??1,locked:character.locked,...rig };
    }
    case 'studio_read_character_timeline': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const path = safeProjectPath(args.name), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8'))), scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const instanceFallback={x:project.settings.width*(0.32+scene.characters.indexOf(instance)*0.24),y:project.settings.height*0.72,rotation:0,scaleX:1,scaleY:1};
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,project.settings.fps??24,instanceFallback);
      const rig=buildCharacterRigReadback(character,{instance,instanceTransform:evaluated.instanceTransform,poseByBoneId:evaluated.poseByBoneId,frame:args.frame,instanceFallback});
      const worldPoseByBoneId=Object.fromEntries(rig.bones.map(bone=>{const world=rig.worldSpace?.currentBones?.[bone.id];return[bone.id,world?{...world,length:bone.effectiveLength}:null];}));
      const bones=rig.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation,world:worldPoseByBoneId[bone.id]}));
      return {...evaluated,instanceTransform:evaluated.instanceTransform,worldPoseByBoneId,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const bytes = await readFile(path);
      const project = validateProject(JSON.parse(bytes.toString('utf8')));
      const character = project.characters.find(item => item?.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: digest(bytes), characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const inputCharacter = args.character;
      if (!inputCharacter || typeof inputCharacter !== 'object' || Array.isArray(inputCharacter) || typeof inputCharacter.id !== 'string') throw new Error('Character DNA must be a complete object with a string ID');
      const character = { ...inputCharacter, revision: 1 };
      if (character.locked !== false) throw new Error('New Character DNA must start unlocked; use studio_set_character_lock after creation if the design is ready');
      if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
      if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists in this project');
      project.characters.push(character);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), character };
    }
    case 'studio_layout_characters': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = layoutSceneCharacters(project, args, randomUUID);
      const validated = validateProject(result.project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: result.sceneId, operation: result.operation,
        changedInstances: result.changedInstances, changes: result.changes };
    }
    case 'studio_prop_interaction': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const result = applyPropInteraction(project, args, randomUUID, (character, instance, frame, handBoneId) => {
        const instanceIndex=scene.characters.indexOf(instance),instanceFallback={x:project.settings.width*(0.32+instanceIndex*0.24),y:project.settings.height*0.72,rotation:0,scaleX:1,scaleY:1};
        const evaluated = evaluateCharacterPoseAtFrame(character, instance, frame, scene.durationFrames, project.settings.fps, instanceFallback);
        const rig = buildCharacterRigReadback(character, {
          poseByBoneId: evaluated.poseByBoneId, instance, frame, instanceFallback: evaluated.instanceTransform
        });
        const bone = rig.worldSpace?.currentBones?.[handBoneId];
        if (!bone) throw new Error('Hand bone has no evaluated world-space endpoint at the requested frame');
        return { x: bone.end.x, y: bone.end.y, rotation: bone.worldAngle };
      });
      const validated = validateProject(result.project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: result.sceneId, layerId: result.layerId, objectId: result.objectId,
        instanceId: result.instanceId, handBoneId: result.handBoneId, action: result.action,
        keyframes: result.keyframes, contactPoints: result.contactPoints, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_add_character_to_scene': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const instances = scene.characters ?? [];
      if (instances.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
      const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
      if (!instanceName || instanceName.length > 120) throw new Error('Character instance name must contain 1 to 120 characters');
      const instance = {
        id: randomUUID(),
        characterId: character.id,
        name: instanceName,
        keyframes: [{
          id: randomUUID(),
          frame: 1,
          x: finiteNumber(args.x ?? project.settings.width / 2, 'Character instance x', -100000, 100000),
          y: finiteNumber(args.y ?? project.settings.height / 2, 'Character instance y', -100000, 100000),
          rotation: finiteNumber(args.rotation ?? 0, 'Character instance rotation', -360000, 360000),
          scaleX: finiteNumber(args.scaleX ?? 1, 'Character instance scaleX', 0.01, 100),
          scaleY: finiteNumber(args.scaleY ?? 1, 'Character instance scaleY', 0.01, 100),
        }],
        poseKeyframes: [],
      };
      scene.characters = [...instances, instance];
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, instance };
    }
    case 'studio_remove_character_instance': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const index = scene.characters.findIndex(item => item.id === args.instanceId);
      if (index < 0) throw new Error('Character instance not found in the target scene');
      const [removed] = scene.characters.splice(index, 1);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, removedInstanceId: removed.id, characterId: removed.characterId };
    }
    case 'studio_update_character_mesh': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
      const currentRevision = character.revision ?? 1;
      if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
      if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
      if (Buffer.byteLength(JSON.stringify(args.mesh), 'utf8') > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
      character.mesh = structuredClone(args.mesh);
      character.revision = currentRevision + 1;
      const validated = validateProject(project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
    }
    case 'studio_update_character_dna': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const index = project.characters.findIndex(item => item.id === args.characterId);
      if (index < 0) throw new Error('Character DNA not found');
      const current = project.characters[index];
      if (current.locked) throw new Error('Character is locked; explicitly unlock it with studio_set_character_lock before editing DNA');
      if (!args.character || typeof args.character !== 'object' || Array.isArray(args.character)
        || args.character.id !== current.id || args.character.locked !== current.locked) {
        throw new Error('Replacement Character DNA must preserve the character ID and current lock state');
      }
      const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
      project.characters[index] = updatedCharacter;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), character: updatedCharacter };
    }
    case 'studio_set_character_lock': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const character = project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry with the current SHA-256 and expectedLocked value');
      if (character.locked === args.locked) return { name: args.name, characterId: character.id, locked: character.locked, sha256: args.expectedSha256, unchanged: true };
      character.locked = args.locked;
      return await commitProjectMutation(args.name, bytes, path, validateProject(project));
    }
    case 'studio_create_layer': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
      const layerName = args.layerName.trim();
      if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('A layer with this name already exists in the scene');
      const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
      const layer = { id: randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
      scene.layers.push(layer);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layer };
    }
    case 'studio_create_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
      if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match the exact project canvas dimensions');
      if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
      const cel=createRasterCel({id:randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
      layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);
      const result=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...result,sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
    }
    case 'studio_read_raster_cel': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
      const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
      layer.rasterCels[index]=next;const result=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...result,sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
    }
    case 'studio_duplicate_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
      if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
      const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
      const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
      if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
      const cel=duplicateRasterCel(source,{id:randomUUID(),frame:args.targetFrame});
      if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
      layer.rasterCels.sort((a,b)=>a.frame-b.frame);
      const result=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...result,sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
    }
    case 'studio_delete_raster_cel': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256);
      const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
      const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');layer.rasterCels.splice(index,1);
      return {...(await commitProjectMutation(args.name,bytes,path,validateProject(project))),sceneId:scene.id,layerId:layer.id,deletedCelId:args.celId};
    }
    case 'studio_diff_scene_frames': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return diffSceneFrames(project, scene, args.fromFrame, args.toFrame);
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBytes=Buffer.from(rendered.rgba,'base64');
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.length>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:digest(rgbaBytes),pngSha256:digest(rendered.png)};
      if(args.includeRgba===true){if(rgbaBytes.length>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const path=safeProjectPath(args.name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_PROJECT_BYTES)throw new Error('Project file is not a permitted regular file');
      const project=validateProject(JSON.parse(await readFile(path,'utf8'))),scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:digest(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_drawing_object': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const objectCount = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
      if (objectCount >= 5000 || layer.objects.length >= 1000) throw new Error('Scene/layer drawing-object limit reached');
      const x = finiteNumber(args.x, 'Object x');
      const y = finiteNumber(args.y, 'Object y');
      const width = finiteNumber(args.width, 'Object width', 0, 100000);
      const height = finiteNumber(args.height, 'Object height', 0, 100000);
      const stroke = safeSvgColor(args.stroke ?? '#222222', 'Object stroke');
      const fill = safeSvgColor(args.fill ?? 'transparent', 'Object fill');
      const strokeWidth = finiteNumber(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000);
      const opacity = finiteNumber(args.opacity ?? 1, 'Object opacity', 0, 1);
      if (args.kind === 'path') {
        if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
        for (const point of args.points) { finiteNumber(point.x, 'Path point x'); finiteNumber(point.y, 'Path point y'); }
      } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
      if (args.kind === 'image') {
        if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
        const asset = project.assets?.find(candidate => candidate.id === args.assetId);
        if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
      } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
      const frameStart = args.frameStart === undefined ? undefined : finiteNumber(args.frameStart, 'Object frameStart', 1, scene.durationFrames);
      const frameEnd = args.frameEnd === undefined ? undefined : finiteNumber(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames);
      if (frameStart !== undefined && frameEnd !== undefined && frameStart > frameEnd) throw new Error('Object frameStart must not exceed frameEnd');
      const object = { id: randomUUID(), kind: args.kind, x, y, width, height, stroke, fill, strokeWidth, opacity,
        ...(frameStart !== undefined ? { frameStart } : {}), ...(frameEnd !== undefined ? { frameEnd } : {}),
        ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}),
        ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
      layer.objects.push(object);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, object };
    }
    case 'studio_update_drawing_object': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const object = layer.objects.find(item => item.id === args.objectId);
      if (!object) throw new Error('Drawing object not found in the target layer');
      const patch = args.patch;
      const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch must contain only supported geometry/style fields');
      const next = { ...object };
      for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
        const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
        next[key] = finiteNumber(patch[key], 'Object ' + key, limits[0], limits[1]);
      }
      if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
      if (patch.stroke !== undefined) next.stroke = safeSvgColor(patch.stroke, 'Object stroke');
      if (patch.fill !== undefined) next.fill = safeSvgColor(patch.fill, 'Object fill');
      if (patch.points !== undefined) {
        if (object.kind !== 'path') throw new Error('Only path objects may update points');
        if (!Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
        next.points = patch.points.map(point => ({ x: finiteNumber(point.x, 'Path point x'), y: finiteNumber(point.y, 'Path point y') }));
      }
      const index = layer.objects.findIndex(item => item.id === object.id);
      layer.objects[index] = next;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, object: next };
    }
    case 'studio_upsert_object_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Object keyframe frame exceeds the scene duration');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const object = layer.objects.find(item => item.id === args.objectId);
      if (!object) throw new Error('Drawing object not found in the target layer');
      const keyframes = object.keyframes ?? [];
      if (keyframes.length > 1000 || (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame))) throw new Error('Object keyframes exceed the 1,000-entry limit');
      if (new Set(keyframes.map(key => key.frame)).size !== keyframes.length) throw new Error('Existing object keyframes contain duplicate frame positions');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('An object keyframe already exists at this frame; set replaceExisting=true to replace it');
      const values = {
        x: finiteNumber(args.x, 'Keyframe x', -100000, 100000),
        y: finiteNumber(args.y, 'Keyframe y', -100000, 100000),
        rotation: finiteNumber(args.rotation, 'Keyframe rotation', -360000, 360000),
        scaleX: finiteNumber(args.scaleX, 'Keyframe scaleX', -100, 100),
        scaleY: finiteNumber(args.scaleY, 'Keyframe scaleY', -100, 100),
        opacity: finiteNumber(args.opacity, 'Keyframe opacity', 0, 1),
      };
      if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const keyframe = { id: previous?.id ?? randomUUID(), frame: args.frame, ...values,
        ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
      object.keyframes = [...keyframes.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
    }
    case 'studio_update_layer': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      const patch = args.patch;
      const allowed = new Set(['name','visible','locked','opacity','zIndex']);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch must contain supported layer metadata only');
      if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing its metadata');
      const next = { ...layer };
      if (patch.name !== undefined) {
        const name = patch.name.trim();
        if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty');
        next.name = name;
      }
      if (patch.visible !== undefined) next.visible = patch.visible;
      if (patch.locked !== undefined) next.locked = patch.locked;
      if (patch.opacity !== undefined) next.opacity = finiteNumber(patch.opacity, 'Layer opacity', 0, 1);
      if (patch.zIndex !== undefined) next.zIndex = finiteNumber(patch.zIndex, 'Layer zIndex', -100000, 100000);
      scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next;
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layer: next };
    }
    case 'studio_camera_move': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraMoveOnProject(project, args.sceneId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, moveType: result.moveType, amount: result.amount,
        startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes,
        from: result.from, to: result.to, replacedKeyframes: result.replacedKeyframes };
    }

    case 'studio_camera_shake': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraShakeOnProject(project, args.sceneId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, startFrame: result.startFrame, endFrame: result.endFrame,
        durationFrames: result.durationFrames, amplitude: result.amplitude, rotationAmplitude: result.rotationAmplitude,
        frequency: result.frequency, decay: result.decay, sampleCount: result.sampleCount,
        keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }

    case 'studio_camera_shot': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraShotOnProject(project, args.sceneId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, shotType: result.shotType, targetInstanceIds: result.targetInstanceIds,
        startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes,
        startFraming: result.startFraming, endFraming: result.endFraming, replacedKeyframes: result.replacedKeyframes };
    }

    case 'studio_camera_follow': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_upsert_camera_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Camera keyframe frame exceeds the scene duration');
      const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
      const keyframes = camera.keyframes ?? [];
      if (keyframes.length > 1000 || (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame))) throw new Error('Camera keyframes exceed the 1,000-entry limit');
      if (new Set(keyframes.map(key => key.frame)).size !== keyframes.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('A camera keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const keyframe = {
        id: previous?.id ?? randomUUID(), frame: args.frame,
        x: finiteNumber(args.x, 'Camera x', -100000, 100000),
        y: finiteNumber(args.y, 'Camera y', -100000, 100000),
        zoom: finiteNumber(args.zoom, 'Camera zoom', 0.1, 8),
        rotation: finiteNumber(args.rotation, 'Camera rotation', -360, 360),
        ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}),
      };
      scene.camera = { ...camera, keyframes: [...keyframes.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, keyframe };
    }
    case 'studio_delete_drawing_object': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found in the target scene');
      if (layer.locked) throw new Error('Target layer is locked');
      const index = layer.objects.findIndex(item => item.id === args.objectId);
      if (index < 0) throw new Error('Drawing object not found in the target layer');
      const [deleted] = layer.objects.splice(index, 1);
      const validated = validateProject(project);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
    }
    case 'studio_manage_character_pose_library': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = manageCharacterPoseLibrary(project, args, () => randomUUID());
      const saved = await commitProjectMutation(args.name, bytes, path, validateProject(result.project));
      return { ...saved, ...result.result };
    }
    case 'studio_set_character_mouth_keyframes': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Scene character instance not found');
      if(!Array.isArray(args.keyframes)||args.keyframes.length>1000)throw new Error('Mouth keyframes must be an array of at most 1,000 entries');
      if(args.keyframes.some(key=>!Number.isInteger(key.frame)||key.frame<1||key.frame>scene.durationFrames))throw new Error('Mouth keyframe frame must be inside the scene duration');
      instance.mouthKeyframes=[...args.keyframes].sort((a,b)=>a.frame-b.frame);
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));
      return {...saved,sceneId:scene.id,instanceId:instance.id,mouthKeyframes:instance.mouthKeyframes,mouthKeyCount:instance.mouthKeyframes.length};
    }
    case 'studio_set_character_pose_by_name': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');if(args.frame>scene.durationFrames)throw new Error('Pose keyframe frame exceeds the scene duration');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Scene character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character DNA has no skeleton rig');
      if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
      const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
      const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Pose rotation for '+bone.name+' must be within ['+bone.minRotation+', '+bone.maxRotation+'] degrees');pose[bone.id]=angle;}
      const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Character pose keyframes exceed the 1,000-entry limit');
      if(index>=0&&args.replaceExisting!==true)throw new Error('A pose keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
      if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,instanceId:instance.id,keyframe};
    }
    case 'studio_batch_edit_character_timeline': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
      for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,instanceId:instance.id,trackResults};
    }
    case 'studio_batch_edit_layer_timeline': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      if(layer.locked)throw new Error('Target layer is locked');
      const object=layer.objects.find(item=>item.id===args.objectId);if(!object)throw new Error('Drawing object not found in the target layer');
      const edit=applyTimelineRangeEdit(object.keyframes??[],args,scene.durationFrames,()=>randomUUID());object.keyframes=edit.keys;
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,layerId:layer.id,objectId:object.id,trackResult:edit};
    }
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_rig_constraints':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant': {
      const {path,bytes,project}=await readProjectForMutation(args.name,args.expectedSha256),scene=project.scenes.find(item=>item.id===args.sceneId);
      if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
      let result={};
      if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;result={layer:args.layer,layerCount:layers.length};}
      else if(args.settings){instance.secondaryMotion=args.settings;result={secondaryMotion:args.settings};}
      else if(args.constraints){validateRigConstraints(character.skeleton,args.constraints);for(const constraint of args.constraints)if((constraint.startFrame??1)>scene.durationFrames||(constraint.endFrame??scene.durationFrames)>scene.durationFrames)throw new Error('Constraint range exceeds scene duration');instance.constraints=args.constraints;result={constraints:instance.constraints,constraintCount:instance.constraints.length};}
      else if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found in selected track');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;result={keyframe:key};}
      else {if(!character.skeleton)throw new Error('Character DNA has no skeleton');const rig=getProportionAdjustedRig(character);const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires a direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);result={keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};}
      const saved=await commitProjectMutation(args.name,bytes,path,validateProject(project));return {...saved,sceneId:scene.id,instanceId:instance.id,...result};
    }
    case 'studio_upsert_character_pose_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Pose keyframe frame exceeds the scene duration');
      const instance = scene.characters.find(item => item.id === args.instanceId);
      if (!instance) throw new Error('Scene character instance not found');
      const character = project.characters.find(item => item.id === instance.characterId);
      if (!character) throw new Error('Character DNA referenced by the scene is missing');
      if (!character.skeleton) throw new Error('Character DNA has no skeleton rig');
      if (!args.pose || typeof args.pose !== 'object' || Array.isArray(args.pose)) throw new Error('Pose must be an object keyed by bone IDs');
      const entries = Object.entries(args.pose);
      if (entries.length > 256) throw new Error('Pose exceeds the 256-bone rotation limit');
      const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
      for (const [boneId, angle] of entries) {
        const bone = bones.get(boneId);
        if (!bone) throw new Error('Pose references an unknown skeleton bone: ' + boneId);
        if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) {
          throw new Error('Pose rotation for bone ' + boneId + ' must be within [' + bone.minRotation + ', ' + bone.maxRotation + '] degrees');
        }
      }
      const keyframes = instance.poseKeyframes ?? [];
      if (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame)) throw new Error('Character pose keyframes exceed the 1,000-entry limit');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('A pose keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const next = {
        id: previous?.id ?? randomUUID(),
        frame: args.frame,
        pose: Object.fromEntries(entries),
        ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}),
      };
      if (existingIndex >= 0) keyframes[existingIndex] = next;
      else keyframes.push(next);
      instance.poseKeyframes = keyframes.sort((a, b) => a.frame - b.frame);
      const validated = validateProject(project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: scene.id, instanceId: instance.id, keyframe: next };
    }
    case 'studio_animate_transform': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_generate_character_cycle': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = generateCharacterCycleOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, cycleType: result.cycleType,
        startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames,
        speed: result.speed, stride: result.stride, sampleCount: result.sampleCount, keyframes: result.keyframes,
        poseKeyframes: result.poseKeyframes, replacedTransformKeyframes: result.replacedTransformKeyframes,
        replacedPoseKeyframes: result.replacedPoseKeyframes };
    }
    case 'studio_animate_path': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = animatePathOnProject(project, args.sceneId, args.instanceId, args);
      const saved = await commitProjectMutation(args.name, bytes, path, result.project);
      return { ...saved, sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame,
        durationFrames: result.durationFrames, sampleCount: result.sampleCount, interpolation: result.interpolation,
        autoOrient: result.autoOrient, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
    }
    case 'studio_upsert_character_transform_keyframe': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      if (args.frame > scene.durationFrames) throw new Error('Character transform keyframe frame exceeds the scene duration');
      const instance = scene.characters.find(item => item.id === args.instanceId);
      if (!instance) throw new Error('Scene character instance not found');
      if (!project.characters.some(character => character.id === instance.characterId)) throw new Error('Character DNA referenced by the scene is missing');
      const keyframes = instance.keyframes ?? [];
      if (keyframes.length >= 1000 && !keyframes.some(key => key.frame === args.frame)) throw new Error('Character transform keyframes exceed the 1,000-entry limit');
      const existingIndex = keyframes.findIndex(key => key.frame === args.frame);
      if (existingIndex >= 0 && args.replaceExisting !== true) throw new Error('A character transform keyframe already exists at this frame; set replaceExisting=true to replace it');
      const previous = existingIndex >= 0 ? keyframes[existingIndex] : null;
      const next = {
        id: previous?.id ?? randomUUID(),
        frame: args.frame,
        x: finiteNumber(args.x, 'Character transform x'),
        y: finiteNumber(args.y, 'Character transform y'),
        rotation: finiteNumber(args.rotation, 'Character transform rotation', -360000, 360000),
        scaleX: finiteNumber(args.scaleX, 'Character transform scaleX', -100, 100),
        scaleY: finiteNumber(args.scaleY, 'Character transform scaleY', -100, 100),
      };
      if (existingIndex >= 0) keyframes[existingIndex] = next;
      else keyframes.push(next);
      instance.keyframes = keyframes.sort((a, b) => a.frame - b.frame);
      const validated = validateProject(project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, sceneId: scene.id, instanceId: instance.id, keyframe: next };
    }
    case 'studio_read_project': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Project entry must be a regular file');
      if (info.size > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 64 MiB MCP read limit');
      const file = await readFile(path);
      if (file.length > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 64 MiB MCP read limit');
      const project = validateProject(JSON.parse(file.toString('utf8')));
      return { name: args.name, project, sha256: digest(file) };
    }
    case 'studio_create_scene_template': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const result = createSceneTemplate(project, args, randomUUID);
      const validated = validateProject(result.project);
      const saved = await commitProjectMutation(args.name, bytes, path, validated);
      return { ...saved, scene: { id: result.scene.id, name: result.scene.name, durationFrames: result.scene.durationFrames,
        template: result.template, layers: result.layerCount, objects: result.objectCount,
        characterInstances: result.createdCharacterInstances } };
    }
    case 'studio_create_scene_from_plan': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const scene = validateDirectorScenePlan(args.plan, project);
      project.scenes.push(scene);
      const saved = await commitProjectMutation(args.name, bytes, path, project);
      return { ...saved, scene: { id: scene.id, name: scene.name, durationFrames: scene.durationFrames, layers: scene.layers.length, objects: scene.layers.reduce((sum, layer) => sum + layer.objects.length, 0) } };
    }
    case 'studio_render_scene_svg': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const rendered = renderSceneFrameSvg(project, scene, args.frame ?? 1);
      return { sceneId: scene.id, sceneName: scene.name, fps: project.settings.fps, ...rendered };
    }
    case 'studio_render_scene_to_mp4': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const fromFrame = args.fromFrame ?? 1, toFrame = args.toFrame ?? scene.durationFrames;
      if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 1 || toFrame < fromFrame || toFrame > scene.durationFrames) throw new Error('Render frame range must be an inclusive interval inside the scene duration');
      return await renderSceneToWorker(project, scene, args.name, args.timeoutMs, fromFrame, toFrame);
    }
    case 'studio_list_render_takes': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      if (!project.scenes.some(scene => scene.id === args.sceneId)) throw new Error('Scene not found');
      return { name: args.name, ...await readRenderTakeManifest(args.name, args.sceneId) };
    }
    case 'render_job_download': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      if (!project.scenes.some(scene => scene.id === args.sceneId)) throw new Error('Scene not found in the selected project');
      const output = await downloadWorkerJobOutput(args.jobId, args.name, args.sceneId);
      await workerRequest('/v1/jobs/' + safeJobId(args.jobId), { method: 'DELETE' }).catch(() => {});
      return output;
    }
    case 'studio_write_project': {
      const path = safeProjectPath(args.name);
      const content = Buffer.from(args.content ?? '', 'utf8');
      if (content.length > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 64 MiB MCP write limit');
      const project = validateProject(JSON.parse(content.toString('utf8')));
      const entryInfo = await lstat(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (entryInfo && (!entryInfo.isFile() || entryInfo.isSymbolicLink())) throw new Error('Project entry must be a regular file');
      if (entryInfo && entryInfo.size > MAX_PROJECT_BYTES) throw new Error('Existing project exceeds the 64 MiB limit');
      const existing = entryInfo ? await readFile(path) : null;
      if (existing && (!args.expectedSha256 || digest(existing) !== args.expectedSha256)) {
        throw new Error('Project changed since it was read; fetch it again and retry with the new expectedSha256');
      }
      if (existing) {
        const previousProject = validateProject(JSON.parse(existing.toString('utf8')));
        const nextCharacters = new Map(project.characters.map(character => [character.id, character]));
        for (const previousCharacter of previousProject.characters) {
          if (!previousCharacter.locked) continue;
          const nextCharacter = nextCharacters.get(previousCharacter.id);
          if (!nextCharacter || !isDeepStrictEqual(previousCharacter, nextCharacter)) {
            throw new Error('Project write cannot alter or remove locked Character DNA; use studio_set_character_lock first');
          }
        }
      }
      if (!existing && args.expectedSha256) throw new Error('Project does not exist; omit expectedSha256 to create it');
      if (existing) await snapshotProject(args.name, existing);
      const serialized = Buffer.from(JSON.stringify(project, null, 2));
      await saveAtomic(path, serialized);
      return { name: args.name, sha256: digest(serialized), bytes: serialized.length, snapshotCreated: Boolean(existing) };
    }
    case 'studio_list_project_revisions': {
      const directory = await historyDirectory(args.name);
      const entries = await readdir(directory, { withFileTypes: true });
      const revisions = [];
      for (const entry of entries) {
        if (!entry.isFile() || !/^[0-9a-f-]{36}\.rimanim$/i.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) continue;
        const bytes = await readFile(path);
        revisions.push({ revisionId: entry.name.slice(0, -8), sha256: digest(bytes), bytes: info.size, createdAt: info.mtime.toISOString() });
      }
      revisions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { name: args.name, revisions };
    }
    case 'studio_restore_project_revision': {
      const path = safeProjectPath(args.name);
      if (typeof args.revisionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.revisionId)) {
        throw new Error('Invalid project revision ID');
      }
      const currentInfo = await lstat(path);
      if (!currentInfo.isFile() || currentInfo.isSymbolicLink() || currentInfo.size > MAX_PROJECT_BYTES) throw new Error('Current project is not a permitted regular file');
      const current = await readFile(path);
      if (digest(current) !== args.expectedSha256) throw new Error('Current project changed; read it again before restoring a revision');
      const directory = await historyDirectory(args.name);
      const revisionPath = join(directory, args.revisionId + '.rimanim');
      const revisionInfo = await lstat(revisionPath);
      if (!revisionInfo.isFile() || revisionInfo.isSymbolicLink() || revisionInfo.size > MAX_PROJECT_BYTES) throw new Error('Revision is not a permitted regular file');
      const revision = await readFile(revisionPath);
      const project = validateProject(JSON.parse(revision.toString('utf8')));
      await snapshotProject(args.name, current);
      const serialized = Buffer.from(JSON.stringify(project, null, 2));
      await saveAtomic(path, serialized);
      return { name: args.name, restoredRevisionId: args.revisionId, sha256: digest(serialized), bytes: serialized.length };
    }
    case 'render_queue_list': {
      const queue = await workerRequest('/v1/jobs');
      return {
        ...queue,
        jobs: (queue.jobs ?? []).map(job => ({
          ...job,
          downloadUrl: job.downloadUrl ? new URL(job.downloadUrl, workerUrl).toString() : null,
          downloadRequiresBearerToken: true,
        })),
      };
    }
    case 'render_job_status': {
      const job = await workerRequest('/v1/jobs/' + safeJobId(args.jobId));
      return {
        ...job,
        downloadUrl: job.downloadUrl ? new URL(job.downloadUrl, workerUrl).toString() : null,
        downloadRequiresBearerToken: true,
      };
    }
    case 'render_job_retry':
      return await workerRequest('/v1/jobs/' + safeJobId(args.jobId) + '/retry', { method: 'POST' });
    case 'render_job_cancel':
      return await workerRequest('/v1/jobs/' + safeJobId(args.jobId), { method: 'DELETE' });
    case 'render_worker_health': {
      if (!workerUrl) throw new Error('RIM_RENDER_WORKER_URL is not configured');
      const response = await fetch(workerUrl + '/healthz', { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Render worker health check failed: HTTP ' + response.status);
      return await response.json();
    }
    case 'studio_ai_director_plan': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      return buildDirectorPlan(project, args.sceneId);
    }
    case 'studio_analyze_scene_quality': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const bytes = await readFile(path);
      const project = validateProject(JSON.parse(bytes.toString('utf8')));
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return buildSceneReviewPack({
        project, scene, sceneId: scene.id, sceneRevision: digest(bytes), sampleCount: args.sampleCount ?? 8,
        renderFrame: frame => renderSceneFramePng(project, scene, frame),
      });
    }
    case 'studio_quality_repair_plan': {
      if (Buffer.byteLength(args.reportJson, 'utf8') > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      if (!/^[0-9a-f]{64}$/.test(args.sceneRevision)) throw new Error('sceneRevision must be a SHA-256 hex digest');
      if (report.sceneRevision !== args.sceneRevision) throw new Error('QC report revision does not match sceneRevision');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const path = safeProjectPath(args.name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_PROJECT_BYTES) throw new Error('Project file is not a permitted regular file');
      const project = validateProject(JSON.parse(await readFile(path, 'utf8')));
      return (project.motionLibrary ?? []).map(clip => ({
        id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames,
        loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length,
        poseKeyframeCount: clip.poseKeyframes.length,
      }));
    }
    case 'studio_save_motion_clip': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const validated = validateProject(saveMotionClip(project, args.clip));
      const clip = validated.motionLibrary.find(item => item.id === args.clip.id);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), clip };
    }
    case 'studio_apply_motion_clip': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const updated = applyMotionClipToProject(project, args.sceneId, args.instanceId, args.clipId, args.startFrame, {
        loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true,
      });
      const validated = validateProject(updated);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const { path, bytes, project } = await readProjectForMutation(args.name, args.expectedSha256);
      const updated = deleteMotionClip(project, args.clipId);
      const validated = validateProject(updated);
      return { ...(await commitProjectMutation(args.name, bytes, path, validated)), deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await taskStore.create({ projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await taskStore.get(args.taskId);
    case 'studio_task_start_stage':
      return await taskStore.startStage(args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await taskStore.completeStage(args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await taskStore.failStage(args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await taskStore.cancel(args.taskId, args.expectedRevision);
    case 'distributed_render_enqueue': {
      const allowedOwnerId = process.env.RIM_MCP_CLOUD_OWNER_ID;
      if (!allowedOwnerId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(allowedOwnerId) || args.ownerId !== allowedOwnerId) throw new Error('ownerId must match the valid RIM_MCP_CLOUD_OWNER_ID bound to this MCP instance');
      const safeSegment = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(value) && !value.includes('..');
      const expectedPrefix = args.ownerId + '/' + args.projectId + '/' + args.sceneId + '/';
      if (!safeSegment(args.projectId) || !safeSegment(args.sceneId) || !args.inputPrefix.startsWith(expectedPrefix) || !args.outputPrefix.startsWith(expectedPrefix)) throw new Error('Render prefixes must belong to the configured owner, project and scene');
      const payload = { ownerId: args.ownerId, inputPrefix: args.inputPrefix, outputPrefix: args.outputPrefix, width: args.width, height: args.height, fps: args.fps, frameCount: args.frameCount };
      if (args.maxOutputBytes !== undefined) payload.maxOutputBytes = args.maxOutputBytes;
      return await getDistributedQueue().enqueue({ projectId: args.projectId, sceneId: args.sceneId, idempotencyKey: args.ownerId + ':' + args.idempotencyKey, payload, priority: args.priority ?? 0, maxAttempts: args.maxAttempts ?? 3 });
    }
    case 'distributed_render_status': {
      const allowedOwnerId = process.env.RIM_MCP_CLOUD_OWNER_ID;
      if (!allowedOwnerId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(allowedOwnerId)) throw new Error('A valid RIM_MCP_CLOUD_OWNER_ID is required to scope distributed render status');
      const job = await getDistributedQueue().get(args.jobId);
      if (job.payload?.ownerId !== allowedOwnerId) throw new Error('Distributed render job not found for this MCP owner');
      return job;
    }
    case 'distributed_render_cancel': {
      const allowedOwnerId = process.env.RIM_MCP_CLOUD_OWNER_ID;
      if (!allowedOwnerId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(allowedOwnerId)) throw new Error('A valid RIM_MCP_CLOUD_OWNER_ID is required to scope distributed render cancellation');
      const queue = getDistributedQueue();
      const job = await queue.get(args.jobId);
      if (job.payload?.ownerId !== allowedOwnerId) throw new Error('Distributed render job not found for this MCP owner');
      return await queue.cancel(args.jobId, allowedOwnerId);
    }
    default:
      throw new Error('Unknown tool: ' + name);
  }
}


// Project mutations are serialized per filename for the lifetime of this MCP process.
// The SHA-256 check must run inside this queue, not before it, to prevent lost updates.
const PROJECT_MUTATION_TOOLS = new Set([
  'studio_write_project',
  'studio_register_asset',
  'studio_set_scene_asset',
  'studio_create_character_dna',
  'studio_add_character_to_scene',
  'studio_remove_character_instance',
  'studio_update_character_dna',
  'studio_set_character_lock',
  'studio_create_layer',
  'studio_update_layer',
  'studio_upsert_camera_keyframe',
  'studio_delete_drawing_object',
  'studio_create_drawing_object',
  'studio_create_raster_cel',
  'studio_duplicate_raster_cel',
  'studio_patch_raster_cel',
  'studio_brush_raster_cel',
  'studio_batch_raster_strokes',
  'studio_fill_raster_cel',
  'studio_delete_raster_cel',
  'studio_update_drawing_object',
  'studio_upsert_object_keyframe',
  'studio_upsert_character_pose_keyframe',
  'studio_upsert_character_transform_keyframe',
  'studio_animate_transform',
  'studio_animate_pose_clip',
  'studio_animate_path',
  'studio_generate_character_cycle',
  'studio_camera_shot',
  'studio_camera_move',
  'studio_camera_shake',
  'studio_camera_follow',
  'studio_create_scene_from_plan',
  'studio_save_motion_clip',
  'studio_apply_motion_clip',
  'studio_delete_motion_clip',
  'studio_restore_project_revision',
  'studio_set_character_reference_asset',
  // Keep every project-writing timeline/rig operation inside the same per-file
  // optimistic-concurrency queue. These tools previously bypassed serialization,
  // allowing simultaneous edits to read the same revision and overwrite each other.
  'studio_batch_edit_character_timeline',
  'studio_batch_edit_layer_timeline',
  'studio_set_character_pose_by_name',
  'studio_set_character_mouth_keyframes',
  'studio_audio_set_lipsync',
  'studio_audio_align_lipsync_from_transcript',
  'studio_audio_generate_ducking',
  'studio_audio_create_dialogue_block',
  'studio_audio_create_track',
  'studio_audio_update_track',
  'studio_audio_delete_track',
  'studio_audio_create_clip',
  'studio_audio_update_clip',
  'studio_audio_delete_clip',
  'studio_audio_batch_update_clips',
  'studio_audio_attach_voiceover',
  'studio_manage_character_pose_library',
  'studio_update_character_mesh',
  'studio_upsert_animation_layer',
  'studio_set_secondary_motion',
  'studio_set_rig_constraints',
  'studio_set_bezier_curve',
  'studio_solve_character_ik',
]);
const projectMutationQueues = new Map();

async function callTool(name, args = {}) {
  if (!PROJECT_MUTATION_TOOLS.has(name) || typeof args?.name !== 'string') {
    return callToolUnlocked(name, args);
  }
  const key = safeProjectPath(args.name);
  const previous = projectMutationQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => callToolUnlocked(name, args));
  projectMutationQueues.set(key, current);
  try {
    return await current;
  } finally {
    if (projectMutationQueues.get(key) === current) projectMutationQueues.delete(key);
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
async function dispatch(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const { id, method, params = {} } = message;
  if (method.startsWith('notifications/')) return null;
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: getMcpRegistryVersion(tools, SERVER_VERSION) } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools, _meta: { registryVersion: getMcpRegistryVersion(tools, SERVER_VERSION) } } };
  if (method === 'tools/call') {
    try {
      const value = await callTool(params.name, params.arguments ?? {});
      if (params.name === 'studio_read_asset' && value?.asset?.dataBase64) {
        const { dataBase64, ...metadata } = value.asset;
        const mediaType = value.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
        return { jsonrpc: '2.0', id, result: { content: [
          { type: mediaType, data: dataBase64, mimeType: value.asset.mimeType },
          { type: 'text', text: JSON.stringify({ asset: metadata }) },
        ], isError: false } };
      }
      if ((params.name === 'studio_get_frame' || params.name === 'studio_render_frame_readback') && value?.pngBase64) {
        const { pngBase64, ...metadata } = value;
        return { jsonrpc: '2.0', id, result: { content: [
          { type: 'image', data: pngBase64, mimeType: 'image/png' },
          { type: 'text', text: JSON.stringify(metadata) },
        ], isError: false } };
      }
      if (params.name === 'studio_get_frames' && Array.isArray(value?.frames)) {
        const content = value.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
        content.push({ type: 'text', text: JSON.stringify({ ...value, frames: value.frames.map(({ pngBase64, ...frame }) => frame) }) });
        return { jsonrpc: '2.0', id, result: { content, isError: false } };
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false } };
    } catch (error) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
}
async function handle(message) {
  const response = await dispatch(message);
  if (response) send(response);
}
function httpJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}
function bearerRole(req, tokens) {
  const supplied = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!supplied) return null;
  const matches = (expected) => {
    if (typeof expected !== 'string' || !expected) return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(supplied);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  if (matches(tokens.admin)) return 'admin';
  if (matches(tokens.write)) return 'write';
  if (matches(tokens.read)) return 'read';
  return null;
}
async function readHttpJson(req, maxBytes = 70 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('MCP request body exceeds the configured limit');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Malformed JSON-RPC request'); }
}
export function createMcpHttpServer(options = {}) {
  // RIM_MCP_TOKEN remains a backwards-compatible full-access credential.
  // Split credentials allow deployments to issue read-only and write-capable clients.
  const tokens = {
    admin: options.token ?? process.env.RIM_MCP_TOKEN ?? '',
    read: options.readToken ?? process.env.RIM_MCP_READ_TOKEN ?? '',
    write: options.writeToken ?? process.env.RIM_MCP_WRITE_TOKEN ?? '',
  };
  const configured = Object.entries(tokens).filter(([, value]) => value);
  const weakToken = configured.find(([, value]) => value.length < 32);
  if (weakToken) throw new Error(weakToken[0] + ' must contain at least 32 characters');
  if (new Set(configured.map(([, value]) => value)).size !== configured.length) {
    throw new Error('MCP admin, read and write tokens must be distinct');
  }
  const originInput = options.allowedOrigins ?? process.env.RIM_MCP_ALLOWED_ORIGINS ?? '';
  const allowedOrigins = new Set((Array.isArray(originInput) ? originInput : String(originInput).split(','))
    .map(value => String(value).trim()).filter(Boolean));
  return createServer(async (req, res) => {
    try {
      const origin = req.headers.origin;
      if (origin) {
        if (!allowedOrigins.has(origin)) return httpJson(res, 403, { error: 'Origin is not allowed' });
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
        res.setHeader('access-control-allow-headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version');
        res.setHeader('access-control-max-age', '600');
        res.setHeader('vary', 'Origin');
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/healthz') return httpJson(res, 200, { status: 'ok', service: SERVER_NAME, transport: 'streamable-http' });
      if (req.method === 'OPTIONS') {
        if (!origin) return httpJson(res, 400, { error: 'CORS preflight requires Origin' });
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      if (url.pathname === '/mcp' && req.method !== 'POST') {
        res.setHeader('allow', 'POST, OPTIONS');
        return httpJson(res, 405, { error: 'This stateless MCP endpoint accepts POST requests only; SSE streaming and session deletion are not enabled' });
      }
      if (req.method !== 'POST' || url.pathname !== '/mcp') return httpJson(res, 404, { error: 'Route not found' });
      const role = bearerRole(req, tokens);
      if (!role) return httpJson(res, 401, { error: 'Unauthorized' });
      if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
        return httpJson(res, 415, { error: 'MCP requests must use application/json' });
      }
      const accept = String(req.headers.accept ?? '');
      if ((!accept.includes('application/json') && accept !== '*/*') ||
          (accept.includes('text/event-stream') && !accept.includes('application/json'))) {
        return httpJson(res, 406, { error: 'This stateless transport returns application/json; Accept must include application/json' });
      }
      const requestedVersion = req.headers['mcp-protocol-version'];
      if (requestedVersion && requestedVersion !== PROTOCOL_VERSION) {
        return httpJson(res, 400, { error: 'Unsupported MCP-Protocol-Version' });
      }
      const message = await readHttpJson(req);
      if (role === 'read' && message?.method === 'tools/call' &&
          !isReadOnlyTool(message?.params?.name)) {
        return httpJson(res, 403, { error: 'This MCP credential is read-only; a write-capable token is required for this tool' });
      }
      res.setHeader('MCP-Protocol-Version', PROTOCOL_VERSION);
      const response = await dispatch(message);
      if (!response) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        return res.end();
      }
      // A read credential must not discover write-capable tools through tools/list.
      // Invocation is still independently guarded above; this keeps discovery aligned
      // with the same least-privilege boundary.
      if (role === 'read' && message?.method === 'tools/list' && Array.isArray(response.result?.tools)) {
        const visibleTools = response.result.tools.filter(tool => isReadOnlyTool(tool.name));
        response.result.tools = visibleTools;
        if (response.result._meta && typeof response.result._meta === 'object') {
          response.result._meta.registryVersion = getMcpRegistryVersion(visibleTools, SERVER_VERSION);
        }
      }
      return httpJson(res, 200, response);
    } catch (error) {
      return httpJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.RIM_MCP_TRANSPORT === 'http') {
    const tokens = ['RIM_MCP_TOKEN', 'RIM_MCP_READ_TOKEN', 'RIM_MCP_WRITE_TOKEN']
      .map(name => [name, process.env[name] ?? '']).filter(([, value]) => value);
    const invalid = tokens.find(([, value]) => value.length < 32);
    const duplicate = new Set(tokens.map(([, value]) => value)).size !== tokens.length;
    if (!tokens.length || invalid || duplicate) {
      process.stderr.write(invalid
        ? invalid[0] + ' must contain at least 32 characters for HTTP transport\\n'
        : duplicate ? 'MCP admin, read and write tokens must be distinct\\n'
          : 'Configure at least one MCP token (RIM_MCP_TOKEN, RIM_MCP_READ_TOKEN or RIM_MCP_WRITE_TOKEN)\\n');
      process.exitCode = 1;
    } else {
      const server = createMcpHttpServer();
      const port = Number(process.env.PORT ?? process.env.RIM_MCP_PORT ?? 8788);
      server.listen(port, process.env.HOST ?? '0.0.0.0', () => {
        process.stderr.write('RIM MCP HTTP server listening on ' + port + '\n');
      });
    }
  } else {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of input) {
      if (!line.trim()) continue;
      try { await handle(JSON.parse(line)); }
      catch (error) { process.stderr.write('RIM MCP protocol error: ' + (error instanceof Error ? error.message : String(error)) + '\n'); }
    }
  }
}

export function isProjectMutationTool(name) {
  return PROJECT_MUTATION_TOOLS.has(name);
}

export { callTool, handle, tools, safeProjectPath, validateProject, isReadOnlyTool };

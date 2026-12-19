import { Buffer } from 'node:buffer';
import { getMcpRegistryVersion } from './_shared/src/core/mcpRegistryVersion.mjs';
import { diffSceneFrames } from './_shared/src/animation/sceneDiff.mjs';
import { buildAssetRecord, verifyAssetRecord, publicAssetMetadata, MAX_PROJECT_ASSETS } from './_shared/src/core/assetPipeline.mjs';
import { projectSchema } from './projectSchema.mjs';
import { createStarterCharacterProject } from './starterProject.mjs';
import { createRasterCel, readRasterCel, duplicateRasterCel, patchRasterCel, strokeRasterCel, batchStrokeRasterCel, fillRasterCel, diffRgbaFrames } from './_shared/src/core/rasterCel.mjs';
import { renderSceneFramePng } from './_shared/services/mcp-server/headlessRenderer.mjs';
import { buildDirectorPlan } from './directorPlanner.mjs';
import { planMinimalRepairs } from './qualityRepair.mjs';
import { applyMotionClipToProject, deleteMotionClip, saveMotionClip, animateTransformOnProject, cameraFollowOnProject } from './motionLibrary.mjs';
import { cancelRemoteTask, completeRemoteTaskStage, createRemoteTask, failRemoteTaskStage, getRemoteTask, startRemoteTaskStage, REMOTE_TASK_STAGES } from './taskStore.mjs';

const BUCKET = 'rim-projects';
const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.rimanim$/;
const SHA256 = /^[0-9a-f]{64}$/;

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
function buildCharacterRigReadback(character) {
  const rig = character?.skeleton;
  if (!rig?.bones?.length) throw new Error('Character DNA has no skeleton rig');
  const bones = rig.bones;
  const byId = new Map(bones.map(bone => [bone.id, bone]));
  const childrenById = new Map(bones.map(bone => [bone.id, []]));
  for (const bone of bones) if (bone.parentId) childrenById.get(bone.parentId)?.push(bone.id);
  const evaluate = pose => {
    const cache = new Map();
    const visit = id => {
      if (cache.has(id)) return cache.get(id);
      const bone = byId.get(id);
      if (!bone) throw new Error('Rig hierarchy references a missing parent: ' + id);
      const parent = bone.parentId ? visit(bone.parentId) : null;
      const localRotation = pose ? (pose[id] ?? bone.rotation) : 0;
      const worldAngle = (parent?.worldAngle ?? 0) + bone.restAngle + localRotation;
      const start = parent
        ? { x: parent.start.x + Math.cos(parent.worldAngle * Math.PI / 180) * byId.get(bone.parentId).length * (bone.attachment ?? 1),
            y: parent.start.y + Math.sin(parent.worldAngle * Math.PI / 180) * byId.get(bone.parentId).length * (bone.attachment ?? 1) }
        : { x: 0, y: 0 };
      const end = { x: start.x + Math.cos(worldAngle * Math.PI / 180) * bone.length,
        y: start.y + Math.sin(worldAngle * Math.PI / 180) * bone.length };
      const result = { start, end, worldAngle, localRotation };
      cache.set(id, result);
      return result;
    };
    for (const bone of bones) visit(bone.id);
    return cache;
  };
  const restWorld = evaluate(null);
  const defaultPose = Object.fromEntries(bones.map(bone => [bone.id, bone.rotation]));
  const defaultWorld = evaluate(defaultPose);
  const describe = (bone, depth, ancestors) => {
    const childIds = childrenById.get(bone.id) ?? [];
    const path = [...ancestors, bone.name];
    return { ...bone, parentName: bone.parentId ? byId.get(bone.parentId)?.name ?? null : null,
      children: childIds.map(id => byId.get(id).name), childIds, depth, chainPath: path,
      restWorld: restWorld.get(bone.id), defaultWorld: defaultWorld.get(bone.id),
      hierarchy: childIds.map(id => describe(byId.get(id), depth + 1, path)) };
  };
  const roots = bones.filter(bone => !bone.parentId);
  return {
    rootBoneId: rig.rootBoneId,
    coordinateSystem: { xAxis: 'right', yAxis: 'down', positiveRotation: 'clockwise', angleUnit: 'degrees', worldOrigin: 'character-root' },
    restPose: Object.fromEntries(bones.map(bone => [bone.id, bone.restAngle])),
    defaultPose,
    bones: bones.map(bone => ({
      ...bone,
      parentName: bone.parentId ? byId.get(bone.parentId)?.name ?? null : null,
      children: (childrenById.get(bone.id) ?? []).map(id => byId.get(id).name),
      childIds: childrenById.get(bone.id) ?? [],
      depth: (() => { let n = 0, current = bone; while (current.parentId) { n++; current = byId.get(current.parentId); } return n; })(),
      chainPath: (() => { const path = []; let current = bone; while (current) { path.unshift(current.name); current = current.parentId ? byId.get(current.parentId) : null; } return path; })(),
      restWorld: restWorld.get(bone.id), defaultWorld: defaultWorld.get(bone.id),
    })),
    hierarchy: roots.map(root => describe(root, 0, [])),
  };
}

function evaluateCharacterPoseAtFrame(character, instance, requestedFrame, durationFrames, fps = 24) {
  const rig=character?.skeleton;if(!rig?.bones?.length)throw new Error('Character DNA has no skeleton rig');
  if(!Number.isInteger(requestedFrame)||requestedFrame<1||requestedFrame>durationFrames)throw new Error('Pose evaluation frame must be inside the scene duration');
  const byId=new Map(rig.bones.map(bone=>[bone.id,bone]));
  const ease=(value,mode)=>{const match=typeof mode==='string'&&/^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);if(match){const [x1,y1,x2,y2]=match.slice(1).map(Number),c=(t,a,b)=>3*(1-t)*(1-t)*t*a+3*(1-t)*t*t*b+t*t*t;let t=value,lo=0,hi=1;for(let i=0;i<24;i++){const x=c(t,x1,x2);if(Math.abs(x-value)<1e-7)break;if(x<value)lo=t;else hi=t;t=(lo+hi)/2;}return c(t,y1,y2);}return mode==='ease-in'?value*value:mode==='ease-out'?1-(1-value)**2:mode==='ease-in-out'?(value<.5?2*value*value:1-((-2*value+2)**2)/2):value;};
  const sample=(keys,base)=>{const ordered=[...(keys??[])].sort((a,b)=>a.frame-b.frame);for(const key of ordered)for(const [id,angle] of Object.entries(key.pose??[])){const bone=byId.get(id);if(!bone||!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Pose keyframe violates bone identity or joint limits: '+id);}if(!ordered.length)return{...base};const a=ordered[0],last=ordered.at(-1);if(requestedFrame<=a.frame)return{...base,...a.pose};if(requestedFrame>=last.frame)return{...base,...last.pose};const i=ordered.findIndex(k=>k.frame>=requestedFrame),left=ordered[i-1],right=ordered[i],t=ease((requestedFrame-left.frame)/(right.frame-left.frame),left.easing),out={};for(const bone of rig.bones){const x=left.pose?.[bone.id]??base[bone.id]??bone.rotation,y=right.pose?.[bone.id]??base[bone.id]??bone.rotation,delta=((y-x+540)%360)-180;out[bone.id]=x+delta*t;}return out;};
  const base=Object.fromEntries(rig.bones.map(bone=>[bone.id,bone.rotation]));let pose=sample(instance.poseKeyframes,base);
  for(const layer of instance.animationLayers??[]){if(!layer.enabled||layer.weight===0||!layer.poseKeyframes?.length)continue;const p=sample(layer.poseKeyframes,base),w=layer.weight;for(const id of new Set((layer.poseKeyframes??[]).flatMap(key=>Object.keys(key.pose??{})))){const v=p[id]??base[id]??byId.get(id)?.rotation??0;const current=pose[id]??base[id]??0,delta=((v-current+540)%360)-180;pose[id]=layer.mode==='additive'?current+v*w:current+delta*w;}}
  for(const setting of instance.secondaryMotion??[]){if(!Number.isFinite(setting.amplitude)||setting.amplitude<0||setting.amplitude>20||!Number.isFinite(setting.frequency)||setting.frequency<=0||setting.frequency>8)throw new Error('Invalid secondary motion setting');for(const id of setting.boneIds?.length?setting.boneIds:rig.bones.map(b=>b.id)){const bone=byId.get(id);if(!bone)throw new Error('Secondary motion references unknown bone: '+id);let depth=0,parent=bone;while(parent.parentId){parent=byId.get(parent.parentId);if(!parent)break;depth++;}const gain=setting.type==='breathing'?(id.includes('torso')||id.includes('chest')?1:id.includes('head')?.25:.12):setting.type==='idle'?.45:1/(1+depth*.35),lag=setting.type==='overlap'?depth*.22:0;pose[id]=(pose[id]??bone.rotation)+Math.sin(((requestedFrame-1)/fps)*Math.PI*2*setting.frequency+(setting.phase??0)-lag)*setting.amplitude*gain;}}
  for(const bone of rig.bones)pose[bone.id]=Math.max(bone.minRotation,Math.min(bone.maxRotation,pose[bone.id]??bone.rotation));
  return {frame:requestedFrame,poseByBoneId:pose};
}
function capabilityFlags(registry) {
  const names = new Set(registry.map(tool => tool.name));
  const has = (...required) => required.every(name => names.has(name));
  const hasAny = (...candidates) => candidates.some(name => names.has(name));
  return {
    frameReadback: has('studio_get_frame'),
    frameRangeReadback: has('studio_get_frames'),
    starterProjectBootstrap: has('studio_create_starter_project'),
    characterRigReadback: has('studio_read_character_rig'),
    namedBonePoseAuthoring: has('studio_set_character_pose_by_name'),
    characterTimelineReadback: has('studio_read_character_timeline'),
    layerTimelineReadback: has('studio_read_layer_timeline'),
    layerTimelineBatchEditing: has('studio_batch_edit_layer_timeline'),
    timelineBatchEditing: has('studio_batch_edit_character_timeline'),
    transformBlocks: has('studio_animate_transform'),
    cameraFollow: has('studio_camera_follow'),
    motionLibrary: has('studio_list_motion_clips', 'studio_save_motion_clip', 'studio_apply_motion_clip', 'studio_delete_motion_clip'),
    rasterCelAuthoring: has('studio_create_raster_cel', 'studio_read_raster_cel', 'studio_patch_raster_cel', 'studio_brush_raster_cel', 'studio_fill_raster_cel', 'studio_duplicate_raster_cel', 'studio_delete_raster_cel'),
    renderJobs: hasAny('studio_enqueue_scene_render', 'studio_enqueue_render') && has('studio_get_render_job', 'studio_cancel_render_job'),
    sceneDiff: has('studio_diff_scene_frames'),
    animationLayers: has('studio_upsert_animation_layer'),
    bezierCurves: has('studio_set_bezier_curve'),
    secondaryMotion: has('studio_set_secondary_motion'),
    ikPoseAuthoring: has('studio_solve_character_ik'),
    footPlant: has('studio_solve_foot_plant'),
  };
}

export const MCP_TOOLS = [
  { name: 'studio_capabilities', description: 'Discover the current remote RIM Studio MCP tool registry, version fingerprint and supported feature domains.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_list_projects', description: 'List projects owned by the authenticated Supabase user.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_create_starter_project', description: 'Create a cloud-saved, immediately renderable starter .rimanim project containing a procedural 16-bone humanoid, named pose keys, a test transform cycle and deterministic breathing. Refuses to overwrite an existing project.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 5, maxLength: 125 }, projectTitle: { type: 'string', minLength: 1, maxLength: 120 } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_register_asset', description: 'Register a bounded, content-addressed image/audio asset in the self-contained cloud project and optionally attach it to a scene. Payload limit: 2 MiB per asset and 9 MiB total.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, assetName: { type: 'string', minLength: 1, maxLength: 120 }, category: { type: 'string', enum: ['character-reference','background','prop','texture','effect','audio','storyboard','other'] }, mimeType: { type: 'string', enum: ['image/png','image/jpeg','image/webp','image/gif','audio/mpeg','audio/wav','audio/ogg'] }, dataBase64: { type: 'string', minLength: 4, maxLength: 2796204 }, description: { type: 'string', maxLength: 2000 }, tags: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 40 } }, sceneId: { type: 'string' } }, required: ['name','expectedSha256','assetName','category','mimeType','dataBase64'], additionalProperties: false } },
  { name: 'studio_list_assets', description: 'List asset metadata and hashes without transferring binary payloads.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_read_asset', description: 'Read one asset binary and verify its byte length, MIME metadata and SHA-256 before returning base64.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, assetId: { type: 'string' } }, required: ['name','assetId'], additionalProperties: false } },
  { name: 'studio_set_scene_asset', description: 'Attach or detach an existing project asset from one scene without duplicating its binary payload.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, assetId: { type: 'string' }, attached: { type: 'boolean' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','assetId','attached','expectedSha256'], additionalProperties: false } },
  { name: 'studio_set_character_reference_asset', description: 'Attach or detach an asset from an unlocked Character DNA reference set, incrementing its design revision.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, assetId: { type: 'string' }, attached: { type: 'boolean' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','characterId','assetId','attached','expectedSha256'], additionalProperties: false } },
  { name: 'studio_read_project', description: 'Read a validated project and its current revision SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_write_project', description: 'Create or update a project using optimistic concurrency. Locked Character DNA cannot be changed through this general write operation.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, project: { type: 'object' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','project'], additionalProperties: false } },
  { name: 'studio_list_project_revisions', description: 'List immutable revisions for one owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_restore_project_revision', description: 'Restore an immutable revision as the current project head, guarded by the current SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, revisionId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','revisionId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_read_scene', description: 'Read one scene from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_validate_video_export', description: 'Read-only preflight for a Grok-authored scene before MP4 export. Reports profile, visible content, animation tracks, blockers and next action; it does not render or enqueue frames.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_enqueue_scene_render', description: 'Render an owned cloud .rimanim scene directly on the trusted server-side worker and enqueue MP4 encoding. No browser-generated PNG upload is required.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, idempotencyKey: { type: 'string', minLength: 1, maxLength: 160 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['name','sceneId','expectedSha256','idempotencyKey'], additionalProperties: false } },
  { name: 'studio_read_character', description: 'Read one Character DNA record from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_read_character_rig', description: 'Read the complete named Character DNA rig: parent hierarchy, rest angles, default rotations, joint limits and attachment points.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_read_character_timeline', description: 'Read every transform and pose keyframe for one character instance in chronological order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' } }, required: ['name','sceneId','instanceId'], additionalProperties: false } },
  { name: 'studio_read_layer_timeline', description: 'Read all drawing-object transform keyframes and raster cel frame exposures for one scene layer in chronological order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' } }, required: ['name','sceneId','layerId'], additionalProperties: false } },
  { name: 'studio_batch_edit_layer_timeline', description: 'Apply a bounded shift, time-scale, copy or delete operation to one drawing-object transform track. Frame ranges are inclusive; collisions require replaceExisting.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, operation: { type: 'string', enum: ['shift','scale','copy','delete'] }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 }, offsetFrames: { type: 'integer', minimum: -10800, maximum: 10800 }, scaleFactor: { type: 'number', minimum: 0.01, maximum: 100 }, targetFrame: { type: 'integer', minimum: 1, maximum: 10800 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','operation','fromFrame','toFrame'], additionalProperties: false } },
  { name: 'studio_evaluate_character_pose', description: 'Evaluate the interpolated skeleton pose at an exact one-based frame, returning named and ID-keyed bone rotations.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, frame: { type: 'integer', minimum: 1, maximum: 10800 } }, required: ['name','sceneId','instanceId','frame'], additionalProperties: false } },
  { name: 'studio_set_character_pose_by_name', description: 'Create or replace a skeleton pose keyframe using exact bone names. Ambiguous duplicate names are rejected; use the ID-based pose tool for those rigs.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, poseByBoneName: { type: 'object', maxProperties: 256, additionalProperties: { type: 'number' } }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','poseByBoneName'], additionalProperties: false } },
  { name: 'studio_read_character_mesh', description: 'Read one character weighted mesh and compact skeleton bone catalog. Returns character/project revisions, lock state, topology counts and the full mesh.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_create_character_dna', description: 'Create an unlocked Character DNA record at revision 1 in an existing project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, character: { type: 'object' } }, required: ['name','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_update_character_dna', description: 'Update one unlocked Character DNA record and increment its monotonic revision while preserving ID and lock state.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, character: { type: 'object' } }, required: ['name','characterId','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_update_character_mesh', description: 'Atomically replace only the weighted mesh of an unlocked Character DNA record. Requires current project SHA-256 and character revision; validates topology, weights, bone references and resource budgets.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, expectedCharacterRevision: { type: 'integer', minimum: 1, maximum: 1000000 }, mesh: { type: 'object', properties: { vertices: { type: 'array', maxItems: 20000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, x: { type: 'number', minimum: -100000, maximum: 100000 }, y: { type: 'number', minimum: -100000, maximum: 100000 }, weights: { type: 'object' } }, required: ['id','x','y','weights'], additionalProperties: false } }, polygons: { type: 'array', maxItems: 10000, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 128 }, vertexIds: { type: 'array', minItems: 3, maxItems: 512, items: { type: 'string', minLength: 1, maxLength: 128 } }, fill: { type: 'string', maxLength: 80 }, stroke: { type: 'string', maxLength: 80 }, strokeWidth: { type: 'number', minimum: 0, maximum: 64 }, layer: { type: 'integer', minimum: 0 } }, required: ['id','vertexIds','fill','stroke','strokeWidth','layer'], additionalProperties: false } } }, required: ['vertices','polygons'], additionalProperties: false } }, required: ['name','characterId','expectedSha256','expectedCharacterRevision','mesh'], additionalProperties: false } },
  { name: 'studio_set_character_lock', description: 'Explicitly lock or unlock Character DNA with an expected previous lock state.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, expectedLocked: { type: 'boolean' }, locked: { type: 'boolean' } }, required: ['name','characterId','expectedSha256','expectedLocked','locked'], additionalProperties: false } },
  { name: 'studio_add_character_to_scene', description: 'Add an existing Character DNA record to a scene as an animatable instance.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, instanceName: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 } }, required: ['name','sceneId','characterId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_remove_character_instance', description: 'Remove a scene instance without deleting the Character DNA record.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','instanceId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_batch_edit_character_timeline', description: 'Apply a bounded shift, time-scale, copy or delete operation to a character transform track, pose track or both. Frame ranges are inclusive; collisions require replaceExisting.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, track: { type: 'string', enum: ['transform','pose','both'] }, operation: { type: 'string', enum: ['shift','scale','copy','delete'] }, fromFrame: { type: 'integer', minimum: 1, maximum: 10800 }, toFrame: { type: 'integer', minimum: 1, maximum: 10800 }, offsetFrames: { type: 'integer', minimum: -10800, maximum: 10800 }, scaleFactor: { type: 'number', minimum: 0.01, maximum: 100 }, targetFrame: { type: 'integer', minimum: 1, maximum: 10800 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','track','operation','fromFrame','toFrame'], additionalProperties: false } },
  { name:'studio_upsert_animation_layer',description:'Create or replace an ordered Override/Additive animation layer with independent transform and pose tracks on a character instance.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},layer:{type:'object',properties:{id:{type:'string',minLength:1,maxLength:128},name:{type:'string',minLength:1,maxLength:120},mode:{type:'string',enum:['override','additive']},weight:{type:'number',minimum:0,maximum:1},enabled:{type:'boolean'},transformKeyframes:{type:'array',maxItems:1000,items:{type:'object'}},poseKeyframes:{type:'array',maxItems:1000,items:{type:'object'}}},required:['id','name','mode','weight','enabled','transformKeyframes','poseKeyframes'],additionalProperties:false},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','layer'],additionalProperties:false}},
  { name:'studio_set_secondary_motion',description:'Replace deterministic breathing, idle or overlap secondary-motion settings on a character instance.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},settings:{type:'array',maxItems:16,items:{type:'object',properties:{type:{type:'string',enum:['breathing','idle','overlap']},amplitude:{type:'number',minimum:0,maximum:20},frequency:{type:'number',minimum:0.000001,maximum:8},phase:{type:'number'},boneIds:{type:'array',maxItems:256,items:{type:'string',minLength:1,maxLength:128}}},required:['type','amplitude','frequency'],additionalProperties:false}}},required:['name','sceneId','instanceId','expectedSha256','settings'],additionalProperties:false}},
  { name:'studio_set_bezier_curve',description:'Set cubic Bézier easing on a character base or animation-layer transform/pose keyframe.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},track:{type:'string',enum:['transform','pose','layer-transform','layer-pose']},layerId:{type:'string'},keyframeId:{type:'string'},x1:{type:'number',minimum:0,maximum:1},y1:{type:'number',minimum:-10,maximum:10},x2:{type:'number',minimum:0,maximum:1},y2:{type:'number',minimum:-10,maximum:10}},required:['name','sceneId','instanceId','expectedSha256','track','keyframeId','x1','y1','x2','y2'],additionalProperties:false}},
  { name:'studio_solve_character_ik',description:'Solve a two-bone IK chain in character-local rig coordinates at an absolute scene frame and persist the constrained pose keyframe. Returns reachability and endpoint error.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},rootBoneId:{type:'string'},childBoneId:{type:'string'},rootPosition:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},bendDirection:{type:'integer',enum:[-1,1]},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','frame','rootBoneId','childBoneId','rootPosition','target'],additionalProperties:false}},
  { name:'studio_solve_foot_plant',description:'Solve a two-bone leg IK chain in character-local rig coordinates and orient the foot bone horizontally at the supplied planted endpoint. Persists a pose keyframe and returns endpoint error.',inputSchema:{type:'object',properties:{name:{type:'string'},sceneId:{type:'string'},instanceId:{type:'string'},expectedSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},frame:{type:'integer',minimum:1,maximum:10800},rootBoneId:{type:'string'},childBoneId:{type:'string'},footBoneId:{type:'string'},rootPosition:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},target:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},bendDirection:{type:'integer',enum:[-1,1]},replaceExisting:{type:'boolean'}},required:['name','sceneId','instanceId','expectedSha256','frame','rootBoneId','childBoneId','footBoneId','rootPosition','target'],additionalProperties:false}},
  { name: 'studio_upsert_character_pose_keyframe', description: 'Create or replace a skeleton pose keyframe, validating bone IDs and per-bone rotation limits. Character DNA Lock does not freeze animation.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, pose: { type: 'object' }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','pose'], additionalProperties: false } },
  { name: 'studio_animate_transform', description: 'Create a deterministic two-key transform block for one character instance. Uses explicit from/to transforms, one-based frames, easing and revision-guarded range replacement.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, from: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 } }, required: ['x','y','rotation','scaleX','scaleY'], additionalProperties: false }, to: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 } }, required: ['x','y','rotation','scaleX','scaleY'], additionalProperties: false }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','durationFrames','from','to'], additionalProperties: false } },
  { name: 'studio_upsert_character_transform_keyframe', description: 'Create or replace a character instance transform keyframe while preserving Character DNA Lock.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','x','y','rotation','scaleX','scaleY'], additionalProperties: false } },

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
  { name: 'studio_create_layer', description: 'Create a new editable layer in an owned scene.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerName: { type: 'string', minLength: 1, maxLength: 120 }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerName','expectedSha256'], additionalProperties: false } },
  { name: 'studio_create_drawing_object', description: 'Create a vector drawing cel in an unlocked layer. Optional inclusive frameStart/frameEnd bounds control its timeline exposure; omitted bounds preserve full-scene visibility.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}
  { name: 'studio_update_drawing_object', description: 'Update geometry, style or inclusive timeline exposure bounds of one drawing cel in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_batch_create_drawing_objects':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const total = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (total + args.objects.length > 5000 || layer.objects.length + args.objects.length > 1000) throw new Error('Drawing-object limit would be exceeded by this batch');
        const created = args.objects.map((input, index) => {
          if (input.kind === 'path') {
            if (!Array.isArray(input.points) || input.points.length < 2 || input.points.length > 10000) throw new Error('Batch object ' + index + ': paths require 2 to 10,000 points');
            for (const point of input.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
          } else if (input.points !== undefined) throw new Error('Batch object ' + index + ': only paths may contain points');
          if (input.kind === 'image') {
            const asset = project.assets?.find(candidate => candidate.id === input.assetId);
            if (!asset || asset.mimeType !== 'image/png') throw new Error('Batch object ' + index + ': image objects require an existing image/png asset');
          } else if (input.assetId !== undefined) throw new Error('Batch object ' + index + ': only images may reference an asset');
          const object = {
            id: crypto.randomUUID(), kind: input.kind,
            x: finite(input.x, 'Object x'), y: finite(input.y, 'Object y'),
            width: finite(input.width, 'Object width', 0, 100000), height: finite(input.height, 'Object height', 0, 100000),
            stroke: safeColor(input.stroke ?? '#222222', 'Object stroke'), fill: safeColor(input.fill ?? 'transparent', 'Object fill'),
            strokeWidth: finite(input.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(input.opacity ?? 1, 'Object opacity', 0, 1),
            ...(input.frameStart !== undefined ? { frameStart: finite(input.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}),
            ...(input.frameEnd !== undefined ? { frameEnd: finite(input.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}),
            ...(input.kind === 'path' ? { points: input.points.map(point => ({ x: point.x, y: point.y })) } : {}),
            ...(input.kind === 'image' ? { assetId: input.assetId } : {}),
          };
          if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Batch object ' + index + ': frameStart must not exceed frameEnd');
          return object;
        });
        layer.objects.push(...created);
        projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, createdCount: created.length, objects: created };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_batch_upsert_object_keyframes':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const existing = object.keyframes ?? [];
        if (new Set(existing.map(key => key.frame)).size !== existing.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const requestFrames = new Set();
        for (const key of args.keyframes) {
          if (key.frame > scene.durationFrames) throw new Error('Keyframe exceeds scene duration');
          if (requestFrames.has(key.frame)) throw new Error('Batch contains duplicate keyframe frame positions');
          requestFrames.add(key.frame);
          if (existing.some(item => item.frame === key.frame) && args.replaceExisting !== true) throw new Error('A keyframe already exists; set replaceExisting=true to replace existing frames');
          if (Math.abs(key.scaleX) < 0.01 || Math.abs(key.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        }
        const nextCount = existing.length + args.keyframes.filter(key => !existing.some(item => item.frame === key.frame)).length;
        if (nextCount > 1000) throw new Error('Object keyframe limit would be exceeded by this batch');
        const byFrame = new Map(existing.map(key => [key.frame, key]));
        const written = args.keyframes.map(input => {
          const previous = byFrame.get(input.frame);
          const keyframe = {
            id: previous?.id ?? crypto.randomUUID(), frame: input.frame,
            x: finite(input.x, 'x'), y: finite(input.y, 'y'),
            rotation: finite(input.rotation, 'rotation', -360000, 360000),
            scaleX: finite(input.scaleX, 'scaleX', -100, 100), scaleY: finite(input.scaleY, 'scaleY', -100, 100),
            opacity: finite(input.opacity, 'opacity', 0, 1),
            ...((input.easing ?? previous?.easing) ? { easing: input.easing ?? previous.easing } : {}),
          };
          byFrame.set(input.frame, keyframe);
          return keyframe;
        });
        object.keyframes = [...byFrame.values()].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, writtenCount: written.length, totalKeyframes: object.keyframes.length, keyframes: written };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','kind','x','y','width','height'], additionalProperties: false } },
  { name: 'studio_batch_create_drawing_objects', description: 'Create up to 128 vector drawing cels in one unlocked layer with one atomic project revision. Supports rect, ellipse, path and registered PNG image objects; invalid items reject the entire batch.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}
  { name: 'studio_update_drawing_object', description: 'Update geometry, style or inclusive timeline exposure bounds of one drawing cel in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, objects: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'object', properties: { kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['kind','x','y','width','height'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','objects'], additionalProperties: false } },
  { name: 'studio_update_drawing_object', description: 'Update geometry, style or inclusive timeline exposure bounds of one drawing cel in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_batch_upsert_object_keyframes', description: 'Write up to 256 transform keyframes for one vector object in a single atomic revision. Existing frames are preserved unless replaceExisting=true; duplicate frames in the request are rejected.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','kind','x','y','width','height'], additionalProperties: false } },
  { name: 'studio_batch_create_drawing_objects', description: 'Create up to 128 vector drawing cels in one unlocked layer with one atomic project revision. Supports rect, ellipse, path and registered PNG image objects; invalid items reject the entire batch.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}
  { name: 'studio_update_drawing_object', description: 'Update geometry, style or inclusive timeline exposure bounds of one drawing cel in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, objects: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'object', properties: { kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['kind','x','y','width','height'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','objects'], additionalProperties: false } },
  { name: 'studio_update_drawing_object', description: 'Update geometry, style or inclusive timeline exposure bounds of one drawing cel in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, replaceExisting: { type: 'boolean' }, keyframes: { type: 'array', minItems: 1, maxItems: 256, items: { type: 'object', properties: { frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] } }, required: ['frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } } }, required: ['name','sceneId','layerId','objectId','expectedSha256','keyframes'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','kind','x','y','width','height'], additionalProperties: false } },
  { name: 'studio_batch_create_drawing_objects', description: 'Create up to 128 vector drawing cels in one unlocked layer with one atomic project revision. Supports rect, ellipse, path and registered PNG image objects; invalid items reject the entire batch.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}
  { name: 'studio_update_drawing_object', description: 'Update geometry, style or inclusive timeline exposure bounds of one drawing cel in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
} }, objects: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'object', properties: { kind: { type: 'string', enum: ['rect','ellipse','path','image'] }, assetId: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['kind','x','y','width','height'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','objects'], additionalProperties: false } },
  { name: 'studio_update_drawing_object', description: 'Update geometry, style or inclusive timeline exposure bounds of one drawing cel in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, frameStart: { type: 'integer', minimum: 1, maximum: 10800 }, frameEnd: { type: 'integer', minimum: 1, maximum: 10800 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: -100, maximum: 100 }, scaleY: { type: 'number', minimum: -100, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_camera_follow', description: 'Create a camera track that follows one character across a bounded frame range. Samples range endpoints and every character transform key in range; requires explicit permission to replace existing camera keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, endFrame: { type: 'integer', minimum: 2, maximum: 10800 }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','startFrame','endFrame'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_enqueue_render', description: 'Queue an MP4 render from already uploaded PNG frames in the authenticated account namespace. A running distributed worker is required to process it.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, idempotencyKey: { type: 'string' }, inputPrefix: { type: 'string' }, outputPrefix: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 3840 }, height: { type: 'integer', minimum: 16, maximum: 2160 }, fps: { type: 'integer', minimum: 1, maximum: 60 }, frameCount: { type: 'integer', minimum: 1, maximum: 10800 }, priority: { type: 'integer', minimum: -1000, maximum: 1000 }, maxAttempts: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['projectId','sceneId','idempotencyKey','inputPrefix','outputPrefix','width','height','fps','frameCount'], additionalProperties: false } },
  { name: 'studio_get_render_job', description: 'Get status and result for a render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_cancel_render_job', description: 'Cancel a queued or running render job owned by the authenticated account.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Read a compact summary of an owned cloud project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Build a deterministic, project-aware production plan for one scene. Read-only and non-mutating.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Convert a bounded QC report into revision-bound repair proposals. Does not mutate the scene.', inputSchema: { type: 'object', properties: { reportJson: { type: 'string' }, sceneRevision: { type: 'string' } }, required: ['reportJson','sceneRevision'], additionalProperties: false } },
  { name: 'studio_list_motion_clips', description: 'List reusable motion clips and track counts from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_save_motion_clip', description: 'Validate and save a reusable transform/pose motion clip with optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string' }, clip: { type: 'object' } }, required: ['name','expectedSha256','clip'], additionalProperties: false } },
  { name: 'studio_apply_motion_clip', description: 'Apply a saved motion clip to one character instance with loop bounds and track conflict detection.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, loopCount: { type: 'integer', minimum: 1, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','clipId','expectedSha256','startFrame'], additionalProperties: false } },
  { name: 'studio_delete_motion_clip', description: 'Delete a reusable motion-library entry without removing keyframes already copied into scenes.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, clipId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name','clipId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_task_create', description: 'Create a durable, owner-scoped, ordered multi-stage AI production task in cloud storage.', inputSchema: { type: 'object', properties: { projectName: { type: 'string' }, stages: { type: 'array', minItems: 1, maxItems: 9, items: { type: 'string', enum: REMOTE_TASK_STAGES } }, taskId: { type: 'string' } }, required: ['projectName','stages'], additionalProperties: false } },
  { name: 'studio_task_status', description: 'Read the authenticated owner’s durable AI production task state.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false } },
  { name: 'studio_task_start_stage', description: 'Start the next ordered production stage with optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','stage','expectedRevision'], additionalProperties: false } },
  { name: 'studio_task_complete_stage', description: 'Complete the currently running production stage and persist a bounded JSON result.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, resultJson: { type: 'string' } }, required: ['taskId','stage','expectedRevision','resultJson'], additionalProperties: false } },
  { name: 'studio_task_fail_stage', description: 'Pause a production task after a stage failure and store a bounded diagnostic message.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, stage: { type: 'string', enum: REMOTE_TASK_STAGES }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' } }, required: ['taskId','stage','expectedRevision','error'], additionalProperties: false } },
  { name: 'studio_task_cancel', description: 'Cancel a non-terminal production task using optimistic revision control.', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 } }, required: ['taskId','expectedRevision'], additionalProperties: false } },
];

export function validateProjectName(name) {
  if (typeof name !== 'string' || !PROJECT_NAME.test(name) || name.includes('..')) {
    throw new Error('Invalid project name; expected a safe .rimanim filename');
  }
  return name;
}

export function sha256Hex(bytes) {
  return crypto.subtle.digest('SHA-256', bytes).then(hash =>
    Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function finite(value, label, min = -100000, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside its allowed numeric range');
  return value;
}

function safeId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) || value.includes('..')) throw new Error('Invalid ' + label);
  return value;
}

function safeColor(value, label) {
  if (typeof value !== 'string' || value.length > 80 || !/^(#[0-9a-fA-F]{3,8}|transparent|none|[a-zA-Z]{1,24}|rgba?\([0-9.,% ]+\)|hsla?\([0-9.,% ]+\))$/.test(value)) throw new Error('Invalid ' + label);
  return value;
}

function validateSchemaValue(schema, value, path, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Invalid MCP input schema at ' + path);
  if (depth > 32) throw new Error(path + ' exceeds the maximum validation depth');
  const type = schema.type;
  if (type === 'string') {
    if (typeof value !== 'string') throw new Error(path + ' must be a string');
    const length = Array.from(value).length;
    if (schema.minLength !== undefined && length < schema.minLength) throw new Error(path + ' is shorter than the minimum length');
    if (schema.maxLength !== undefined && length > schema.maxLength) throw new Error(path + ' exceeds the maximum length');
    if (schema.pattern !== undefined) {
      let pattern;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { throw new Error('Invalid MCP schema pattern at ' + path); }
      if (!pattern.test(value)) throw new Error(path + ' does not match the required format');
    }
  } else if (type === 'integer') {
    if (!Number.isSafeInteger(value)) throw new Error(path + ' must be a safe integer');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(path + ' must be a finite number');
    if (schema.minimum !== undefined && value < schema.minimum) throw new Error(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) throw new Error(path + ' exceeds the maximum');
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(path + ' must be a boolean');
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array');
    if (schema.minItems !== undefined && value.length < schema.minItems) throw new Error(path + ' has fewer than the minimum items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw new Error(path + ' exceeds the maximum item count');
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, path + '[' + index + ']', depth + 1));
  } else if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object');
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('Missing required argument: ' + path + '.' + key);
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) validateSchemaValue(properties[key], value[key], path + '.' + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + path + '.' + key);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchemaValue(schema.additionalProperties, value[key], path + '.' + key, depth + 1);
    }
  } else if (type !== undefined) {
    throw new Error('Unsupported MCP input schema type at ' + path);
  }
  if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) throw new Error(path + ' is not an allowed value');
}
export function validateArgs(tool, args) {
  if (!tool || !tool.inputSchema) throw new Error('MCP tool input schema is missing');
  validateSchemaValue(tool.inputSchema, args, 'arguments');
}

async function currentProject(client, userId, name) {
  validateProjectName(name);
  const { data: head, error: headError } = await client.from('rim_project_heads')
    .select('owner_id,name,revision_id,updated_at')
    .eq('owner_id', userId).eq('name', name).maybeSingle();
  if (headError) throw new Error('Project head lookup failed: ' + headError.message);
  if (!head) return null;
  const { data: revision, error: revisionError } = await client.from('rim_project_revisions')
    .select('id,owner_id,name,sha256,bytes,storage_path,created_at')
    .eq('id', head.revision_id).eq('owner_id', userId).eq('name', name).single();
  if (revisionError || !revision) throw new Error('Project revision metadata is missing');
  if (!Number.isSafeInteger(Number(revision.bytes)) || Number(revision.bytes) < 1 || Number(revision.bytes) > MAX_PROJECT_BYTES
    || !SHA256.test(revision.sha256) || revision.storage_path !== userId + '/' + name + '/' + revision.sha256) {
    throw new Error('Project revision metadata failed integrity validation');
  }
  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
  if (downloadError || !blob) throw new Error('Project file download failed: ' + (downloadError?.message ?? 'missing object'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Project file integrity check failed');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error('Stored project does not match the Studio schema: ' + parsed.error.issues.slice(0, 5).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next, allowedUnlockCharacterId = null) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (oldCharacter.id === allowedUnlockCharacterId && candidate?.locked === false) {
      const lockOnlyChange = { ...oldCharacter, locked: false };
      if (stable(lockOnlyChange) === stable(candidate)) continue;
    }
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256, allowedUnlockCharacterId = null) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  for (const asset of parsed.data.assets ?? []) verifyAssetRecord(asset);
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data, allowedUnlockCharacterId);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 16 MiB; use the Studio cloud-sync panel for larger projects');
  const sha256 = await sha256Hex(bytes);
  if (current?.revision.sha256 === sha256) return { name, sha256, bytes: bytes.byteLength, revisionId: current.revision.id, unchanged: true };
  const storagePath = userId + '/' + name + '/' + sha256;
  const { data: priorRevision, error: priorError } = await client.from('rim_project_revisions')
    .select('id').eq('owner_id', userId).eq('name', name).eq('sha256', sha256).maybeSingle();
  if (priorError) throw new Error('Revision lookup failed: ' + priorError.message);
  if (!priorRevision) {
    const { error: uploadError } = await client.storage.from(BUCKET).upload(storagePath, new Blob([bytes], { type: 'application/json' }), { contentType: 'application/json', upsert: false });
    if (uploadError) {
      const { data: existingBlob, error: existingError } = await client.storage.from(BUCKET).download(storagePath);
      if (existingError || !existingBlob) throw new Error('Immutable project upload failed: ' + uploadError.message);
      const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
      if (await sha256Hex(existingBytes) !== sha256) throw new Error('Existing immutable object does not match the requested project SHA-256');
    }
  }
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision_for_owner', {
    p_owner_id: userId,
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator, options = {}) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256, options.allowUnlockCharacterId ?? null);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_capabilities':
      return { server: 'RIM Studio Remote MCP', transport: 'stateless-streamable-http', registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), toolCount: MCP_TOOLS.length, tools: MCP_TOOLS.map(tool => ({ name: tool.name, description: tool.description })), featureFlags: capabilityFlags(MCP_TOOLS), featureDomains: ['projects','assets','characters','character-rig','character-pose','timeline-readback','mesh-and-skinning','layers-and-drawing','frame-exposure','raster-cels','timeline-and-camera','rendering','visual-feedback','pixel-diff','ai-director','quality-control','motion-library','durable-tasks','starter-projects'] };
    case 'studio_project_summary': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      return { id: project.id, name: project.name, schemaVersion: project.schemaVersion, sha256: current.revision.sha256, updatedAt: project.updatedAt, settings: project.settings, scenes: project.scenes.length, characters: project.characters.length, assets: Array.isArray(project.assets) ? project.assets.length : 0, motionClips: Array.isArray(project.motionLibrary) ? project.motionLibrary.length : 0 };
    }
    case 'studio_ai_director_plan': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, plan: buildDirectorPlan(current.project, args.sceneId) };
    }
    case 'studio_quality_repair_plan': {
      if (new TextEncoder().encode(args.reportJson).byteLength > 256 * 1024) throw new Error('QC report exceeds the 256 KiB limit');
      let report;
      try { report = JSON.parse(args.reportJson); } catch { throw new Error('reportJson must contain valid JSON'); }
      if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000) throw new Error('QC report schemaVersion/findings are invalid');
      return planMinimalRepairs(report, args.sceneRevision);
    }
    case 'studio_list_motion_clips': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return (current.project.motionLibrary ?? []).map(clip => ({ id: clip.id, name: clip.name, description: clip.description, durationFrames: clip.durationFrames, loopable: clip.loopable, transformKeyframeCount: clip.transformKeyframes.length, poseKeyframeCount: clip.poseKeyframes.length }));
    }
    case 'studio_save_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = saveMotionClip(current.project, args.clip);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, clip: updated.motionLibrary.find(item => item.id === args.clip.id) };
    }
    case 'studio_apply_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = applyMotionClipToProject(current.project, args.sceneId, args.instanceId, args.clipId, args.startFrame, { loopCount: args.loopCount ?? 1, replaceExisting: args.replaceExisting === true });
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, sceneId: args.sceneId, instanceId: args.instanceId, clipId: args.clipId, startFrame: args.startFrame, loopCount: args.loopCount ?? 1 };
    }
    case 'studio_delete_motion_clip': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const updated = deleteMotionClip(current.project, args.clipId);
      const saved = await commitProject(client, userId, args.name, updated, current.revision.sha256);
      return { ...saved, deletedClipId: args.clipId };
    }
    case 'studio_task_create':
      return await createRemoteTask(client, userId, { projectName: args.projectName, stages: args.stages, taskId: args.taskId });
    case 'studio_task_status':
      return await getRemoteTask(client, userId, args.taskId);
    case 'studio_task_start_stage':
      return await startRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision);
    case 'studio_task_complete_stage': {
      if (new TextEncoder().encode(args.resultJson).byteLength > 16 * 1024) throw new Error('Task result exceeds the 16 KiB limit');
      let result;
      try { result = JSON.parse(args.resultJson); } catch { throw new Error('resultJson must contain valid JSON'); }
      return await completeRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, result);
    }
    case 'studio_task_fail_stage':
      return await failRemoteTaskStage(client, userId, args.taskId, args.stage, args.expectedRevision, args.error);
    case 'studio_task_cancel':
      return await cancelRemoteTask(client, userId, args.taskId, args.expectedRevision);
    case 'studio_create_starter_project': {
      validateProjectName(args.name);
      const project = createStarterCharacterProject(args.projectTitle ?? 'Стартовый персонаж — учебная сцена');
      const saved = await commitProject(client, userId, args.name, project, null);
      const scene = project.scenes[0];
      const character = project.characters[0];
      const instance = scene.characters[0];
      return { ...saved, starterTemplate: 'humanoid-16-bone-v1', projectId: project.id, projectTitle: project.name,
        sceneId: scene.id, sceneDurationFrames: scene.durationFrames, characterId: character.id,
        characterName: character.name, boneCount: character.skeleton.bones.length, instanceId: instance.id,
        transformKeyframeCount: instance.keyframes.length, poseKeyframeCount: instance.poseKeyframes.length };
    }
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_list_assets': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { sha256: current.revision.sha256, assets: (current.project.assets ?? []).map(publicAssetMetadata) };
    }
    case 'studio_read_asset': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const asset = (current.project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset) throw new Error('Asset not found');
      verifyAssetRecord(asset);
      return { sha256: current.revision.sha256, asset };
    }
    case 'studio_register_asset':
      return await mutateProject(client, userId, args, project => {
        project.assets ??= [];
        if (project.assets.length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        const asset = buildAssetRecord({ name: args.assetName, category: args.category, mimeType: args.mimeType, dataBase64: args.dataBase64, description: args.description, tags: args.tags }, crypto.randomUUID());
        if (project.assets.some(item => item.sha256 === asset.sha256 && item.category === asset.category)) throw new Error('An identical asset in this category is already registered; reuse its asset ID');
        if (args.sceneId) {
          const scene = project.scenes.find(item => item.id === args.sceneId);
          if (!scene) throw new Error('Scene not found');
          scene.assetIds ??= [];
          if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
          scene.assetIds.push(asset.id);
        }
        project.assets.push(asset);
        return { asset: publicAssetMetadata(asset), attachedToSceneId: args.sceneId ?? null };
      });
    case 'studio_set_scene_asset':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (!(project.assets ?? []).some(item => item.id === args.assetId)) throw new Error('Asset not found');
        const ids = scene.assetIds ?? [];
        const exists = ids.includes(args.assetId);
        if (args.attached && exists) throw new Error('Asset is already attached to this scene');
        if (!args.attached && !exists) throw new Error('Asset is not attached to this scene');
        if (args.attached && ids.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds = args.attached ? [...ids, args.assetId] : ids.filter(id => id !== args.assetId);
        return { sceneId: scene.id, assetId: args.assetId, attached: args.attached };
      });
    case 'studio_set_character_reference_asset':
      return await mutateProject(client, userId, args, project => {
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
        return { character };
      });
    case 'studio_read_project': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      return { name: args.name, sha256: current.revision.sha256, revisionId: current.revision.id, project: current.project };
    }
    case 'studio_write_project':
      return await commitProject(client, userId, args.name, args.project, args.expectedSha256);
    case 'studio_list_project_revisions': {
      validateProjectName(args.name);
      const { data, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,created_at').eq('owner_id', userId).eq('name', args.name).order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('Revision listing failed: ' + error.message);
      return data ?? [];
    }
    case 'studio_restore_project_revision': {
      const current = await currentProject(client, userId, args.name);
      if (!current || current.revision.sha256 !== args.expectedSha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
      const { data: revision, error } = await client.from('rim_project_revisions').select('id,sha256,bytes,storage_path').eq('id', args.revisionId).eq('owner_id', userId).eq('name', args.name).single();
      if (error || !revision) throw new Error('Requested revision was not found for this user and project');
      if (Number(revision.bytes) > MAX_PROJECT_BYTES || revision.storage_path !== userId + '/' + args.name + '/' + revision.sha256 || !SHA256.test(revision.sha256)) throw new Error('Requested revision exceeds the remote payload limit or has an unsafe storage path');
      const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(revision.storage_path);
      if (downloadError || !blob) throw new Error('Revision download failed');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength !== Number(revision.bytes) || await sha256Hex(bytes) !== revision.sha256) throw new Error('Revision integrity check failed');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success) throw new Error('Restored revision does not match the Studio schema');
      return await commitProject(client, userId, args.name, parsed.data, current.revision.sha256);
    }
    case 'studio_read_scene': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { sha256: current.revision.sha256, scene };
    }
    case 'studio_validate_video_export': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      const blockers = [];
      const warnings = [];
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0) blockers.push('Project width must be an even integer from 16 to 3840 pixels.');
      if (!Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0) blockers.push('Project height must be an even integer from 16 to 2160 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 60) blockers.push('Project FPS must be an integer from 1 to 60.');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) blockers.push('Scene duration must be from 1 to 10,800 frames.');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const instances = scene.characters ?? [];
      const characterIds = new Set(project.characters.map(character => character.id));
      const missingCharacters = instances.filter(instance => !characterIds.has(instance.characterId));
      if (!visibleObjects.length && !instances.length) blockers.push('Scene is empty: add at least one visible drawing object or a Character DNA instance.');
      if (missingCharacters.length) blockers.push('Scene contains character instances whose Character DNA record is missing.');
      const objectKeyframes = visibleObjects.reduce((sum, object) => sum + (object.keyframes?.length ?? 0), 0);
      const characterKeyframes = instances.reduce((sum, instance) => sum + (instance.keyframes?.length ?? 0) + (instance.poseKeyframes?.length ?? 0), 0);
      const cameraKeyframes = scene.camera?.keyframes?.length ?? 0;
      const totalKeyframes = objectKeyframes + characterKeyframes + cameraKeyframes;
      if (totalKeyframes === 0 && frameCount > 1) warnings.push('No animation keyframes were found; the export will be a still image repeated for the full scene duration.');
      if (visibleObjects.length > 5000) blockers.push('Scene exceeds the recommended 5,000 visible drawing-object export limit.');
      if (frameCount * width * height > 1_000_000_000) warnings.push('Large render workload: use a short test range or lower resolution before a full export.');
      return {
        ready: blockers.length === 0,
        project: { name: args.name, sha256: current.revision.sha256, id: project.id },
        scene: { id: scene.id, name: scene.name, durationFrames: frameCount, durationSeconds: Number.isFinite(fps) && fps > 0 ? Math.round(frameCount / fps * 1000) / 1000 : null },
        profile: { width, height, fps, frameCount, format: 'MP4 / H.264' },
        content: { visibleLayers: visibleLayers.length, visibleDrawingObjects: visibleObjects.length, characterInstances: instances.length, objectKeyframes, characterKeyframes, cameraKeyframes, totalKeyframes },
        blockers, warnings,
        exportPath: 'Call studio_enqueue_scene_render with this project name, scene ID, expectedSha256 and a unique idempotencyKey. Then poll studio_get_render_job until succeeded; the result includes a signed MP4 download URL.',
        limitations: ['This preflight is read-only: it does not enqueue a job or start FFmpeg.', 'A trusted distributed Node.js/FFmpeg worker must be running to claim and process the queued project snapshot; without a worker, the job remains queued.'],
      };
    }
    case 'studio_enqueue_scene_render': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      if (current.revision.sha256 !== args.expectedSha256) throw new Error('Project revision conflict: reread the project and retry with its current SHA-256');
      const project = current.project;
      const scene = project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const { width, height, fps } = project.settings;
      const frameCount = scene.durationFrames;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Project render profile is outside supported limits');
      const visibleLayers = scene.layers.filter(layer => layer.visible && layer.opacity > 0);
      const visibleObjects = visibleLayers.flatMap(layer => layer.objects).filter(object => object.opacity > 0);
      const characterInstances = scene.characters ?? [];
      if (!visibleObjects.length && !characterInstances.length) throw new Error('Scene is empty: add at least one visible drawing object or a Character DNA instance before rendering');
      if (visibleObjects.length > 5000) throw new Error('Scene exceeds the recommended 5,000 visible drawing-object export limit');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const outputPrefix = userId + '/' + project.id + '/' + scene.id + '/renders';
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { renderMode: 'project', ownerId: userId, projectId: project.id, sceneId: scene.id, projectSha256: current.revision.sha256, sourceProjectRaw: current.raw, outputPrefix, width, height, fps, frameCount, maxOutputBytes: 2 * 1024 * 1024 * 1024 };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 12 * 1024 * 1024) throw new Error('Immutable project render snapshot exceeds the 12 MiB queue limit');
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({ project_id: project.id, scene_id: scene.id, idempotency_key: scopedKey, payload, priority, max_attempts: maxAttempts }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false, projectSha256: current.revision.sha256, renderMode: 'server-project' };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload').eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true, projectSha256: current.revision.sha256, renderMode: 'server-project' };
    }

    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_read_character_rig': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const character=current.project.characters.find(item=>item.id===args.characterId);if(!character)throw new Error('Character DNA not found');
      if(!character.skeleton)throw new Error('Character DNA has no skeleton rig');
      const rig = buildCharacterRigReadback(character);
      return { characterId: character.id, characterName: character.name, characterRevision: character.revision ?? 1, locked: character.locked, ...rig };
    }
    case 'studio_read_character_timeline': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,instanceId:instance.id,characterId:character.id,characterName:character.name,transformKeyframes:[...(instance.keyframes??[])].sort((a,b)=>a.frame-b.frame),poseKeyframes:[...(instance.poseKeyframes??[])].sort((a,b)=>a.frame-b.frame),animationLayers:instance.animationLayers??[],secondaryMotion:instance.secondaryMotion??[],transformKeyCount:(instance.keyframes??[]).length,poseKeyCount:(instance.poseKeyframes??[]).length};
    }
    case 'studio_read_layer_timeline': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      const layer = scene.layers.find(item => item.id === args.layerId);
      if (!layer) throw new Error('Layer not found');
      const objects = layer.objects.map(object => ({ objectId: object.id, kind: object.kind, name: object.name ?? object.id, keyframes: [...(object.keyframes ?? [])].sort((a,b)=>a.frame-b.frame), keyframeCount: (object.keyframes ?? []).length })).sort((a,b)=>a.objectId.localeCompare(b.objectId));
      const rasterCels = [...(layer.rasterCels ?? [])].sort((a,b)=>a.frame-b.frame).map(cel=>({celId:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format}));
      return {sceneId:scene.id,sceneDurationFrames:scene.durationFrames,layerId:layer.id,layerName:layer.name,locked:layer.locked,objects,objectCount:objects.length,keyframeCount:objects.reduce((sum,item)=>sum+item.keyframeCount,0),rasterCels,rasterCelCount:rasterCels.length};
    }
    case 'studio_evaluate_character_pose': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
      const character=current.project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA referenced by the scene is missing');
      const evaluated=evaluateCharacterPoseAtFrame(character,instance,args.frame,scene.durationFrames,current.project.settings.fps??24),bones=character.skeleton.bones.map(bone=>({id:bone.id,name:bone.name,rotation:evaluated.poseByBoneId[bone.id],minRotation:bone.minRotation,maxRotation:bone.maxRotation}));
      return {...evaluated,bones,poseByBoneName:Object.fromEntries(bones.map(bone=>[bone.name,bone.rotation]))};
    }
    case 'studio_read_character_mesh': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      const mesh = character.mesh ?? { vertices: [], polygons: [] };
      return { sha256: current.revision.sha256, characterId: character.id, characterRevision: character.revision ?? 1, locked: character.locked, skeleton: character.skeleton ? { rootBoneId: character.skeleton.rootBoneId, bones: character.skeleton.bones.map(({ id, name, parentId }) => ({ id, name, parentId })) } : null, counts: { vertices: mesh.vertices.length, polygons: mesh.polygons.length, polygonReferences: mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) }, mesh };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const inputCharacter = args.character;
        if (!inputCharacter || typeof inputCharacter.id !== 'string' || inputCharacter.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        const character = { ...inputCharacter, revision: 1 };
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_mesh':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked) throw new Error('Character is locked; unlock it before editing the mesh');
        const currentRevision = character.revision ?? 1;
        if (currentRevision !== args.expectedCharacterRevision) throw new Error('Character revision conflict; read the latest character mesh and retry');
        if (!character.skeleton) throw new Error('A weighted mesh requires a character skeleton');
        if (new TextEncoder().encode(JSON.stringify(args.mesh)).byteLength > 8 * 1024 * 1024) throw new Error('Character mesh exceeds the 8 MiB update budget');
        character.mesh = structuredClone(args.mesh);
        character.revision = currentRevision + 1;
        return { characterId: character.id, characterRevision: character.revision, counts: { vertices: character.mesh.vertices.length, polygons: character.mesh.polygons.length, polygonReferences: character.mesh.polygons.reduce((sum, polygon) => sum + polygon.vertexIds.length, 0) } };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        const updatedCharacter = { ...args.character, revision: (current.revision ?? 1) + 1 };
        project.characters[index] = updatedCharacter;
        return { character: updatedCharacter };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      }, { allowUnlockCharacterId: args.locked === false ? args.characterId : null });
    case 'studio_add_character_to_scene':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (scene.characters.length >= 500) throw new Error('Scene exceeds the 500-character-instance limit');
        const instanceName = args.instanceName === undefined ? character.name : args.instanceName.trim();
        if (!instanceName || instanceName.length > 120) throw new Error('Instance name must contain 1 to 120 characters');
        const instance = {
          id: crypto.randomUUID(), characterId: character.id, name: instanceName,
          keyframes: [{ id: crypto.randomUUID(), frame: 1, x: finite(args.x ?? project.settings.width / 2, 'x'), y: finite(args.y ?? project.settings.height / 2, 'y'), rotation: finite(args.rotation ?? 0, 'rotation', -360000, 360000), scaleX: finite(args.scaleX ?? 1, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY ?? 1, 'scaleY', 0.01, 100) }],
          poseKeyframes: [],
        };
        scene.characters.push(instance);
        return { instance };
      });
    case 'studio_remove_character_instance':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const index = scene.characters.findIndex(item => item.id === args.instanceId);
        if (index < 0) throw new Error('Character instance not found');
        const [removed] = scene.characters.splice(index, 1);
        return { removedInstanceId: removed.id, characterId: removed.characterId };
      });
    case 'studio_set_character_pose_by_name':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        if(args.frame>scene.durationFrames)throw new Error('Pose keyframe exceeds scene duration');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const character=project.characters.find(item=>item.id===instance.characterId);if(!character?.skeleton)throw new Error('Character has no skeleton');
        if(!args.poseByBoneName||typeof args.poseByBoneName!=='object'||Array.isArray(args.poseByBoneName))throw new Error('poseByBoneName must be an object keyed by exact bone names');
        const byName=new Map();for(const bone of character.skeleton.bones){const key=bone.name.trim().toLocaleLowerCase('en-US');if(byName.has(key))byName.set(key,null);else byName.set(key,bone);}
        const pose={};for(const [name,angle] of Object.entries(args.poseByBoneName)){const key=name.trim().toLocaleLowerCase('en-US'),bone=byName.get(key);if(!bone){if(byName.has(key))throw new Error('Bone name is ambiguous: '+name+'; use bone IDs');throw new Error('Unknown bone name: '+name);}if(!Number.isFinite(angle)||angle<bone.minRotation||angle>bone.maxRotation)throw new Error('Bone rotation is outside configured limits for '+bone.name);pose[bone.id]=angle;}
        const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(keys.length>=1000&&index<0)throw new Error('Pose keyframe limit of 1,000 reached');
        if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous=index>=0?keys[index]:null,keyframe={id:previous?.id??crypto.randomUUID(),frame:args.frame,pose,...(args.easing??previous?.easing?{easing:args.easing??previous.easing}:{})};
        if(index>=0)keys[index]=keyframe;else keys.push(keyframe);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);return {keyframe};
      });
    case 'studio_batch_edit_character_timeline':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');
        const tracks=args.track==='both'?['transform','pose']:[args.track],trackResults={};
        for(const track of tracks){const field=track==='transform'?'keyframes':'poseKeyframes',before=instance[field]??[];const edit=applyTimelineRangeEdit(before,args,scene.durationFrames,()=>crypto.randomUUID());instance[field]=edit.keys;trackResults[track]=edit;}
        return {sceneId:scene.id,instanceId:instance.id,trackResults};
      });
    case 'studio_batch_edit_layer_timeline':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found in the target layer');
        const edit = applyTimelineRangeEdit(object.keyframes ?? [], args, scene.durationFrames, () => crypto.randomUUID());
        object.keyframes = edit.keys;
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, trackResult: edit };
      });
    case 'studio_upsert_animation_layer':
    case 'studio_set_secondary_motion':
    case 'studio_set_bezier_curve':
    case 'studio_solve_character_ik':
    case 'studio_solve_foot_plant':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');if(args.frame!==undefined&&args.frame>scene.durationFrames)throw new Error('IK frame exceeds scene duration');const instance=scene.characters.find(item=>item.id===args.instanceId);if(!instance)throw new Error('Character instance not found');const character=project.characters.find(item=>item.id===instance.characterId);if(!character)throw new Error('Character DNA not found');
        if(args.layer){const layers=instance.animationLayers??[],index=layers.findIndex(item=>item.id===args.layer.id);if(index>=0&&args.replaceExisting!==true)throw new Error('Animation layer already exists; set replaceExisting=true');if(index>=0)layers[index]=args.layer;else layers.push(args.layer);if(layers.length>32)throw new Error('Maximum 32 animation layers');instance.animationLayers=layers;return{layer:args.layer,layerCount:layers.length};}
        if(args.settings){instance.secondaryMotion=args.settings;return{secondaryMotion:args.settings};}
        if(args.track){let keys;if(args.track==='transform')keys=instance.keyframes;else if(args.track==='pose')keys=instance.poseKeyframes??[];else{const layer=(instance.animationLayers??[]).find(item=>item.id===args.layerId);if(!layer)throw new Error('Animation layer not found');keys=args.track==='layer-transform'?layer.transformKeyframes:layer.poseKeyframes;}const key=keys.find(item=>item.id===args.keyframeId);if(!key)throw new Error('Keyframe not found');key.easing=`cubic-bezier(${args.x1},${args.y1},${args.x2},${args.y2})`;return{keyframe:key};}
        const rig=character.skeleton;if(!rig)throw new Error('Character DNA has no skeleton');const root=rig.bones.find(item=>item.id===args.rootBoneId),child=rig.bones.find(item=>item.id===args.childBoneId);if(!root||!child||child.parentId!==root.id||(child.attachment??1)!==1)throw new Error('IK requires direct two-bone chain with endpoint attachment');const base=(instance.poseKeyframes??[]).filter(key=>key.frame<=args.frame).sort((a,b)=>a.frame-b.frame).at(-1)?.pose??{},transforms=new Map(),byId=new Map(rig.bones.map(bone=>[bone.id,bone]));const visit=bone=>{if(transforms.has(bone.id))return transforms.get(bone.id);const parent=bone.parentId?visit(byId.get(bone.parentId)):null,angle=(parent?.worldAngle??0)+bone.restAngle+(base[bone.id]??bone.rotation),start=parent?{x:parent.start.x+Math.cos(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1),y:parent.start.y+Math.sin(parent.worldAngle*Math.PI/180)*byId.get(bone.parentId).length*(bone.attachment??1)}:args.rootPosition,end={x:start.x+Math.cos(angle*Math.PI/180)*bone.length,y:start.y+Math.sin(angle*Math.PI/180)*bone.length},item={start,end,worldAngle:angle};transforms.set(bone.id,item);return item;};for(const bone of rig.bones)visit(bone);const foot=args.footBoneId?rig.bones.find(item=>item.id===args.footBoneId):null;if(args.footBoneId&&(!foot||foot.parentId!==child.id||(foot.attachment??1)!==1))throw new Error('Foot bone must be a direct child of the IK lower bone');const target=args.footBoneId?{x:args.target.x-foot.length,y:args.target.y}:args.target,origin=transforms.get(root.id).start,L1=root.length,L2=child.length,dx=target.x-origin.x,dy=target.y-origin.y,d=Math.hypot(dx,dy),safe=Math.max(Math.abs(L1-L2)+1e-8,Math.min(L1+L2-1e-8,d)),angle=Math.atan2(dy,dx),offset=Math.acos(Math.max(-1,Math.min(1,(L1*L1+safe*safe-L2*L2)/(2*L1*safe)))),desired=angle-(args.bendDirection??1)*offset,elbow={x:origin.x+Math.cos(desired)*L1,y:origin.y+Math.sin(desired)*L1},childAngle=Math.atan2(target.y-elbow.y,target.x-elbow.x)*180/Math.PI,norm=v=>{let a=v%360;if(a>180)a-=360;if(a< -180)a+=360;return a;},parentAngle=root.parentId?transforms.get(root.parentId).worldAngle:0;const pose={...base,[root.id]:Math.max(root.minRotation,Math.min(root.maxRotation,norm(desired*180/Math.PI-parentAngle-root.restAngle))),[child.id]:Math.max(child.minRotation,Math.min(child.maxRotation,norm(childAngle-desired*180/Math.PI-child.restAngle)))},actualRoot=parentAngle+root.restAngle+pose[root.id],actualChild=actualRoot+child.restAngle+pose[child.id];if(foot){pose[foot.id]=Math.max(foot.minRotation,Math.min(foot.maxRotation,norm(-actualChild-foot.restAngle)));}const keys=instance.poseKeyframes??[],index=keys.findIndex(key=>key.frame===args.frame);if(index>=0&&args.replaceExisting!==true)throw new Error('Pose keyframe exists; set replaceExisting=true');const key={id:index>=0?keys[index].id:crypto.randomUUID(),frame:args.frame,pose};if(index>=0)keys[index]=key;else keys.push(key);instance.poseKeyframes=keys.sort((a,b)=>a.frame-b.frame);const finalRoot=parentAngle+root.restAngle+pose[root.id],finalChild=finalRoot+child.restAngle+pose[child.id],footAngle=foot?finalChild+foot.restAngle+pose[foot.id]:0,actualEnd={x:origin.x+Math.cos(finalRoot*Math.PI/180)*L1+Math.cos(finalChild*Math.PI/180)*L2+(foot?Math.cos(footAngle*Math.PI/180)*foot.length:0),y:origin.y+Math.sin(finalRoot*Math.PI/180)*L1+Math.sin(finalChild*Math.PI/180)*L2+(foot?Math.sin(footAngle*Math.PI/180)*foot.length:0)},error=Math.hypot(actualEnd.x-args.target.x,actualEnd.y-args.target.y);return{keyframe:key,requestedTarget:args.target,actualEnd,error,reachable:error<.01};
      });
    case 'studio_upsert_character_pose_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Pose keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === instance.characterId);
        if (!character?.skeleton) throw new Error('Character has no skeleton');
        const entries = Object.entries(args.pose);
        if (entries.length > 256) throw new Error('Pose exceeds 256 bones');
        const bones = new Map(character.skeleton.bones.map(bone => [bone.id, bone]));
        for (const [boneId, angle] of entries) {
          const bone = bones.get(boneId);
          if (!bone) throw new Error('Unknown bone ID: ' + boneId);
          if (!Number.isFinite(angle) || angle < bone.minRotation || angle > bone.maxRotation) throw new Error('Bone rotation is outside configured rotation limits');
        }
        const keys = instance.poseKeyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Pose keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, pose: Object.fromEntries(entries), ...(args.easing ?? previous?.easing ? { easing: args.easing ?? previous.easing } : {}) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.poseKeyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });
    case 'studio_animate_transform':
      return await mutateProject(client, userId, args, project => {
        const result = animateTransformOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, durationFrames: result.durationFrames, easing: result.easing, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_character_transform_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (args.frame > scene.durationFrames) throw new Error('Transform keyframe exceeds scene duration');
        const instance = scene.characters.find(item => item.id === args.instanceId);
        if (!instance) throw new Error('Character instance not found');
        const keys = instance.keyframes ?? [];
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Transform keyframe already exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x, 'x'), y: finite(args.y, 'y'), rotation: finite(args.rotation, 'rotation', -360000, 360000), scaleX: finite(args.scaleX, 'scaleX', 0.01, 100), scaleY: finite(args.scaleY, 'scaleY', 0.01, 100) };
        if (index >= 0) keys[index] = keyframe; else keys.push(keyframe);
        instance.keyframes = keys.sort((a, b) => a.frame - b.frame);
        return { keyframe };
      });

    case 'studio_create_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.frame>scene.durationFrames)throw new Error('Raster cel frame exceeds scene duration');
        if(args.width!==project.settings.width||args.height!==project.settings.height)throw new Error('A full-frame raster cel must match exact project canvas dimensions');
        if((layer.rasterCels??[]).some(cel=>cel.frame===args.frame))throw new Error('A raster cel already exists on this layer and frame');
        const cel=createRasterCel({id:crypto.randomUUID(),frame:args.frame,width:args.width,height:args.height,data:args.data});
        layer.rasterCels=[...(layer.rasterCels??[]),cel].sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_read_raster_cel': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');
      const cel=layer.rasterCels?.find(item=>item.id===args.celId);if(!cel)throw new Error('Raster cel not found');return readRasterCel(cel);
    }
    case 'studio_patch_raster_cel':
    case 'studio_brush_raster_cel':
    case 'studio_batch_raster_strokes':
    case 'studio_fill_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const current=layer.rasterCels[index];let next=current;if(name==='studio_patch_raster_cel')next=patchRasterCel(current,args);else if(name==='studio_brush_raster_cel')next=strokeRasterCel(current,args);else if(name==='studio_batch_raster_strokes')next=batchStrokeRasterCel(current,args.strokes);else next=fillRasterCel(current,args);
        layer.rasterCels[index]=next;projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,celId:next.id,frame:next.frame,width:next.width,height:next.height,rgbaBytes:next.width*next.height*4};
      });
    case 'studio_duplicate_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        if(args.sourceFrame===args.targetFrame)throw new Error('Source and target frames must differ');
        if(args.targetFrame>scene.durationFrames)throw new Error('Target frame exceeds scene duration');
        const source=(layer.rasterCels??[]).find(item=>item.frame===args.sourceFrame);if(!source)throw new Error('Source raster cel not found');
        const existing=(layer.rasterCels??[]).findIndex(item=>item.frame===args.targetFrame);
        if(existing>=0&&args.replaceExisting!==true)throw new Error('Target frame already contains a raster cel');
        const cel=duplicateRasterCel(source,{id:crypto.randomUUID(),frame:args.targetFrame});
        if(existing>=0)layer.rasterCels[existing]=cel;else layer.rasterCels=[...(layer.rasterCels??[]),cel];
        layer.rasterCels.sort((a,b)=>a.frame-b.frame);projectSchema.parse(project);
        return {sceneId:scene.id,layerId:layer.id,cel:{id:cel.id,frame:cel.frame,width:cel.width,height:cel.height,format:cel.format,rgbaBytes:cel.width*cel.height*4}};
      });
    case 'studio_delete_raster_cel':
      return await mutateProject(client,userId,args,project=>{
        const scene=project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
        const layer=scene.layers.find(item=>item.id===args.layerId);if(!layer)throw new Error('Layer not found');if(layer.locked)throw new Error('Target layer is locked');
        const index=(layer.rasterCels??[]).findIndex(item=>item.id===args.celId);if(index<0)throw new Error('Raster cel not found');
        const [deleted]=layer.rasterCels.splice(index,1);projectSchema.parse(project);return {sceneId:scene.id,layerId:layer.id,deletedCelId:deleted.id};
      });
    case 'studio_diff_scene_frames': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const scene = current.project.scenes.find(item => item.id === args.sceneId);
      if (!scene) throw new Error('Scene not found');
      return { ...diffSceneFrames(current.project, scene, args.fromFrame, args.toFrame), projectSha256: current.revision.sha256 };
    }
    case 'studio_get_frame':
    case 'studio_render_frame_readback': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      if(args.frame>scene.durationFrames)throw new Error('Frame exceeds scene duration');
      const rendered=renderSceneFramePng(current.project,scene,args.frame);
      if(rendered.png.length>3_500_000)throw new Error('PNG frame exceeds the 3.5 MiB MCP response budget; reduce project dimensions or use a render job');
      const rgbaBinary=atob(rendered.rgba),rgbaBytes=new Uint8Array(rgbaBinary.length);for(let i=0;i<rgbaBinary.length;i++)rgbaBytes[i]=rgbaBinary.charCodeAt(i);
      if(args.includeRgba===true&&rendered.png.length+rgbaBytes.byteLength>3_500_000)throw new Error('Combined PNG and RGBA payload exceeds the 3.5 MiB MCP response budget; request PNG only');
      const result={frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),rgbaSha256:await sha256Hex(rgbaBytes),pngSha256:await sha256Hex(rendered.png),projectSha256:current.revision.sha256};
      if(args.includeRgba===true){if(rgbaBytes.byteLength>1024*1024)throw new Error('Optional RGBA readback is limited to 1 MiB; request the PNG image without includeRgba');result.rgbaBase64=rendered.rgba;}
      return result;
    }
    case 'studio_get_frames': {
      const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
      const scene=current.project.scenes.find(item=>item.id===args.sceneId);if(!scene)throw new Error('Scene not found');
      const step=args.step??1;
      if(args.fromFrame>args.toFrame)throw new Error('fromFrame must not exceed toFrame');
      if(args.toFrame>scene.durationFrames)throw new Error('toFrame exceeds scene duration');
      const count=Math.floor((args.toFrame-args.fromFrame)/step)+1;
      if(count>8)throw new Error('Frame range exceeds the 8-frame limit; increase step or split the request');
      const frames=[];let totalPngBytes=0;
      for(let frame=args.fromFrame;frame<=args.toFrame;frame+=step){
        const rendered=renderSceneFramePng(current.project,scene,frame);
        totalPngBytes+=rendered.png.length;
        if(totalPngBytes>3_500_000)throw new Error('Frame range exceeds the 3.5 MiB total PNG response budget; increase step or split the request');
        frames.push({frame:rendered.frame,width:rendered.width,height:rendered.height,objectCount:rendered.objectCount,rasterOperations:rendered.rasterOperations,pngBase64:rendered.png.toString('base64'),pngSha256:await sha256Hex(rendered.png)});
      }
      return {sceneId:scene.id,fromFrame:args.fromFrame,toFrame:args.toFrame,step,frameCount:frames.length,totalPngBytes,projectSha256:current.revision.sha256,frames};
    }
    case 'studio_pixel_diff': return diffRgbaFrames(args.width,args.height,args.expectedRgba,args.actualRgba);
    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer); projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const count = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (count >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        if (args.kind === 'image') {
          if (typeof args.assetId !== 'string') throw new Error('Image objects require an assetId');
          const asset = project.assets?.find(candidate => candidate.id === args.assetId);
          if (!asset || asset.mimeType !== 'image/png') throw new Error('Image objects require an existing image/png asset');
        } else if (args.assetId !== undefined) throw new Error('Only image objects may reference an asset');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.frameStart !== undefined ? { frameStart: finite(args.frameStart, 'Object frameStart', 1, scene.durationFrames) } : {}), ...(args.frameEnd !== undefined ? { frameEnd: finite(args.frameEnd, 'Object frameEnd', 1, scene.durationFrames) } : {}), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}), ...(args.kind === 'image' ? { assetId: args.assetId } : {}) };
        if ((object.frameStart ?? 1) > (object.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        layer.objects.push(object); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object };
      });
    case 'studio_update_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const patch = args.patch;
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','frameStart','frameEnd','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity','frameStart','frameEnd']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : key === 'frameStart' || key === 'frameEnd' ? [1,scene.durationFrames] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if ((next.frameStart ?? 1) > (next.frameEnd ?? scene.durationFrames)) throw new Error('Object frameStart must not exceed frameEnd');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, object: next };
      });
    case 'studio_upsert_object_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or keyframe exceeds scene duration');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer || layer.locked) throw new Error('Layer not found or is locked');
        const object = layer.objects.find(item => item.id === args.objectId);
        if (!object) throw new Error('Drawing object not found');
        const keys = object.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Object keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing object keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        if (Math.abs(args.scaleX) < 0.01 || Math.abs(args.scaleY) < 0.01) throw new Error('Object keyframe scale magnitude must be at least 0.01');
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',-100,100), scaleY: finite(args.scaleY,'scaleY',-100,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project); return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
      });
    case 'studio_update_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        const patch = args.patch;
        const allowed = new Set(['name','visible','locked','opacity','zIndex']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Layer patch contains unsupported fields');
        if (layer.locked && !(Object.keys(patch).length === 1 && patch.locked === false)) throw new Error('A locked layer must be explicitly unlocked before editing metadata');
        const next = { ...layer };
        if (patch.name !== undefined) { const name = patch.name.trim(); if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty'); next.name = name; }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next; projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
      });
    case 'studio_camera_follow':
      return await mutateProject(client, userId, args, project => {
        const result = cameraFollowOnProject(project, args.sceneId, args.instanceId, args);
        Object.assign(project, result.project);
        return { sceneId: result.sceneId, instanceId: result.instanceId, startFrame: result.startFrame, endFrame: result.endFrame, keyframes: result.keyframes, replacedKeyframes: result.replacedKeyframes };
      });

    case 'studio_upsert_camera_keyframe':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene || args.frame > scene.durationFrames) throw new Error('Scene not found or camera keyframe exceeds scene duration');
        const camera = scene.camera ?? { x: project.settings.width / 2, y: project.settings.height / 2, zoom: 1, rotation: 0 };
        const keys = camera.keyframes ?? [];
        if (keys.length >= 1000 && !keys.some(key => key.frame === args.frame)) throw new Error('Camera keyframe limit reached');
        if (new Set(keys.map(key => key.frame)).size !== keys.length) throw new Error('Existing camera keyframes contain duplicate frame positions');
        const index = keys.findIndex(key => key.frame === args.frame);
        if (index >= 0 && args.replaceExisting !== true) throw new Error('Camera keyframe exists; set replaceExisting=true to replace it');
        const previous = index >= 0 ? keys[index] : null;
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'Camera x'), y: finite(args.y,'Camera y'), zoom: finite(args.zoom,'Camera zoom',0.1,8), rotation: finite(args.rotation,'Camera rotation',-360,360), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        scene.camera = { ...camera, keyframes: [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame) };
        projectSchema.parse(project); return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1); projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });

    case 'studio_enqueue_render': {
      const projectId = safeId(args.projectId, 'project ID');
      const sceneId = safeId(args.sceneId, 'scene ID');
      if (typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(args.idempotencyKey)) throw new Error('Invalid render idempotency key');
      const validatePrefix = (value, label) => {
        if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\\\')) throw new Error('Invalid ' + label);
        const parts = value.split('/');
        if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId
          || parts.some(part => !/^[A-Za-z0-9._-]{1,120}$/.test(part) || part === '.' || part.includes('..'))) throw new Error(label + ' must stay inside the authenticated account/project/scene namespace');
        return value;
      };
      const inputPrefix = validatePrefix(args.inputPrefix, 'inputPrefix');
      const outputPrefix = validatePrefix(args.outputPrefix, 'outputPrefix');
      if (inputPrefix === outputPrefix) throw new Error('Render input and output prefixes must differ');
      const { width, height, fps, frameCount } = args;
      if (!Number.isInteger(width) || width < 16 || width > 3840 || width % 2 !== 0
        || !Number.isInteger(height) || height < 16 || height > 2160 || height % 2 !== 0
        || !Number.isInteger(fps) || fps < 1 || fps > 60
        || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new Error('Invalid render profile');
      const priority = args.priority ?? 0;
      const maxAttempts = args.maxAttempts ?? 3;
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('Invalid render queue priority or retry limit');
      const payload = { ownerId: userId, projectId, sceneId, inputPrefix, outputPrefix, width, height, fps, frameCount };
      const scopedKey = userId + ':' + args.idempotencyKey;
      const fields = 'id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at';
      const inserted = await client.from('rim_render_jobs').insert({
        project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey, payload,
        priority, max_attempts: maxAttempts,
      }).select(fields).single();
      if (!inserted.error && inserted.data) return { job: inserted.data, idempotent: false };
      if (inserted.error?.code !== '23505') throw new Error('Render enqueue failed: ' + (inserted.error?.message ?? 'database error'));
      const existing = await client.from('rim_render_jobs').select(fields + ',payload')
        .eq('idempotency_key', scopedKey).eq('payload->>ownerId', userId).maybeSingle();
      if (existing.error || !existing.data || stable(existing.data.payload) !== stable(payload)) throw new Error('Render idempotency conflict');
      return { job: Object.fromEntries(Object.entries(existing.data).filter(([key]) => key !== 'payload')), idempotent: true };
    }
    case 'studio_get_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const { data, error } = await client.from('rim_render_jobs')
        .select('id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (error || !data) throw new Error('Render job not found for this account');
      if (data.status === 'succeeded' && data.result?.bucket === 'rim-render-artifacts'
        && typeof data.result.path === 'string' && data.result.path.startsWith(userId + '/')) {
        const signed = await client.storage.from('rim-render-artifacts').createSignedUrl(data.result.path, 3600);
        if (signed.error || !signed.data?.signedUrl) throw new Error('Could not create an account-scoped MP4 download URL');
        return { ...data, download: { url: signed.data.signedUrl, expiresInSeconds: 3600 } };
      }
      return data;
    }
    case 'studio_cancel_render_job': {
      if (typeof args.jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.jobId)) throw new Error('Invalid render job ID');
      const now = new Date().toISOString();
      const { data, error } = await client.from('rim_render_jobs').update({
        status: 'cancelled', completed_at: now, updated_at: now,
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq('id', args.jobId).eq('payload->>ownerId', userId)
        .in('status', ['queued','leased','running']).select('id,status').maybeSingle();
      if (error) throw new Error('Render job cancellation failed');
      if (data) return { id: data.id, status: data.status, cancelled: true };
      const current = await client.from('rim_render_jobs').select('id,status')
        .eq('id', args.jobId).eq('payload->>ownerId', userId).maybeSingle();
      if (current.error || !current.data) throw new Error('Render job not found for this account');
      return { id: current.data.id, status: current.data.status, cancelled: current.data.status === 'cancelled' };
    }
    default:
      throw new Error('Tool is not implemented by the remote Studio MCP endpoint: ' + name);
  }
}

export async function handleMcpMessage(client, userId, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const id = message.id ?? null;
  try {
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS, _meta: { registryVersion: getMcpRegistryVersion(MCP_TOOLS, '0.5.0') } } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
        if (name === 'studio_read_asset' && result?.asset?.dataBase64) {
          const { dataBase64, ...metadata } = result.asset;
          const mediaType = result.asset.mimeType.startsWith('image/') ? 'image' : 'audio';
          return { jsonrpc: '2.0', id, result: { content: [
            { type: mediaType, data: dataBase64, mimeType: result.asset.mimeType },
            { type: 'text', text: JSON.stringify({ sha256: result.sha256, asset: metadata }) },
          ], isError: false } };
        }
        if ((name === 'studio_get_frame' || name === 'studio_render_frame_readback') && result?.pngBase64) {
          const { pngBase64, ...metadata } = result;
          return { jsonrpc: '2.0', id, result: { content: [
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(metadata) },
          ], isError: false } };
        }
        if (name === 'studio_get_frames' && Array.isArray(result?.frames)) {
          const content = result.frames.map(({ pngBase64, ...frame }) => ({ type: 'image', data: pngBase64, mimeType: 'image/png' }));
          content.push({ type: 'text', text: JSON.stringify({ ...result, frames: result.frames.map(({ pngBase64, ...frame }) => frame) }) });
          return { jsonrpc: '2.0', id, result: { content, isError: false } };
        }
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
  }
}
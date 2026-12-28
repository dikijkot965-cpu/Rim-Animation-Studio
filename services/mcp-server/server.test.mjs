import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, chmod, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { inflateSync } from 'node:zlib';
import { renderSceneFramePng, rasterLine, rasterPolygon, evaluateObjectTransform } from './headlessRenderer.mjs';
import { createRenderWorkerServer } from '../render-worker/server.mjs';
import { safeProjectPath, validateProject, tools as mcpTools, createMcpHttpServer, isReadOnlyTool, isProjectMutationTool, callTool } from './server.mjs';
import { getMcpRegistryVersion } from '../../src/core/mcpRegistryVersion.mjs';

function pcmWavBase64({ sampleRate = 44100, frames = 4410, sample = 0.25 } = {}) {
  const dataBytes = frames * 2, wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii'); wav.writeUInt32LE(36 + dataBytes, 4); wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii'); wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i += 1) wav.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  return wav.toString('base64');
}
function pcmWavAsset() {
  const dataBase64 = pcmWavBase64(), bytes = Buffer.from(dataBase64, 'base64');
  return {
    id: 'voice-wav', name: 'Voice', category: 'audio', mimeType: 'audio/wav', extension: 'wav',
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    dataBase64, description: '', tags: [], createdAt: new Date().toISOString(),
  };
}
function pngHeader(width, height) {
  const data = Buffer.alloc(24);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(data);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

test('all project-writing MCP tools use per-project optimistic-concurrency serialization', () => {
  const writes = [
    'studio_write_project', 'studio_register_asset', 'studio_set_scene_asset',
    'studio_create_character_dna', 'studio_add_character_to_scene',
    'studio_remove_character_instance', 'studio_update_character_dna',
    'studio_set_character_lock', 'studio_update_character_mesh',
    'studio_create_layer', 'studio_update_layer', 'studio_upsert_camera_keyframe',
    'studio_create_drawing_object', 'studio_update_drawing_object',
    'studio_delete_drawing_object', 'studio_create_raster_cel',
    'studio_duplicate_raster_cel', 'studio_patch_raster_cel',
    'studio_brush_raster_cel', 'studio_batch_raster_strokes',
    'studio_fill_raster_cel', 'studio_delete_raster_cel',
    'studio_upsert_object_keyframe', 'studio_upsert_character_pose_keyframe',
    'studio_upsert_character_transform_keyframe', 'studio_animate_transform', 'studio_animate_path', 'studio_generate_character_cycle',
    'studio_camera_follow', 'studio_camera_shot', 'studio_camera_move', 'studio_create_scene_from_plan',
    'studio_save_motion_clip', 'studio_apply_motion_clip',
    'studio_delete_motion_clip', 'studio_restore_project_revision',
    'studio_set_character_reference_asset', 'studio_batch_edit_character_timeline',
    'studio_batch_edit_layer_timeline', 'studio_set_character_pose_by_name', 'studio_manage_character_pose_library', 'studio_set_character_mouth_keyframes', 'studio_set_character_face_keyframes',
    'studio_upsert_animation_layer', 'studio_set_secondary_motion', 'studio_set_rig_constraints',
    'studio_set_bezier_curve', 'studio_solve_character_ik',
    'studio_audio_set_lipsync', 'studio_audio_align_lipsync_from_transcript', 'studio_audio_generate_ducking', 'studio_audio_create_dialogue_block', 'studio_audio_create_track', 'studio_audio_update_track', 'studio_audio_delete_track', 'studio_audio_create_clip', 'studio_audio_update_clip', 'studio_audio_delete_clip', 'studio_audio_batch_update_clips', 'studio_audio_attach_voiceover',
  ];
  for (const name of writes) assert.equal(isProjectMutationTool(name), true, name + ' must be serialized');
  for (const name of ['studio_read_project', 'studio_read_character_rig', 'studio_read_character_pose_library', 'studio_read_character_timeline', 'studio_get_frames', 'studio_list_assets', 'studio_read_asset']) {
    assert.equal(isProjectMutationTool(name), false, name + ' must remain read-only');
  }
});

function validProject(overrides = {}) {
  const timestamp = '2026-12-07T00:00:00.000Z';
  return {
    format: 'rimanim', schemaVersion: 1, id: 'project-valid', name: 'Valid project',
    createdAt: timestamp, updatedAt: timestamp,
    settings: { width: 1920, height: 1080, fps: 24 },
    characters: [],
    scenes: [{ id: 'scene-valid', name: 'Scene', durationFrames: 24, background: '#ffffff', layers: [], characters: [] }],
    ...overrides,
  };
}
test('MCP writes bounded facial performance tracks with optimistic concurrency and schema-level uniqueness', async t => {
  const name = 'face-track-mcp-' + process.pid + '.rimanim';
  const path = safeProjectPath(name);
  await mkdir(dirname(path), { recursive: true });
  const scene = {
    id: 'scene-face', name: 'Face Track', durationFrames: 24, background: '#ffffff',
    layers: [], characters: [{ id: 'face-instance', characterId: 'face-dna', name: 'Face', keyframes: [] }],
  };
  await writeFile(path, JSON.stringify(validProject({ id: 'face-project', characters: [{ id: 'face-dna', name: 'Face DNA', description: '', palette: [], locked: false, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 }, appearance: { hair: '', eyes: '', clothing: '', accessories: [] } }], scenes: [scene] })));
  t.after(async () => { await rm(path, { force: true }); });
  const initialSha = createHash('sha256').update(await readFile(path)).digest('hex');
  const keyframes = [
    { id: 'face-a', frame: 1, eyeOpenLeft: 1, eyeOpenRight: 1, gazeX: 0, gazeY: 0, browLeft: 0, browRight: 0, jawOpen: 0, smile: 0 },
    { id: 'face-b', frame: 12, eyeOpenLeft: 0.7, eyeOpenRight: 0.8, gazeX: 0.4, gazeY: -0.2, browLeft: 0.3, browRight: 0.2, jawOpen: 0.6, smile: 0.5 },
  ];
  const saved = await callTool('studio_set_character_face_keyframes', {
    name, sceneId: scene.id, instanceId: 'face-instance', expectedSha256: initialSha, keyframes,
  });
  assert.equal(saved.faceKeyCount, 2);
  assert.deepEqual(saved.faceKeyframes, keyframes);
  const persisted = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(persisted.scenes[0].characters[0].faceKeyframes, keyframes);
  const timeline = await callTool('studio_read_character_timeline', { name, sceneId: scene.id, instanceId: 'face-instance' });
  assert.deepEqual(timeline.faceKeyframes, keyframes);
  assert.equal(timeline.faceKeyCount, 2);
  assert.equal(timeline.mouthKeyCount, 0);
  const currentSha = createHash('sha256').update(await readFile(path)).digest('hex');
  await assert.rejects(callTool('studio_set_character_face_keyframes', {
    name, sceneId: scene.id, instanceId: 'face-instance', expectedSha256: currentSha,
    keyframes: [keyframes[0], { ...keyframes[1], id: 'face-c', frame: 1 }],
  }), /Face keyframe frames must be unique/);
  await assert.rejects(callTool('studio_set_character_face_keyframes', {
    name, sceneId: scene.id, instanceId: 'face-instance', expectedSha256: currentSha,
    keyframes: [{ ...keyframes[0], frame: 25 }],
  }), /inside the scene duration/);
  await assert.rejects(callTool('studio_set_character_face_keyframes', {
    name, sceneId: scene.id, instanceId: 'face-instance', expectedSha256: '0'.repeat(64), keyframes,
  }), /changed since it was read/);
});

async function unusedPort() {
  const server = createNetServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('headless object transform uses browser-compatible shortest-path rotation interpolation', () => {
  const makeObject = (from, to, easing = 'linear') => ({
    x: 0, y: 0, opacity: 1,
    keyframes: [
      { id: 'a', frame: 1, x: 0, y: 0, rotation: from, scaleX: 1, scaleY: 1, opacity: 1, easing },
      { id: 'b', frame: 11, x: 10, y: 20, rotation: to, scaleX: 2, scaleY: 3, opacity: 0.5 },
    ],
  });
  assert.equal(evaluateObjectTransform(makeObject(350, 10), 6).rotation, 360,
    '350° to 10° takes the positive 20° path rather than rotating backwards through 340°');
  assert.equal(evaluateObjectTransform(makeObject(10, 350), 6).rotation, 0,
    '10° to 350° takes the negative 20° path');
  assert.equal(evaluateObjectTransform(makeObject(170, -170), 6).rotation, 180,
    'angles across the ±180° boundary interpolate over the shortest path');
  const eased = evaluateObjectTransform(makeObject(350, 10, 'ease-in'), 6);
  assert.equal(eased.rotation, 355);
  assert.equal(eased.x, 2.5);
  assert.equal(eased.y, 5);
  assert.equal(eased.opacity, 0.875);
});

test('reconciles durable frame files and recovers interrupted encoding after restart', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-recovery-'));
  const token = 'restart-recovery-test-token-with-sufficient-length';
  const auth = { authorization: `Bearer ${token}` };
  let server = createRenderWorkerServer({ token, rootDir });
  let base = await listen(server);
  t.after(async () => { await close(server); await rm(rootDir, { recursive: true, force: true }); });

  const created = await fetch(base + '/v1/jobs', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const uploaded = await fetch(`${base}/v1/jobs/${id}/frames/1`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: pngHeader(1920, 1080),
  });
  assert.equal(uploaded.status, 201);
  await close(server);

  const manifestPath = join(rootDir, id, 'job.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.status = 'encoding';
  await writeFile(manifestPath, JSON.stringify(manifest));

  server = createRenderWorkerServer({ token, rootDir, ffmpegPath: '/missing-ffmpeg' });
  base = await listen(server);
  const status = await fetch(base + '/v1/jobs/' + id, { headers: auth });
  assert.equal(status.status, 200);
  const recovered = await status.json();
  assert.equal(recovered.status, 'uploading');
  assert.equal(recovered.uploadedFrames, 1);
  assert.match(recovered.error, /interrupted by worker restart/);

  const retry = await fetch(base + '/v1/jobs/' + id + '/retry', { method: 'POST', headers: auth });
  assert.equal(retry.status, 202);
});

test('lists durable jobs through the queue endpoint', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-queue-list-'));
  const token = 'queue-list-test-token-with-sufficient-length';
  const server = createRenderWorkerServer({ token, rootDir });
  const base = await listen(server);
  t.after(async () => { await close(server); await rm(rootDir, { recursive: true, force: true }); });
  const created = await fetch(base + '/v1/jobs', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(created.status, 201);
  const listed = await fetch(base + '/v1/jobs', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(listed.status, 200);
  const body = await listed.json();
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].status, 'uploading');
});

test('MCP project boundary rejects traversal and malformed project payloads', () => {
  assert.throws(() => safeProjectPath('../outside.rimanim'), /simple .rimanim filename/);
  assert.throws(() => safeProjectPath('folder/project.rimanim'), /simple .rimanim filename/);
  assert.throws(() => validateProject([]), /JSON object/);
  assert.throws(() => validateProject({ id: 'x', scenes: [], characters: [] }), /schemaVersion/);
  const valid = validProject({ id: 'project-1' });
  assert.deepEqual(validateProject(valid), valid);
  assert.throws(() => validateProject({ ...valid, schemaVersion: 2 }), /schemaVersion/);
  assert.throws(() => validateProject({ ...valid, scenes: [] }), /at least 1/);
});

test('MCP exposes project and durable render lifecycle tools with strict input schemas', async () => {
  const names = mcpTools.map(tool => tool.name);
  assert.equal(names.length, 118, 'the full Node MCP tool inventory remains in sync with the documented contract');
  assert.equal(new Set(names).size, names.length, 'MCP tool names must be unique');
  assert.ok(names.includes('studio_set_scene_duration'));
  assert.ok(names.includes('studio_review_pack'));
  assert.equal(isReadOnlyTool('studio_review_pack'), true, 'explicit review packs must remain read-only');
  assert.ok(names.includes('studio_apply_shot_list'));
  assert.equal(isProjectMutationTool('studio_apply_shot_list'), true, 'shot-list edits must use the serialized project mutation queue');
  assert.ok(names.includes('studio_apply_character_preset'));
  assert.equal(isProjectMutationTool('studio_apply_character_preset'), true, 'character presets must use the serialized project mutation queue');
  assert.equal(isProjectMutationTool('studio_set_scene_duration'), true, 'scene duration changes must use the serialized project mutation queue');
  const starterTool = mcpTools.find(tool => tool.name === 'studio_create_starter_project');
  assert.deepEqual(starterTool.inputSchema.properties.durationSeconds.enum, [8,12,15,20]);
  assert.ok(names.includes('studio_batch_raster_strokes'));
  assert.ok(names.includes('studio_duplicate_raster_cel'));
  assert.ok(names.includes('studio_animate_pose_clip'), 'local MCP must expose named-pose clip authoring');
  assert.ok(names.includes('studio_analyze_scene_quality'), 'local MCP must expose bounded scene quality review');
  assert.equal(isProjectMutationTool('studio_analyze_scene_quality'), false, 'scene quality review must remain read-only');
  assert.equal(isProjectMutationTool('studio_animate_pose_clip'), true, 'pose clips must use the serialized project mutation queue');
  assert.equal(isProjectMutationTool('studio_set_rig_constraints'), true, 'rig constraint changes must use the serialized project mutation queue');
  assert.equal(isProjectMutationTool('studio_set_character_mouth_keyframes'), true, 'viseme keyframe changes must use the serialized project mutation queue');
  assert.equal(isProjectMutationTool('studio_audio_create_clip'), true, 'audio clip edits must use the serialized project mutation queue');
  assert.ok(names.includes('studio_audio_generate_dialogue_block'), 'local MCP must expose one-call server-side Piper dialogue generation');
  assert.equal(isProjectMutationTool('studio_audio_generate_dialogue_block'), true, 'server-side dialogue generation must use the serialized project mutation queue');
  assert.ok(names.includes('studio_audio_synthesize_voiceover'), 'local MCP must expose the canonical server-side voiceover tool name');
  assert.equal(isProjectMutationTool('studio_audio_synthesize_voiceover'), true, 'voiceover synthesis must use the serialized project mutation queue');
  assert.ok(names.includes('studio_register_asset'));
  assert.ok(names.includes('studio_list_assets'));
  assert.ok(names.includes('studio_read_asset'));
  assert.ok(names.includes('studio_get_frame'));
  assert.ok(names.includes('studio_get_frames'));
  assert.equal(isReadOnlyTool('studio_get_frame'), true);
  assert.equal(isReadOnlyTool('studio_get_frames'), true);
  assert.equal(isReadOnlyTool('studio_diff_scene_frames'), true);
  assert.ok(names.includes('studio_set_scene_asset'));
  assert.ok(names.includes('studio_set_character_reference_asset'));
  assert.equal(isReadOnlyTool('studio_list_assets'), true);
  assert.equal(isReadOnlyTool('studio_read_asset'), true);
  assert.equal(isReadOnlyTool('studio_register_asset'), false);
  assert.equal(isReadOnlyTool('studio_set_scene_asset'), false);
  assert.equal(isReadOnlyTool('studio_set_character_reference_asset'), false);
  assert.ok(names.includes('studio_camera_shake'));
  assert.ok(names.includes('studio_capabilities'));
  assert.ok(isReadOnlyTool('studio_capabilities'));
  const capabilityCatalog = await callTool('studio_capabilities', {});
  assert.equal(capabilityCatalog.toolCount, mcpTools.length);
  assert.equal(capabilityCatalog.featureFlags.cameraMoves, true);
  assert.equal(capabilityCatalog.featureFlags.cameraShake, true);
  assert.equal(capabilityCatalog.featureFlags.layerTimelineReadback, true);
  assert.equal(capabilityCatalog.featureFlags.layerTimelineBatchEditing, true);
  assert.equal(capabilityCatalog.registryVersion, getMcpRegistryVersion(mcpTools, '0.2.0'));
  assert.equal(capabilityCatalog.featureFlags.frameReadback, true);
  assert.equal(capabilityCatalog.featureFlags.frameRangeReadback, true);
  assert.equal(capabilityCatalog.featureFlags.characterRigReadback, true);
  assert.equal(capabilityCatalog.featureFlags.namedBonePoseAuthoring, true);
  assert.equal(capabilityCatalog.featureFlags.timelineBatchEditing, true);
  assert.equal(capabilityCatalog.featureFlags.motionLibrary, true);
  assert.equal(capabilityCatalog.featureFlags.rasterCelAuthoring, true);
  assert.equal(capabilityCatalog.featureFlags.sceneDiff, true);
  assert.equal(capabilityCatalog.featureFlags.animationLayers, true);
  assert.equal(capabilityCatalog.featureFlags.bezierCurves, true);
  assert.equal(capabilityCatalog.featureFlags.secondaryMotion, true);
  assert.equal(capabilityCatalog.featureFlags.ikPoseAuthoring, true);
  assert.equal(capabilityCatalog.featureFlags.footPlant, true);
  assert.equal(capabilityCatalog.featureFlags.mouthKeyframeAuthoring, true);
  assert.equal(capabilityCatalog.featureFlags.faceKeyframeAuthoring, true);
  const faceTrackTool=mcpTools.find(tool=>tool.name==='studio_set_character_face_keyframes');
  assert.ok(faceTrackTool,'local MCP must expose facial performance track authoring');
  assert.equal(faceTrackTool.inputSchema.properties.keyframes.maxItems,1000);
  assert.deepEqual(faceTrackTool.inputSchema.properties.keyframes.items.required,['id','frame','eyeOpenLeft','eyeOpenRight','gazeX','gazeY','browLeft','browRight','jawOpen','smile']);
  assert.equal(isProjectMutationTool('studio_set_character_face_keyframes'),true);
  assert.equal(capabilityCatalog.featureFlags.audioTimelineManagement, true);
  assert.equal(capabilityCatalog.featureFlags.lipSyncAuthoring, true);
  assert.equal(capabilityCatalog.featureFlags.transcriptGuidedLipSync, true);
  assert.ok(names.includes('studio_read_project'));
  assert.ok(names.includes('studio_project_summary'));
  assert.ok(names.includes('studio_read_scene'));
  assert.ok(names.includes('studio_read_character'));
  assert.ok(names.includes('studio_read_character_mesh'));
  assert.ok(names.includes('studio_read_character_rig'));
  assert.ok(names.includes('studio_read_character_pose_library'));
  assert.ok(names.includes('studio_manage_character_pose_library'));
  assert.equal(capabilityCatalog.featureFlags.characterPoseLibrary, true);
  assert.equal(isReadOnlyTool('studio_read_character_pose_library'), true);
  assert.equal(isProjectMutationTool('studio_manage_character_pose_library'), true);
  const rigReadbackTool = mcpTools.find(tool => tool.name === 'studio_read_character_rig');
  assert.ok(rigReadbackTool.inputSchema.properties.sceneId && rigReadbackTool.inputSchema.properties.instanceId && rigReadbackTool.inputSchema.properties.frame);
  assert.ok(names.includes('studio_read_character_timeline'));
  assert.ok(names.includes('studio_evaluate_character_pose'));
  assert.ok(names.includes('studio_set_character_pose_by_name'));
  assert.ok(names.includes('studio_batch_edit_character_timeline'));
  assert.equal(isReadOnlyTool('studio_read_character_rig'), true);
  assert.equal(isReadOnlyTool('studio_read_character_timeline'), true);
  assert.equal(isReadOnlyTool('studio_evaluate_character_pose'), true);
  assert.equal(isReadOnlyTool('studio_set_character_pose_by_name'), false);
  assert.ok(names.includes('studio_update_character_mesh'));
  assert.equal(isReadOnlyTool('studio_read_character_mesh'), true);
  assert.equal(isReadOnlyTool('studio_update_character_mesh'), false);
  assert.ok(names.includes('studio_create_character_dna'));
  assert.ok(names.includes('studio_list_motion_clips'));
  assert.ok(names.includes('studio_save_motion_clip'));
  assert.ok(names.includes('studio_apply_motion_clip'));
  assert.ok(names.includes('studio_delete_motion_clip'));
  assert.ok(names.includes('studio_add_character_to_scene'));
  assert.ok(names.includes('studio_remove_character_instance'));
  assert.ok(names.includes('studio_create_character_dna'));
  assert.ok(names.includes('studio_add_character_to_scene'));
  assert.ok(names.includes('studio_remove_character_instance'));
  assert.ok(names.includes('studio_update_character_dna'));
  assert.ok(names.includes('studio_set_character_lock'));
  assert.ok(names.includes('studio_create_layer'));
  assert.ok(names.includes('studio_update_layer'));
  assert.ok(names.includes('studio_upsert_camera_keyframe'));
  assert.ok(names.includes('studio_delete_drawing_object'));
  assert.ok(names.includes('studio_create_drawing_object'));
  assert.ok(names.includes('studio_update_drawing_object'));
  const objectPatchTool = mcpTools.find(tool => tool.name === 'studio_update_drawing_object');
  const objectCreateTool = mcpTools.find(tool => tool.name === 'studio_create_drawing_object');
  assert.ok(objectCreateTool.inputSchema.properties.frameStart);
  assert.ok(objectCreateTool.inputSchema.properties.frameEnd);
  assert.ok(objectPatchTool.inputSchema.properties.patch.properties.frameStart);
  assert.ok(objectPatchTool.inputSchema.properties.patch.properties.frameEnd);
  const objectKeyframeTool = mcpTools.find(tool => tool.name === 'studio_upsert_object_keyframe');
  assert.equal(objectKeyframeTool.inputSchema.properties.scaleX.minimum, -100, 'local MCP publishes mirrored object scale');
  assert.equal(objectPatchTool.inputSchema.properties.patch.additionalProperties, false);
  assert.ok(objectPatchTool.inputSchema.properties.patch.properties.points.items.required.includes('x'));
  assert.ok(objectPatchTool.inputSchema.properties.patch.properties.points.items.required.includes('y'));
  assert.ok(names.includes('studio_upsert_object_keyframe'));
  assert.ok(names.includes('studio_upsert_character_pose_keyframe'));
  assert.ok(names.includes('studio_upsert_animation_layer'));
  assert.ok(names.includes('studio_set_bezier_curve'));
  assert.ok(names.includes('studio_set_secondary_motion'));
  assert.ok(names.includes('studio_set_rig_constraints'));
  assert.ok(names.includes('studio_set_character_mouth_keyframes'));
  assert.ok(names.includes('studio_set_character_face_keyframes'));
  assert.ok(names.includes('studio_audio_attach_voiceover'));
  assert.ok(names.includes('studio_audio_align_lipsync_from_transcript'));
  assert.equal(isReadOnlyTool('studio_audio_read_lipsync'), true);
  assert.equal(isReadOnlyTool('studio_audio_read_timeline'), true);
  assert.equal(isReadOnlyTool('studio_audio_voiceover_status'), true);
  assert.ok(names.includes('studio_solve_character_ik'));
  assert.ok(names.includes('studio_solve_foot_plant'));
  assert.ok(names.includes('studio_upsert_animation_layer'));
  assert.ok(names.includes('studio_set_bezier_curve'));
  assert.ok(names.includes('studio_set_secondary_motion'));
  assert.ok(names.includes('studio_solve_character_ik'));
  assert.ok(names.includes('studio_upsert_character_transform_keyframe'));
  assert.ok(names.includes('studio_animate_transform'));
  assert.ok(names.includes('studio_camera_follow'));
  assert.ok(names.includes('studio_camera_shot'));
  assert.equal(isReadOnlyTool('studio_camera_shot'), false);
  assert.ok(names.includes('studio_animate_path'));
  assert.ok(names.includes('studio_generate_character_cycle'));
  assert.equal(capabilityCatalog.featureFlags.proceduralCycles, true);
  assert.equal(capabilityCatalog.featureFlags.renderTakeManagement, true);
  assert.equal(isReadOnlyTool('studio_animate_path'), false);
  assert.equal(isReadOnlyTool('studio_camera_follow'), false);
  assert.equal(isReadOnlyTool('studio_animate_transform'), false);
  assert.ok(names.includes('studio_list_project_revisions'));
  assert.ok(names.includes('studio_restore_project_revision'));
  assert.ok(names.includes('studio_write_project'));
  assert.ok(names.includes('studio_create_scene_from_plan'));
  assert.ok(names.includes('studio_render_scene_svg'));
  assert.ok(names.includes('studio_render_scene_to_mp4'));
  assert.ok(names.includes('studio_list_render_takes'));
  assert.equal(isReadOnlyTool('studio_list_render_takes'), true);
  assert.ok(names.includes('render_job_download'));
  assert.ok(names.includes('render_queue_list'));
  assert.ok(names.includes('render_job_retry'));
  assert.ok(names.includes('render_job_cancel'));
  for (const tool of mcpTools) assert.equal(tool.inputSchema.additionalProperties, false);
});

test('local MCP returns PNG frames and bounded multi-frame readback without default RGBA payloads', async t => {
  const name = 'frame-readback-' + process.pid + '.rimanim';
  const path = safeProjectPath(name);
  await mkdir(dirname(path), { recursive: true });
  const project = validProject({
    settings: { width: 16, height: 16, fps: 24 },
    scenes: [{ id: 'scene-valid', name: 'Frame Readback', durationFrames: 12, background: '#ffffff', layers: [], characters: [] }],
  });
  await writeFile(path, JSON.stringify(project));
  t.after(async () => { await rm(path, { force: true }); });

  const single = await callTool('studio_get_frame', { name, sceneId: 'scene-valid', frame: 2 });
  assert.equal(single.frame, 2);
  assert.equal(single.width, 16);
  assert.ok(single.pngBase64.length > 0);
  assert.ok(single.pngSha256);
  assert.equal(single.rgbaBase64, undefined, 'full RGBA is not included by default');

  const explicitRgba = await callTool('studio_render_frame_readback', { name, sceneId: 'scene-valid', frame: 2, includeRgba: true });
  assert.equal(Buffer.from(explicitRgba.rgbaBase64, 'base64').length, 16 * 16 * 4);

  const range = await callTool('studio_get_frames', { name, sceneId: 'scene-valid', fromFrame: 1, toFrame: 5, step: 2 });
  assert.deepEqual(range.frames.map(frame => frame.frame), [1, 3, 5]);
  assert.ok(range.frames.every(frame => frame.pngBase64 && frame.pngSha256));
  assert.equal(range.frameCount, 3);
  const semanticDiff = await callTool('studio_diff_scene_frames', { name, sceneId: 'scene-valid', fromFrame: 1, toFrame: 2 });
  assert.equal(semanticDiff.sceneId, 'scene-valid');
  assert.equal(semanticDiff.summary.objects, 0);
  assert.deepEqual(semanticDiff.cameraChanges, {});

  await assert.rejects(callTool('studio_get_frames', { name, sceneId: 'scene-valid', fromFrame: 1, toFrame: 12 }), /8-frame limit/);
  await assert.rejects(callTool('studio_get_frames', { name, sceneId: 'scene-valid', fromFrame: 6, toFrame: 4 }), /fromFrame must not exceed toFrame/);
  await assert.rejects(callTool('studio_get_frame', { name, sceneId: 'scene-valid', frame: 13 }), /Frame exceeds scene duration/);
});

test('Character DNA rig readback exposes named hierarchy and rest/default world-space bone geometry', async t => {
  const name = 'rig-readback-' + process.pid + '.rimanim';
  const path = safeProjectPath(name);
  await mkdir(dirname(path), { recursive: true });
  const character = {
    id: 'rig-character', name: 'Rig Character', description: '', palette: [],
    locked: false, referenceAssetIds: [], revision: 3,
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 90, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'arm', name: 'Arm', parentId: 'root', length: 8, restAngle: 0, rotation: 30, minRotation: -90, maxRotation: 90, attachment: 0.5 },
      { id: 'hand', name: 'Hand', parentId: 'arm', length: 4, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
    ] },
  };
  const scene = { id: 'scene-rig', name: 'Rig Scene', durationFrames: 24, background: '#ffffff', layers: [], characters: [{
    id: 'rig-instance', characterId: character.id, name: 'Rig Instance',
    keyframes: [
      { id: 'transform-1', frame: 1, x: 100, y: 120, rotation: 0, scaleX: 2, scaleY: 2 },
      { id: 'transform-24', frame: 24, x: 200, y: 220, rotation: 90, scaleX: 2, scaleY: 2 },
    ],
    poseKeyframes: [{ id: 'pose-1', frame: 1, pose: { root: 10, arm: 20 } }, { id: 'pose-24', frame: 24, pose: { root: 30, arm: 40 } }],
  }] };
  await writeFile(path, JSON.stringify(validProject({ id: 'rig-project', characters: [character], scenes: [scene] })));
  t.after(async () => { await rm(path, { force: true }); });
  const rig = await callTool('studio_read_character_rig', { name, characterId: character.id });
  assert.equal(rig.characterRevision, 3);
  assert.deepEqual(rig.coordinateSystem, {
    xAxis: 'right', yAxis: 'down', positiveRotation: 'clockwise',
    angleUnit: 'degrees', worldOrigin: 'character-root',
  });
  assert.equal(rig.bones.find(bone => bone.id === 'arm').parentName, 'Root');
  assert.deepEqual(rig.bones.find(bone => bone.id === 'arm').children, ['Hand']);
  assert.deepEqual(rig.bones.find(bone => bone.id === 'hand').chainPath, ['Root', 'Arm', 'Hand']);
  assert.deepEqual(rig.bones.find(bone => bone.id === 'arm').restWorld.start, { x: 3.061616997868383e-16, y: 5 });
  assert.ok(Math.abs(rig.bones.find(bone => bone.id === 'arm').defaultWorld.worldAngle - 120) < 1e-9);
  assert.equal(rig.hierarchy[0].hierarchy[0].name, 'Arm');
  assert.equal(rig.hierarchy[0].hierarchy[0].hierarchy[0].name, 'Hand');
  assert.equal(rig.instance, null);
  const posedRig = await callTool('studio_read_character_rig', {
    name, characterId: character.id, sceneId: 'scene-rig', instanceId: 'rig-instance', frame: 12,
  });
  assert.equal(posedRig.instance.frame, 12);
  assert.ok(posedRig.currentPose);
  assert.ok(Number.isFinite(posedRig.worldSpace.currentBones.root.start.x));
  assert.equal(posedRig.worldSpace.currentBones.root.start.x, posedRig.instance.transform.x);
  assert.ok(posedRig.bones.every(bone => Number.isFinite(bone.currentWorld.end.x) && Number.isFinite(bone.scaledLength ?? bone.currentWorld.scaledLength)));
  await assert.rejects(callTool('studio_read_character_rig', { name, characterId: character.id, sceneId: 'scene-rig' }), /must be supplied together/);
  await assert.rejects(callTool('studio_read_character_rig', { name, characterId: character.id, sceneId: 'scene-rig', instanceId: 'rig-instance', frame: 25 }), /inside the scene duration/);
});

test('local MCP reads and atomically updates weighted character meshes with revision and lock guards', async t => {
  const name = 'mesh-contract-' + process.pid + '.rimanim';
  const path = safeProjectPath(name);
  await mkdir(dirname(path), { recursive: true });
  const character = {
    id: 'mesh-character', name: 'Mesh Character', description: '', palette: [],
    locked: false, referenceAssetIds: [], revision: 1,
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'Root', parentId: null, length: 40, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'lower', name: 'Lower', parentId: 'root', length: 40, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'foot', name: 'Foot', parentId: 'lower', length: 10, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
    ] },
  };
  await writeFile(path, JSON.stringify(validProject({ id: 'mesh-project', characters: [character] })));
  t.after(async () => { await rm(path, { force: true }); });
  const initial = await callTool('studio_read_character_mesh', { name, characterId: character.id });
  assert.equal(initial.sha256, createHash('sha256').update(await readFile(path)).digest('hex'));
  assert.equal(initial.characterRevision, 1);
  assert.equal(initial.counts.vertices, 0);
  const mesh = {
    vertices: [
      { id: 'v1', x: 0, y: 0, weights: { root: 1 } },
      { id: 'v2', x: 100, y: 0, weights: { root: 1 } },
      { id: 'v3', x: 50, y: 100, weights: { root: 1 } },
    ],
    polygons: [{ id: 'p1', vertexIds: ['v1','v2','v3'], fill: '#202020', stroke: '#000000', strokeWidth: 1, layer: 0 }],
  };
  const saved = await callTool('studio_update_character_mesh', {
    name, characterId: character.id, expectedSha256: initial.sha256,
    expectedCharacterRevision: 1, mesh,
  });
  assert.equal(saved.characterRevision, 2);
  assert.deepEqual(saved.counts, { vertices: 3, polygons: 1, polygonReferences: 3 });
  const readBack = await callTool('studio_read_character_mesh', { name, characterId: character.id });
  assert.deepEqual(readBack.mesh, mesh);
  await assert.rejects(callTool('studio_update_character_mesh', {
    name, characterId: character.id, expectedSha256: readBack.sha256,
    expectedCharacterRevision: 1, mesh,
  }), /Character revision conflict/);
  await assert.rejects(callTool('studio_update_character_mesh', {
    name, characterId: character.id, expectedSha256: readBack.sha256,
    expectedCharacterRevision: 2,
    mesh: { vertices: [{ id: 'bad', x: 0, y: 0, weights: { missing: 1 } }], polygons: [] },
  }), /Unknown skin influence bone/);
  const locked = await callTool('studio_set_character_lock', {
    name, characterId: character.id, expectedSha256: readBack.sha256,
    expectedLocked: false, locked: true,
  });
  const lockedRead = await callTool('studio_read_character_mesh', { name, characterId: character.id });
  assert.equal(lockedRead.locked, true);
  await assert.rejects(callTool('studio_update_character_mesh', {
    name, characterId: character.id, expectedSha256: locked.sha256,
    expectedCharacterRevision: 2, mesh,
  }), /locked/);
});

test('MCP stdio process negotiates protocol and advertises tools using JSON-RPC', () => {
  const script = resolve('services/mcp-server/server.mjs');
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  ].join('\n') + '\n';
  const child = spawnSync(process.execPath, [script], { input, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  const messages = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(messages[0].result.serverInfo.name, 'rim-animation-studio');
  assert.equal(messages[0].result.serverInfo.version, getMcpRegistryVersion(mcpTools, '0.2.0'));
  assert.equal(messages[0].result.protocolVersion, '2025-03-26');
  assert.ok(messages[1].result.tools.some(tool => tool.name === 'studio_read_project'));
  assert.ok(messages[1].result.tools.some(tool => tool.name === 'render_job_retry'));
  assert.equal(messages[1].result._meta.registryVersion, getMcpRegistryVersion(mcpTools, '0.2.0'));
});

test('authenticated Streamable HTTP transport negotiates MCP and enforces exact Origin allowlist', async t => {
  const token = 'mcp-http-transport-token-with-at-least-32-chars';
  const server = createMcpHttpServer({ token, allowedOrigins: ['https://studio.example'] });
  const base = await listen(server);
  t.after(async () => { await close(server); });

  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).transport, 'streamable-http');

  const denied = await fetch(base + '/mcp', {
    method: 'POST', headers: { origin: 'https://attacker.example', authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(denied.status, 403);

  const unauthorized = await fetch(base + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(unauthorized.status, 401);

  const initialized = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { origin: 'https://studio.example', authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
  });
  assert.equal(initialized.status, 200);
  assert.equal(initialized.headers.get('access-control-allow-origin'), 'https://studio.example');
  const response = await initialized.json();
  assert.equal(response.result.serverInfo.name, 'rim-animation-studio');
  assert.equal(response.result.protocolVersion, '2025-03-26');
  assert.equal(initialized.headers.get('mcp-protocol-version'), '2025-03-26');

  const listResponse = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { origin: 'https://studio.example', authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} }),
  });
  assert.equal(listResponse.status, 200);
  const advertised = await listResponse.json();
  assert.ok(advertised.result.tools.some(tool => tool.name === 'studio_create_scene_from_plan'));
  assert.ok(advertised.result.tools.some(tool => tool.name === 'studio_render_scene_to_mp4'));

  const ping = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping', params: {} }),
  });
  assert.equal(ping.status, 200);
  assert.deepEqual((await ping.json()).result, {});

  const toolCall = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'render_worker_health', arguments: {} } }),
  });
  assert.equal(toolCall.status, 200);
  const toolResult = await toolCall.json();
  assert.equal(toolResult.result.isError, true);
  assert.match(toolResult.result.content[0].text, /RIM_RENDER_WORKER_URL is not configured/);

  const invalidToolCall = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'render_worker_health', arguments: { unexpected: true } } }),
  });
  assert.equal(invalidToolCall.status, 200);
  const invalidToolResult = await invalidToolCall.json();
  assert.equal(invalidToolResult.result.isError, true);
  assert.match(invalidToolResult.result.content[0].text, /unexpected property/);

  const notification = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
  });
  assert.equal(notification.status, 202);

  const eventStreamOnly = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping', params: {} }),
  });
  assert.equal(eventStreamOnly.status, 406);

  const unsupportedGet = await fetch(base + '/mcp');
  assert.equal(unsupportedGet.status, 405);
  assert.equal(unsupportedGet.headers.get('allow'), 'POST, OPTIONS');
});

test('MCP project updates create immutable snapshots and restore with optimistic concurrency', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rim-mcp-projects-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (name, args) => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    ].join('\n') + '\n';
    const child = spawnSync(process.execPath, [script], {
      input, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, RIM_PROJECT_DIR: root },
    });
    assert.equal(child.status, 0, child.stderr);
    const messages = child.stdout.trim().split('\n').map(line => JSON.parse(line));
    const result = messages[1].result;
    assert.equal(result.isError, false, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
  };

  const original = validProject({ id: 'project-1', name: 'original' });
  invoke('studio_write_project', { name: 'test.rimanim', content: JSON.stringify(original) });
  const readOriginal = invoke('studio_read_project', { name: 'test.rimanim' });
  const changed = { ...original, name: 'changed' };
  const writeChanged = invoke('studio_write_project', {
    name: 'test.rimanim', content: JSON.stringify(changed), expectedSha256: readOriginal.sha256,
  });
  assert.equal(writeChanged.snapshotCreated, true);

  const revisions = invoke('studio_list_project_revisions', { name: 'test.rimanim' });
  assert.equal(revisions.revisions.length, 1);
  const current = invoke('studio_read_project', { name: 'test.rimanim' });
  const restored = invoke('studio_restore_project_revision', {
    name: 'test.rimanim', revisionId: revisions.revisions[0].revisionId, expectedSha256: current.sha256,
  });
  assert.ok(restored.sha256);
  assert.equal(invoke('studio_read_project', { name: 'test.rimanim' }).project.name, 'original');
  assert.equal(invoke('studio_list_project_revisions', { name: 'test.rimanim' }).revisions.length, 2);
});

test('MCP edits Character DNA and pose keyframes with Character Lock and revision protection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rim-mcp-character-edit-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (name, args) => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    ].join('\n') + '\n';
    const child = spawnSync(process.execPath, [script], {
      input, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, RIM_PROJECT_DIR: root },
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split('\n')[1]).result;
  };
  const value = (name, args) => {
    const result = invoke(name, args);
    assert.equal(result.isError, false, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
  };
  const character = {
    id: 'character-kot', name: 'Кот', description: 'Original DNA', palette: ['#202020'],
    locked: true, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: 'dark', eyes: 'green', clothing: 'hoodie', accessories: [] },
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'Root', parentId: null, length: 40, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'lower', name: 'Lower', parentId: 'root', length: 40, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'foot', name: 'Foot', parentId: 'lower', length: 10, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
    ] },
  };
  const project = validProject({
    id: 'character-project',
    characters: [character],
    scenes: [{
      id: 'scene-character', name: 'Character scene', durationFrames: 32, background: '#ffffff',
      layers: [], characters: [{
        id: 'instance-kot', characterId: character.id, name: 'Кот',
        keyframes: [{ id: 'transform-1', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }],
        poseKeyframes: [],
      }],
    }],
  });
  value('studio_write_project', { name: 'character.rimanim', content: JSON.stringify(project) });
  let read = value('studio_read_project', { name: 'character.rimanim' });
  const pngBase64 = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00]).toString('base64');
  const asset = value('studio_register_asset', {
    name: 'character.rimanim', expectedSha256: read.sha256, assetName: 'Кадровый референс',
    category: 'character-reference', mimeType: 'image/png', dataBase64: pngBase64,
    tags: ['turnaround','character'], sceneId: 'scene-character',
  });
  assert.equal(asset.asset.bytes, 9);
  const assetList = value('studio_list_assets', { name: 'character.rimanim' });
  assert.equal(assetList.assets.length, 1);
  assert.equal(assetList.assets[0].dataBase64, undefined, 'asset listings must not transfer binary payloads');
  const assetReadResponse = invoke('studio_read_asset', { name: 'character.rimanim', assetId: asset.asset.id });
  assert.equal(assetReadResponse.content[0].type, 'image', 'image assets must arrive as native MCP image content');
  const assetRead = JSON.parse(assetReadResponse.content[1].text);
  assert.equal(assetRead.asset.sha256, asset.asset.sha256);
  const detachedAsset = value('studio_set_scene_asset', {
    name: 'character.rimanim', sceneId: 'scene-character', assetId: asset.asset.id,
    attached: false, expectedSha256: asset.sha256,
  });
  assert.equal(detachedAsset.attached, false);
  read = value('studio_read_project', { name: 'character.rimanim' });

  const anna = { ...character, id: 'character-anna', name: 'Ання', description: 'Second cast member', locked: false, appearance: { hair: 'light', eyes: 'blue', clothing: 'cardigan', accessories: [] } };
  let created = value('studio_create_character_dna', {
    name: 'character.rimanim', expectedSha256: read.sha256, character: anna,
  });
  const added = value('studio_add_character_to_scene', {
    name: 'character.rimanim', sceneId: 'scene-character', characterId: anna.id,
    expectedSha256: created.sha256, instanceName: 'Ання', x: 420, y: 300,
  });
  assert.equal(added.instance.name, 'Ання');
  created = value('studio_set_character_reference_asset', {
    name: 'character.rimanim', characterId: anna.id, assetId: asset.asset.id,
    attached: true, expectedSha256: added.sha256,
  });
  assert.deepEqual(created.character.referenceAssetIds, [asset.asset.id]);
  assert.equal(created.character.revision, 2);

  assert.equal(added.instance.keyframes[0].frame, 1);
  read = value('studio_read_project', { name: 'character.rimanim' });
  assert.equal(read.project.characters.length, 2);
  assert.equal(read.project.scenes[0].characters.length, 2);
  const lockedDna = invoke('studio_update_character_dna', {
    name: 'character.rimanim', characterId: character.id, expectedSha256: read.sha256,
    character: { ...character, name: 'Tampered' },
  });
  assert.equal(lockedDna.isError, true);
  assert.match(lockedDna.content[0].text, /Character is locked/);
  const bypass = invoke('studio_write_project', {
    name: 'character.rimanim', expectedSha256: read.sha256,
    content: JSON.stringify({ ...project, characters: [{ ...character, name: 'Tampered' }] }),
  });
  assert.equal(bypass.isError, true);
  assert.match(bypass.content[0].text, /locked Character DNA/);

  let saved = value('studio_set_character_lock', {
    name: 'character.rimanim', characterId: character.id, expectedSha256: read.sha256,
    expectedLocked: true, locked: false,
  });
  const unlocked = { ...character, locked: false, name: 'Кот — revised', description: 'Updated by MCP' };
  saved = value('studio_update_character_dna', {
    name: 'character.rimanim', characterId: character.id, expectedSha256: saved.sha256, character: unlocked,
  });
  assert.equal(saved.snapshotCreated, true);
  let pose = value('studio_upsert_character_pose_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: saved.sha256, frame: 12, pose: { root: 45 }, easing: 'ease-in-out',
  });
  assert.equal(pose.keyframe.pose.root, 45);
  const duplicate = invoke('studio_upsert_character_pose_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: pose.sha256, frame: 12, pose: { root: 20 },
  });
  assert.equal(duplicate.isError, true);
  assert.match(duplicate.content[0].text, /already exists/);
  pose = value('studio_upsert_character_pose_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: pose.sha256, frame: 12, pose: { root: -30 }, replaceExisting: true,
  });
  assert.equal(pose.keyframe.pose.root, -30);

  let animationLayer = value('studio_upsert_animation_layer', {name:'character.rimanim',sceneId:'scene-character',instanceId:'instance-kot',expectedSha256:pose.sha256,layer:{id:'layer-1',name:'Pose polish',mode:'additive',weight:.5,enabled:true,transformKeyframes:[{id:'layer-t',frame:12,x:0,y:0,rotation:0,scaleX:1,scaleY:1}],poseKeyframes:[{id:'layer-p',frame:12,pose:{root:5}}]}});
  assert.equal(animationLayer.layerCount,1);
  animationLayer = value('studio_set_bezier_curve', {name:'character.rimanim',sceneId:'scene-character',instanceId:'instance-kot',expectedSha256:animationLayer.sha256,track:'layer-transform',layerId:'layer-1',keyframeId:'layer-t',x1:.25,y1:.1,x2:.25,y2:1});
  assert.equal(animationLayer.keyframe.easing,'cubic-bezier(0.25,0.1,0.25,1)');
  animationLayer = value('studio_set_secondary_motion', {name:'character.rimanim',sceneId:'scene-character',instanceId:'instance-kot',expectedSha256:animationLayer.sha256,settings:[{type:'idle',amplitude:1,frequency:.5,boneIds:['root']}]});
  assert.equal(animationLayer.secondaryMotion[0].type,'idle');
  const ikResult=value('studio_solve_character_ik',{name:'character.rimanim',sceneId:'scene-character',instanceId:'instance-kot',expectedSha256:animationLayer.sha256,frame:13,rootBoneId:'root',childBoneId:'lower',rootPosition:{x:0,y:0},target:{x:40,y:40},bendDirection:1});
  assert.equal(ikResult.reachable,true);
  assert.ok(ikResult.error<.01);
  const footPlant=value('studio_solve_foot_plant',{name:'character.rimanim',sceneId:'scene-character',instanceId:'instance-kot',expectedSha256:ikResult.sha256,frame:14,rootBoneId:'root',childBoneId:'lower',footBoneId:'foot',rootPosition:{x:0,y:0},target:{x:50,y:40},bendDirection:1});
  assert.equal(footPlant.reachable,true);
  assert.ok(footPlant.error<.01);

  const invalidBone = invoke('studio_upsert_character_pose_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: footPlant.sha256, frame: 18, pose: { missing: 10 },
  });
  assert.equal(invalidBone.isError, true);
  assert.match(invalidBone.content[0].text, /unknown skeleton bone/);
  saved = value('studio_set_character_lock', {
    name: 'character.rimanim', characterId: character.id, expectedSha256: footPlant.sha256,
    expectedLocked: false, locked: true,
  });
  const lockedPose = value('studio_upsert_character_pose_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: saved.sha256, frame: 18, pose: { root: 10 },
  });
  assert.equal(lockedPose.keyframe.pose.root, 10, 'Character DNA Lock preserves design but does not freeze animation');
  const outOfRangePose = invoke('studio_upsert_character_pose_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: lockedPose.sha256, frame: 20, pose: { root: 100 },
  });
  assert.equal(outOfRangePose.isError, true);
  assert.match(outOfRangePose.content[0].text, /must be within/);
  const transform = value('studio_upsert_character_transform_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: lockedPose.sha256, frame: 18, x: 100, y: 200, rotation: 15, scaleX: 1, scaleY: 1,
  });
  assert.equal(transform.keyframe.x, 100, 'locked character instances remain animatable');
  const duplicateTransform = invoke('studio_upsert_character_transform_keyframe', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: transform.sha256, frame: 18, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1,
  });
  assert.equal(duplicateTransform.isError, true);
  assert.match(duplicateTransform.content[0].text, /already exists/);
  const motionBlock = value('studio_animate_transform', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: transform.sha256, startFrame: 19, durationFrames: 4,
    from: { x: 100, y: 200, rotation: 15, scaleX: 1, scaleY: 1 },
    to: { x: 180, y: 220, rotation: 0, scaleX: 1.1, scaleY: 1.1 }, easing: 'ease-in-out',
  });
  assert.equal(motionBlock.keyframes.length, 2);
  assert.equal(motionBlock.endFrame, 23);
  const pathBlock = value('studio_animate_path', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: motionBlock.sha256, startFrame: 24, durationFrames: 4,
    points: [{ x: 180, y: 220 }, { x: 210, y: 210 }, { x: 240, y: 230 }], sampleCount: 4,
  });
  assert.equal(pathBlock.keyframes.length, 5);
  assert.equal(pathBlock.endFrame, 28);
  const followedCamera = value('studio_camera_follow', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: 'instance-kot',
    expectedSha256: pathBlock.sha256, startFrame: 1, endFrame: 28, zoom: 1.2,
  });
  assert.ok(followedCamera.keyframes.length >= 2);
  assert.equal(followedCamera.keyframes[0].zoom, 1.2);
  const shot = value('studio_camera_shot', {
    name: 'character.rimanim', sceneId: 'scene-character', expectedSha256: followedCamera.sha256,
    startFrame: 1, endFrame: 28, targetInstanceIds: ['instance-kot', added.instance.id], shotType: 'close',
    subjectRadius: 60, padding: 0.2, replaceExisting: true,
  });
  assert.equal(shot.shotType, 'close');
  assert.equal(shot.keyframes.length, 2);
  assert.equal(shot.startFraming.targetCount, 2);
  assert.ok(shot.startFraming.x > 200 && shot.startFraming.x < 450, 'two-shot centers both characters');
  assert.ok(shot.keyframes[0].zoom <= 1.6, 'close shot never exceeds its preset maximum zoom');
  const shotCollision = invoke('studio_camera_shot', {
    name: 'character.rimanim', sceneId: 'scene-character', expectedSha256: shot.sha256,
    startFrame: 1, endFrame: 28, targetInstanceIds: ['instance-kot'], shotType: 'medium',
  });
  assert.equal(shotCollision.isError, true);
  assert.match(shotCollision.content[0].text, /already contains keyframes/);
  read = value('studio_read_project', { name: 'character.rimanim' });
  assert.equal(read.project.characters[0].name, 'Кот — revised');
  assert.equal(read.project.characters[0].locked, true);
  assert.equal(read.project.scenes[0].characters[0].poseKeyframes.length, 4);
  assert.equal(read.project.scenes[0].characters[0].poseKeyframes.find(key=>key.frame===12).pose.root, -30);
  assert.equal(read.project.scenes[0].characters[0].poseKeyframes.find(key=>key.frame===18).pose.root, 10);
  assert.equal(read.project.scenes[0].characters[0].keyframes[1].x, 100);
  const removed = value('studio_remove_character_instance', {
    name: 'character.rimanim', sceneId: 'scene-character', instanceId: added.instance.id, expectedSha256: read.sha256,
  });
  assert.equal(removed.removedInstanceId, added.instance.id);
  read = value('studio_read_project', { name: 'character.rimanim' });
  assert.equal(read.project.scenes[0].characters.length, 1);
  assert.ok(read.project.characters.some(item => item.id === anna.id), 'removing an instance preserves its Character DNA');
});

test('AI Director creates a versioned scene plan and headless SVG renderer evaluates exact keyframes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rim-ai-director-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (name, args) => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    ].join('\n') + '\n';
    const child = spawnSync(process.execPath, [script], {
      input, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, RIM_PROJECT_DIR: root },
    });
    assert.equal(child.status, 0, child.stderr);
    const messages = child.stdout.trim().split('\n').map(line => JSON.parse(line));
    const result = messages[1].result;
    if (result.isError) throw new Error(result.content?.[0]?.text ?? 'MCP tool failed');
    return JSON.parse(result.content[0].text);
  };

  const initial = {
    format: 'rimanim', schemaVersion: 1, id: 'director-project', name: 'Director Test',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    settings: { width: 1920, height: 1080, fps: 24 }, characters: [],
    scenes: [{ id: 'scene-existing', name: 'Existing', durationFrames: 24, background: '#ffffff', layers: [], characters: [] }],
  };
  invoke('studio_write_project', { name: 'director.rimanim', content: JSON.stringify(initial) });
  const current = invoke('studio_read_project', { name: 'director.rimanim' });
  const plan = {
    sceneId: 'scene-director-001', name: 'AI Director Scene', durationFrames: 11, background: '#f0f0f0',
    camera: { x: 100, y: 50, zoom: 2, rotation: 10, keyframes: [{ frame: 1, x: 100, y: 50, zoom: 2, rotation: 10 }, { frame: 11, x: 200, y: 50, zoom: 1, rotation: 0 }] },
    layers: [{ name: 'Main Shapes', zIndex: 2, objects: [
      {
        kind: 'rect', x: 10, y: 20, width: 20, height: 20, stroke: '#111111', fill: '#ff0000',
        keyframes: [
          { frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
          { frame: 11, x: 110, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
        ],
      },
      { kind: 'ellipse', x: 40, y: 40, width: 30, height: 20, stroke: 'black', fill: 'transparent' },
      { kind: 'path', x: 0, y: 0, width: 10, height: 10, stroke: '#000000', fill: 'transparent', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] },
    ] }],
  };
  assert.throws(() => invoke('studio_create_scene_from_plan', {
    name: 'director.rimanim', expectedSha256: current.sha256,
    plan: { ...plan, sceneId: 'scene-unsafe', layers: [{ name: 'Unsafe', objects: [{ kind: 'rect', x: 0, y: 0, width: 1, height: 1, fill: 'url(https://attacker.invalid)' }] }] },
  }), /supported named color or hex value/);

  const created = invoke('studio_create_scene_from_plan', {
    name: 'director.rimanim', expectedSha256: current.sha256, plan,
  });
  assert.equal(created.scene.id, plan.sceneId);
  assert.equal(created.scene.objects, 3);
  assert.equal(created.snapshotCreated, true);
  const projectAfterDirector = invoke('studio_read_project', { name: 'director.rimanim' });
  const storedCamera = projectAfterDirector.project.scenes.find(scene => scene.id === plan.sceneId).camera;
  assert.equal(storedCamera.keyframes.length, 2, 'AI Director persists camera animation tracks');
  assert.equal(storedCamera.keyframes[0].frame, 1);
  assert.ok(storedCamera.keyframes[0].id, 'camera keyframes receive stable IDs');
  assert.deepEqual(projectAfterDirector.project.scenes.find(scene => scene.id === plan.sceneId).characters, [], 'AI Director creates schema-complete scenes that can be reopened in the editor');

  const frame = invoke('studio_render_scene_svg', {
    name: 'director.rimanim', sceneId: plan.sceneId, frame: 6,
  });
  assert.equal(frame.frame, 6);
  assert.equal(frame.objectCount, 3);
  assert.match(frame.svg, /<svg /);
  assert.match(frame.svg, /translate\(960 540\) rotate\(-5\) scale\(1.5\) translate\(-150 -50\)/, 'headless SVG renderer evaluates the animated AI Director camera at the requested frame');
  assert.match(frame.svg, /fill="#ff0000"/);
  assert.match(frame.svg, /translate\(70 30\)/);
  assert.match(frame.svg, /<ellipse /);
  assert.match(frame.svg, /<path d="M 1 2 L 3 4"/);

  const afterCreate = invoke('studio_read_project', { name: 'director.rimanim' });
  assert.throws(() => invoke('studio_create_scene_from_plan', {
    name: 'director.rimanim', expectedSha256: afterCreate.sha256,
    plan: { ...plan, name: 'Duplicate Scene' },
  }), /already exists/);
  assert.throws(() => invoke('studio_create_scene_from_plan', {
    name: 'director.rimanim', expectedSha256: current.sha256,
    plan: { ...plan, sceneId: 'scene-stale', name: 'Stale Plan' },
  }), /Project changed since it was read/);
});

test('headless PNG rasterizer encodes valid RGBA PNG pixels from vector scene geometry', () => {
  const project = { settings: { width: 32, height: 32, fps: 24 } };
  const scene = {
    id: 'png-scene', name: 'PNG test', durationFrames: 1, background: '#ffffff', characters: [],
    layers: [{ id: 'layer-1', name: 'Shapes', visible: true, locked: false, opacity: 1, objects: [
      { id: 'rect-1', kind: 'rect', x: 5, y: 5, width: 10, height: 10, stroke: '#000000', fill: '#ff0000', strokeWidth: 0, opacity: 1 },
    ] }],
  };
  const result = renderSceneFramePng(project, scene, 1);
  assert.equal(result.width, 32);
  assert.equal(result.height, 32);
  assert.equal(result.objectCount, 1);
  assert.deepEqual(result.png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const chunks = [];
  let offset = 8;
  while (offset < result.png.length) {
    const length = result.png.readUInt32BE(offset);
    const type = result.png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') chunks.push(result.png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const pixel = (x, y) => {
    const index = y * (32 * 4 + 1) + 1 + x * 4;
    return [...raw.subarray(index, index + 4)];
  };
  assert.deepEqual(pixel(7, 7), [255, 0, 0, 255]);
  assert.deepEqual(pixel(1, 1), [255, 255, 255, 255]);

  const cameraScene = { ...scene, durationFrames: 10, camera: { x: 16, y: 16, zoom: 1, rotation: 0, keyframes: [{ id: 'cam-start', frame: 1, x: 16, y: 16, zoom: 1, rotation: 0 }, { id: 'cam-end', frame: 10, x: 20, y: 16, zoom: 1, rotation: 0 }] } };
  const cameraFrame = renderSceneFramePng(project, cameraScene, 5);
  const cameraChunks = [];
  let cameraOffset = 8;
  while (cameraOffset < cameraFrame.png.length) {
    const length = cameraFrame.png.readUInt32BE(cameraOffset);
    const type = cameraFrame.png.toString('ascii', cameraOffset + 4, cameraOffset + 8);
    if (type === 'IDAT') cameraChunks.push(cameraFrame.png.subarray(cameraOffset + 8, cameraOffset + 8 + length));
    cameraOffset += length + 12;
  }
  const cameraRaw = inflateSync(Buffer.concat(cameraChunks));
  const cameraPixel = (x, y) => {
    const index = y * (32 * 4 + 1) + 1 + x * 4;
    return [...cameraRaw.subarray(index, index + 4)];
  };
  assert.deepEqual(cameraPixel(4, 7), [255, 0, 0, 255], 'headless camera animation interpolates the pan at the requested frame');
  assert.deepEqual(cameraPixel(14, 7), [255, 255, 255, 255], 'animated camera pan moves the far edge out of the output frame');
  assert.throws(() => renderSceneFramePng(project, { ...scene, camera: { x: 16, y: 16, zoom: 0, rotation: 0 } }, 1), /Camera zoom/);
});

test('first test cartoon fixture renders both locked characters and animated poses through the headless camera pipeline', async () => {
  const project = JSON.parse(await readFile(resolve('fixtures/first-test-cartoon.rimanim'), 'utf8'));
  const scene = project.scenes[0];
  assert.equal(project.settings.width, 640);
  assert.equal(project.settings.height, 360);
  assert.equal(project.settings.fps, 24);
  assert.equal(scene.durationFrames, 120);
  assert.deepEqual(project.characters.map(character => character.name), ['Кот', 'Злыдень']);
  const opening = renderSceneFramePng(project, scene, 1);
  const later = renderSceneFramePng(project, scene, 72);
  assert.equal(opening.width, 640);
  assert.equal(opening.height, 360);
  assert.ok(opening.objectCount >= 20, 'frame includes the street artwork and both rigged characters');
  assert.ok(later.bytes > 0 && later.png.length > 1000, 'animated later frame produces a non-empty PNG');
});

test('MCP headless rigged character scene uploads bounded PNG frames and persists MP4 output', async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'rim-mcp-headless-project-'));
  const workerRoot = await mkdtemp(join(tmpdir(), 'rim-mcp-headless-worker-'));
  const token = 'mcp-headless-render-token-with-enough-entropy-123456';
  const fakeFfmpeg = join(workerRoot, 'fake-ffmpeg.sh');
  let worker;
  t.after(async () => {
    if (worker?.listening) await close(worker);
    await rm(projectRoot, { recursive: true, force: true });
    await rm(workerRoot, { recursive: true, force: true });
  });

  await writeFile(fakeFfmpeg, '#!/bin/sh\nfor arg do output="$arg"; done\nprintf "mcp-headless-mp4" > "$output"\n');
  await chmod(fakeFfmpeg, 0o700);
  worker = createRenderWorkerServer({ token, rootDir: workerRoot, ffmpegPath: fakeFfmpeg });
  const workerUrl = await listen(worker);
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (name, args) => new Promise((resolveResult, rejectResult) => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    ].join('\n') + '\n';
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, RIM_PROJECT_DIR: projectRoot, RIM_RENDER_WORKER_URL: workerUrl, RIM_RENDER_TOKEN: token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', rejectResult);
    child.once('close', code => {
      clearTimeout(timeout);
      if (code !== 0) return rejectResult(new Error('MCP subprocess failed: ' + stderr));
      try {
        const messages = stdout.trim().split('\n').map(line => JSON.parse(line));
        const result = messages[1].result;
        if (result.isError) return rejectResult(new Error(result.content?.[0]?.text ?? 'MCP tool failed'));
        resolveResult(JSON.parse(result.content[0].text));
      } catch (error) { rejectResult(error); }
    });
    child.stdin.end(input);
  });

  // Exercise the read-only MCP artifact status contract independently from
  // studio_render_scene_to_mp4, which downloads and then deletes its worker job.
  const statusJobResponse = await fetch(workerUrl + '/v1/jobs', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 32, height: 32, fps: 24, frameCount: 1 }),
  });
  assert.equal(statusJobResponse.status, 201);
  const statusJob = await statusJobResponse.json();
  const statusFrame = await fetch(workerUrl + '/v1/jobs/' + statusJob.id + '/frames/1', {
    method: 'PUT', headers: { authorization: 'Bearer ' + token, 'content-type': 'image/png' }, body: pngHeader(32, 32),
  });
  assert.equal(statusFrame.status, 201);
  assert.equal((await fetch(workerUrl + '/v1/jobs/' + statusJob.id + '/complete', {
    method: 'POST', headers: { authorization: 'Bearer ' + token },
  })).status, 202);
  let completedStatus;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    completedStatus = await (await fetch(workerUrl + '/v1/jobs/' + statusJob.id, {
      headers: { authorization: 'Bearer ' + token },
    })).json();
    if (completedStatus.status === 'complete' || completedStatus.status === 'failed') break;
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
  assert.equal(completedStatus.status, 'complete');
  const reportedStatus = await invoke('render_job_status', { jobId: statusJob.id });
  assert.equal(reportedStatus.outputSha256, completedStatus.outputSha256);
  assert.equal(reportedStatus.checksumAlgorithm, 'sha256');
  assert.equal(reportedStatus.audioIncluded, false);
  assert.equal(reportedStatus.downloadUrl, workerUrl + '/v1/jobs/' + statusJob.id + '/output');
  assert.equal(reportedStatus.downloadRequiresBearerToken, true);
  assert.ok(!reportedStatus.downloadUrl.includes(token), 'bearer credentials must never be embedded in artifact URLs');
  await fetch(workerUrl + '/v1/jobs/' + statusJob.id, { method: 'DELETE', headers: { authorization: 'Bearer ' + token } });

  const project = {
    format: 'rimanim', schemaVersion: 1, id: 'mp4-project', name: 'Headless MP4',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    settings: { width: 32, height: 32, fps: 24 },
    characters: [{
      id: 'mp4-character', name: 'Headless actor', description: '', palette: ['#35594e', '#d9b99a', '#292522'],
      locked: false, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
      appearance: { hair: 'dark', eyes: 'dark', clothing: 'green', accessories: [] },
      skeleton: { rootBoneId: 'head', bones: [{ id: 'head', name: 'Head', parentId: null, length: 44, restAngle: -90, rotation: 0, minRotation: -35, maxRotation: 35 }] },
    }],
    assets: [pcmWavAsset()],
    scenes: [{
      id: 'scene-headless-mp4', name: 'Headless MP4 Scene', durationFrames: 2, background: '#ffffff',
      audioClips: [{ id: 'voice-clip', assetId: 'voice-wav', startFrame: 1, durationFrames: 2, gain: 1 }],
      assetIds: ['voice-wav'],
      characters: [{ id: 'actor-instance', characterId: 'mp4-character', name: 'Headless actor', keyframes: [
        { id: 'actor-k1', frame: 1, x: 16, y: 52, rotation: 0, scaleX: 1, scaleY: 1 },
      ] }],
      layers: [{ id: 'layer-1', name: 'Shapes', visible: true, locked: false, opacity: 1, objects: [
        { id: 'rect-1', kind: 'rect', x: 4, y: 4, width: 12, height: 12, stroke: '#000000', fill: '#ff0000', strokeWidth: 1, opacity: 1 },
      ] }],
    }],
  };
  await invoke('studio_write_project', { name: 'headless.rimanim', content: JSON.stringify(project) });
  const rendered = await invoke('studio_render_scene_to_mp4', {
    name: 'headless.rimanim', sceneId: 'scene-headless-mp4', fromFrame: 2, toFrame: 2, timeoutMs: 10000,
  });
  assert.equal(rendered.frameCount, 1);
  assert.equal(rendered.fromFrame, 2);
  assert.equal(rendered.toFrame, 2);
  assert.equal(rendered.bytes, Buffer.byteLength('mcp-headless-mp4'));
  assert.match(rendered.sha256, /^[0-9a-f]{64}$/);
  assert.equal(rendered.outputSha256, rendered.sha256);
  assert.equal(rendered.checksumAlgorithm, 'sha256');
  assert.equal(rendered.audioIncluded, true, 'headless MCP render must mux the project WAV audio');
  assert.equal(rendered.takeNumber, 1);
  assert.equal(rendered.takeId, 'take-0001');
  assert.match(rendered.outputPath, /\.rim-renders\/headless\.rimanim\/scene-headless-mp4-take-0001-f00002-f00002\.mp4$/);
  const saved = await readFile(join(projectRoot, rendered.outputPath));
  assert.equal(saved.toString(), 'mcp-headless-mp4');
  const firstTakeList = await invoke('studio_list_render_takes', { name: 'headless.rimanim', sceneId: 'scene-headless-mp4' });
  assert.equal(firstTakeList.takes.length, 1);
  assert.equal(firstTakeList.takes[0].sha256, rendered.sha256);
  assert.equal(firstTakeList.takes[0].audioIncluded, true);
  const secondRender = await invoke('studio_render_scene_to_mp4', {
    name: 'headless.rimanim', sceneId: 'scene-headless-mp4', fromFrame: 2, toFrame: 2, timeoutMs: 10000,
  });
  assert.equal(secondRender.takeNumber, 2);
  assert.notEqual(secondRender.outputPath, rendered.outputPath, 're-rendering the same range must preserve the previous take');
  const secondTakeList = await invoke('studio_list_render_takes', { name: 'headless.rimanim', sceneId: 'scene-headless-mp4' });
  assert.equal(secondTakeList.takes.length, 2);
  assert.equal(secondTakeList.takes[1].takeNumber, 2);
  assert.equal((await readdir(workerRoot)).length, 1, 'successful MP4 downloads remove completed Worker jobs');
});

test('headless PNG renderer draws procedural skeleton characters and weighted mesh polygons', () => {
  const skeleton = {
    rootBoneId: 'head',
    bones: [{ id: 'head', name: 'Head', parentId: null, length: 44, restAngle: -90, rotation: 0, minRotation: -35, maxRotation: 35 }],
  };
  const procedural = {
    id: 'procedural', name: 'Procedural', description: '', palette: ['#35594e', '#d9b99a', '#292522'],
    locked: false, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: 'dark', eyes: 'dark', clothing: 'green', accessories: [] }, skeleton,
  };
  const proceduralProject = { settings: { width: 64, height: 64, fps: 24 }, characters: [procedural] };
  const proceduralScene = {
    id: 'procedural-scene', name: 'Procedural', durationFrames: 1, background: '#ffffff', layers: [],
    characters: [{ id: 'instance', characterId: 'procedural', name: 'Actor', zIndex: 0,
      keyframes: [{ id: 'k1', frame: 1, x: 32, y: 52, rotation: 0, scaleX: 1, scaleY: 1 }] }],
  };
  const rendered = renderSceneFramePng(proceduralProject, proceduralScene, 1);
  assert.ok(rendered.objectCount >= 5);
  const chunks = [];
  let offset = 8;
  while (offset < rendered.png.length) {
    const length = rendered.png.readUInt32BE(offset);
    const type = rendered.png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') chunks.push(rendered.png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const pixelIndex = (x, y) => y * (64 * 4 + 1) + 1 + x * 4;
  assert.deepEqual([...raw.subarray(pixelIndex(32, 8), pixelIndex(32, 8) + 4)], [217, 185, 154, 255]);

  const meshCharacter = {
    ...procedural, id: 'mesh-character', skeleton: {
      rootBoneId: 'root',
      bones: [{ id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 }],
    },
    mesh: {
      vertices: [
        { id: 'a', x: 5, y: 5, weights: { root: 1 } },
        { id: 'b', x: 25, y: 5, weights: { root: 1 } },
        { id: 'c', x: 15, y: 25, weights: { root: 1 } },
      ],
      polygons: [{ id: 'triangle', vertexIds: ['a', 'b', 'c'], fill: '#00ff00', stroke: 'transparent', strokeWidth: 0, layer: 0 }],
    },
  };
  const meshProject = { settings: { width: 64, height: 64, fps: 24 }, characters: [meshCharacter] };
  const meshScene = {
    id: 'mesh-scene', name: 'Mesh', durationFrames: 1, background: '#ffffff', layers: [],
    characters: [{ id: 'mesh-instance', characterId: 'mesh-character', name: 'Mesh actor', zIndex: 0,
      keyframes: [{ id: 'mk1', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }] }],
  };
  const meshRendered = renderSceneFramePng(meshProject, meshScene, 1);
  const meshChunks = [];
  let meshOffset = 8;
  while (meshOffset < meshRendered.png.length) {
    const length = meshRendered.png.readUInt32BE(meshOffset);
    const type = meshRendered.png.toString('ascii', meshOffset + 4, meshOffset + 8);
    if (type === 'IDAT') meshChunks.push(meshRendered.png.subarray(meshOffset + 8, meshOffset + 8 + length));
    meshOffset += length + 12;
  }
  const meshRaw = inflateSync(Buffer.concat(meshChunks));
  assert.deepEqual([...meshRaw.subarray(pixelIndex(15, 10), pixelIndex(15, 10) + 4)], [0, 255, 0, 255]);
});


test('headless raster operation budgets include per-segment and per-edge work', () => {
  const pixels = new Uint8Array(64 * 64 * 4);
  assert.throws(() => rasterLine(pixels, 64, 64, [{ x: 1, y: 1 }, { x: 60, y: 60 }, { x: 1, y: 60 }], '#000000', 2, 1, 1000), /raster operation budget/);
  assert.throws(() => rasterPolygon(pixels, 64, 64, [
    { x: 1, y: 1 }, { x: 60, y: 1 }, { x: 60, y: 60 }, { x: 1, y: 60 },
  ], '#ff0000', '#000000', 1, 1, 1000), /raster operation budget/);
  assert.throws(() => rasterPolygon(pixels, 64, 64, Array.from({ length: 513 }, (_, index) => ({
    x: 32 + Math.cos(index * Math.PI * 2 / 513) * 20,
    y: 32 + Math.sin(index * Math.PI * 2 / 513) * 20,
  })), '#ff0000', 'transparent', 0, 1), /512 vertex limit/);
});

test('headless mesh renderer rejects broken topology before rasterization', () => {
  const character = {
    id: 'mesh-invalid', name: 'Invalid mesh', description: '', palette: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    skeleton: { rootBoneId: 'root', bones: [{
      id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180,
    }] },
    mesh: {
      vertices: [
        { id: 'a', x: 2, y: 2, weights: { root: 1 } },
        { id: 'b', x: 20, y: 2, weights: { root: 1 } },
        { id: 'c', x: 10, y: 20, weights: { root: 1 } },
      ],
      polygons: [{ id: 'broken', vertexIds: ['a', 'b', 'missing'], fill: '#ff0000', stroke: 'transparent', strokeWidth: 0, layer: 0 }],
    },
  };
  const project = { settings: { width: 32, height: 32, fps: 24 }, characters: [character] };
  const scene = {
    durationFrames: 1, background: '#ffffff', layers: [],
    characters: [{ id: 'instance', characterId: character.id, keyframes: [
      { id: 'key', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 },
    ] }],
  };
  assert.throws(() => renderSceneFramePng(project, scene, 1), /unknown vertex/);
});


test('headless line and polygon rasterization antialiases subpixel edges without changing solid interiors', () => {
  const linePixels = new Uint8Array(16 * 16 * 4);
  rasterLine(linePixels, 16, 16, [{ x: 2.25, y: 5.25 }, { x: 13.25, y: 5.25 }], '#000000', 1, 1);
  const alpha = (pixels, x, y) => pixels[(y * 16 + x) * 4 + 3];
  assert.ok(alpha(linePixels, 5, 5) >= 180, 'line center receives high fractional coverage');
  assert.ok(alpha(linePixels, 5, 4) > 0 && alpha(linePixels, 5, 4) < 255, 'line edge receives fractional coverage');
  assert.equal(alpha(linePixels, 5, 2), 0, 'pixels outside the antialias fringe remain transparent');

  const polygonPixels = new Uint8Array(16 * 16 * 4);
  rasterPolygon(polygonPixels, 16, 16, [
    { x: 3.25, y: 3.25 }, { x: 12.25, y: 3.25 }, { x: 12.25, y: 12.25 }, { x: 3.25, y: 12.25 },
  ], '#ff0000', 'transparent', 0, 1);
  assert.ok(alpha(polygonPixels, 7, 7) >= 240, 'polygon interior remains fully covered');
  assert.ok(alpha(polygonPixels, 3, 7) > 0 && alpha(polygonPixels, 3, 7) < 255, 'polygon edge receives fractional coverage');
  assert.equal(alpha(polygonPixels, 1, 7), 0, 'pixels outside the antialias fringe remain transparent');
});

test('headless path strokes use geometric width rather than the bounds padding', () => {
  const project = { settings: { width: 24, height: 16, fps: 24 } };
  const scene = {
    durationFrames: 1, background: '#ffffff', characters: [],
    layers: [{ visible: true, opacity: 1, objects: [{
      kind: 'path', x: 0, y: 0, width: 24, height: 16, stroke: '#000000', fill: 'transparent', strokeWidth: 2, opacity: 1,
      points: [{ x: 3.5, y: 8.5 }, { x: 20.5, y: 8.5 }],
    }] }],
  };
  const rendered = renderSceneFramePng(project, scene, 1);
  const chunks = [];
  let offset = 8;
  while (offset < rendered.png.length) {
    const length = rendered.png.readUInt32BE(offset);
    const type = rendered.png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') chunks.push(rendered.png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const pixelAt = (x, y) => [...raw.subarray(y * (24 * 4 + 1) + 1 + x * 4, y * (24 * 4 + 1) + 1 + x * 4 + 4)];
  assert.deepEqual(pixelAt(10, 8), [0, 0, 0, 255]);
  assert.deepEqual(pixelAt(10, 6), [255, 255, 255, 255], 'the path must not be widened by the bounding-box safety padding');
  assert.deepEqual(pixelAt(2, 8), [255, 255, 255, 255], 'open paths use Canvas-compatible flat butt caps instead of round endpoint extensions');
  assert.deepEqual(pixelAt(21, 8), [255, 255, 255, 255], 'the final path endpoint also uses a flat butt cap');
});


test('headless rectangle and ellipse fills antialias transformed subpixel boundaries', () => {
  const project = { settings: { width: 20, height: 20, fps: 24 } };
  const scene = {
    durationFrames: 1, background: '#000000', characters: [],
    layers: [{ visible: true, opacity: 1, objects: [
      { kind: 'rect', x: 3.25, y: 3.25, width: 6, height: 6, stroke: 'transparent', fill: '#ff0000', strokeWidth: 0, opacity: 1 },
      { kind: 'ellipse', x: 11.25, y: 3.25, width: 6, height: 6, stroke: 'transparent', fill: '#00ff00', strokeWidth: 0, opacity: 1 },
    ] }],
  };
  const rendered = renderSceneFramePng(project, scene, 1);
  const chunks = [];
  let offset = 8;
  while (offset < rendered.png.length) {
    const length = rendered.png.readUInt32BE(offset);
    const type = rendered.png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') chunks.push(rendered.png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const pixel = (x, y) => [...raw.subarray(y * (20 * 4 + 1) + 1 + x * 4, y * (20 * 4 + 1) + 1 + x * 4 + 4)];
  assert.ok(pixel(3, 6)[0] > 0 && pixel(3, 6)[0] < 255, 'rectangle edge blends partially against the background');
  assert.deepEqual(pixel(6, 6), [255, 0, 0, 255], 'rectangle interior remains opaque');
  assert.ok(pixel(11, 6)[1] > 0 && pixel(11, 6)[1] < 255, 'ellipse edge blends partially against the background');
  assert.deepEqual(pixel(14, 6), [0, 255, 0, 255], 'ellipse interior remains opaque');
});


test('headless compositor interleaves character meshes and drawing layers by shared z-order', () => {
  const character = {
    id: 'z-mesh', name: 'Z mesh', description: '', palette: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    skeleton: { rootBoneId: 'root', bones: [{
      id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180,
    }] },
    mesh: {
      vertices: [
        { id: 'a', x: 4, y: 4, weights: { root: 1 } },
        { id: 'b', x: 28, y: 4, weights: { root: 1 } },
        { id: 'c', x: 16, y: 28, weights: { root: 1 } },
      ],
      polygons: [{ id: 'triangle', vertexIds: ['a', 'b', 'c'], fill: '#00ff00', stroke: 'transparent', strokeWidth: 0, layer: 0 }],
    },
  };
  const project = { settings: { width: 32, height: 32, fps: 24 }, characters: [character] };
  const rect = (id, x, y, width, height, fill, zIndex) => ({
    id, name: id, visible: true, opacity: 1, zIndex,
    objects: [{ id: id + '-shape', kind: 'rect', x, y, width, height, stroke: 'transparent', fill, strokeWidth: 0, opacity: 1 }],
  });
  const scene = {
    durationFrames: 1, background: '#ffffff',
    layers: [
      rect('background-red', 0, 0, 32, 32, '#ff0000', 0),
      rect('foreground-blue', 8, 8, 8, 8, '#0000ff', 2),
    ],
    characters: [{ id: 'actor', characterId: character.id, zIndex: 1, keyframes: [
      { id: 'actor-key', frame: 1, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 },
    ] }],
  };
  const rendered = renderSceneFramePng(project, scene, 1);
  const chunks = [];
  let offset = 8;
  while (offset < rendered.png.length) {
    const length = rendered.png.readUInt32BE(offset);
    const type = rendered.png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') chunks.push(rendered.png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const pixel = (x, y) => [...raw.subarray(y * (32 * 4 + 1) + 1 + x * 4, y * (32 * 4 + 1) + 1 + x * 4 + 4)];
  assert.deepEqual(pixel(2, 2), [255, 0, 0, 255], 'background layer remains behind the actor');
  assert.deepEqual(pixel(16, 20), [0, 255, 0, 255], 'character renders above background layer');
  assert.deepEqual(pixel(10, 10), [0, 0, 255, 255], 'foreground layer renders above character');
});


test('MCP HTTP supports distinct read-only and write-capable credentials', async t => {
  const readToken = 'mcp-read-only-token-with-at-least-32-characters';
  const writeToken = 'mcp-write-token-with-at-least-32-characters';
  assert.throws(() => createMcpHttpServer({ token: 'weak-token' }), /at least 32 characters/);
  assert.throws(() => createMcpHttpServer({ token: readToken, readToken }), /must be distinct/);
  const server = createMcpHttpServer({ readToken, writeToken });
  const base = await listen(server);
  t.after(async () => { await close(server); });
  const call = (token, name, args = {}) => fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const listTools = token => fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });

  const readToolListResponse = await listTools(readToken);
  assert.equal(readToolListResponse.status, 200);
  const readToolListPayload = await readToolListResponse.json();
  const readToolNames = readToolListPayload.result.tools.map(tool => tool.name);
  assert.equal(readToolListPayload.result._meta.registryVersion,
    getMcpRegistryVersion(readToolListPayload.result.tools, '0.2.0'),
    'read-only registry fingerprint describes the scoped tool list');
  assert.ok(readToolNames.includes('studio_list_projects'), 'read-only discovery includes read tools');
  assert.ok(readToolNames.includes('studio_read_project'), 'read-only discovery includes project reads');
  assert.ok(!readToolNames.includes('studio_write_project'), 'read-only discovery hides project mutations');
  assert.ok(!readToolNames.includes('render_job_retry'), 'read-only discovery hides render mutations');

  const writeToolListResponse = await listTools(writeToken);
  assert.equal(writeToolListResponse.status, 200);
  const writeToolListPayload = await writeToolListResponse.json();
  const writeToolNames = writeToolListPayload.result.tools.map(tool => tool.name);
  assert.ok(writeToolNames.includes('studio_write_project'), 'write credentials discover write tools');
  assert.notEqual(readToolListPayload.result._meta.registryVersion, writeToolListPayload.result._meta.registryVersion,
    'read and write credentials receive distinct registry fingerprints');

  const readAllowed = await call(readToken, 'studio_list_projects');
  assert.equal(readAllowed.status, 200, 'read-only credentials can invoke project listing');
  const characterWriteDenied = await call(readToken, 'studio_set_character_lock', { name: 'blocked.rimanim', characterId: 'character-1', expectedSha256: 'a'.repeat(64), expectedLocked: true, locked: false });
  assert.equal(characterWriteDenied.status, 403, 'read-only credentials cannot change Character Lock');
  const writeDenied = await call(readToken, 'studio_write_project', { name: 'blocked.rimanim', content: '{}' });
  assert.equal(writeDenied.status, 403, 'read-only credentials cannot invoke project mutation tools');
  assert.match((await writeDenied.json()).error, /read-only/);

  const writeCredentialCanRead = await call(writeToken, 'studio_list_projects');
  assert.equal(writeCredentialCanRead.status, 200, 'write credentials retain read access');
  const writeCredentialCanInvokeMutation = await call(writeToken, 'studio_write_project', { name: 'new.rimanim', content: '{}' });
  assert.equal(writeCredentialCanInvokeMutation.status, 200, 'write credentials reach the project validation layer');
  const payload = await writeCredentialCanInvokeMutation.json();
  assert.equal(payload.result.isError, true);
  assert.match(payload.result.content[0].text, /schemaVersion/);
});


test('MCP serializes concurrent writes and rejects stale optimistic-concurrency tokens', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rim-mcp-concurrent-'));
  const token = 'mcp-concurrent-write-token-with-at-least-32-characters';
  const port = await unusedPort();
  const script = resolve('services/mcp-server/server.mjs');
  const child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      RIM_PROJECT_DIR: root,
      RIM_MCP_TRANSPORT: 'http',
      RIM_MCP_TOKEN: token,
      RIM_MCP_PORT: String(port),
      PORT: String(port),
      HOST: '127.0.0.1',
      RIM_MCP_ALLOWED_ORIGINS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const base = 'http://127.0.0.1:' + port;
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1500))]);
    }
    await rm(root, { recursive: true, force: true });
  });

  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error('MCP child exited before startup: ' + stderr);
    try {
      const response = await fetch(base + '/healthz');
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'MCP HTTP process becomes healthy');

  const call = async (id, name, args = {}) => {
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = validProject({ id: 'concurrent-project', name: 'initial' });
  const created = await call(1, 'studio_write_project', { name: 'concurrent.rimanim', content: JSON.stringify(initial) });
  assert.equal(created.result.isError, false, created.result.content?.[0]?.text);
  const read = await call(2, 'studio_read_project', { name: 'concurrent.rimanim' });
  const expectedSha256 = JSON.parse(read.result.content[0].text).sha256;

  const attempts = await Promise.all(Array.from({ length: 10 }, (_, index) =>
    call(index + 10, 'studio_write_project', {
      name: 'concurrent.rimanim',
      expectedSha256,
      content: JSON.stringify({ ...initial, name: 'concurrent-writer-' + index }),
    })));
  const successes = attempts.filter(result => result.result.isError === false);
  const failures = attempts.filter(result => result.result.isError === true);
  assert.equal(successes.length, 1, 'exactly one writer commits against a shared starting SHA');
  assert.equal(failures.length, 9, 'all stale writers are rejected instead of overwriting the winner');
  assert.ok(failures.every(result => /Project changed since it was read/.test(result.result.content[0].text)));

  const revisions = await call(30, 'studio_list_project_revisions', { name: 'concurrent.rimanim' });
  assert.equal(JSON.parse(revisions.result.content[0].text).revisions.length, 1,
    'only the successful write creates a snapshot');
  const final = await call(31, 'studio_read_project', { name: 'concurrent.rimanim' });
  const finalName = JSON.parse(final.result.content[0].text).project.name;
  assert.match(finalName, /^concurrent-writer-\d+$/);
});

test('MCP edits existing scenes incrementally: layer, vector object, isolated frame and minimal object patch', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-mcp-drawing-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const timestamp = '2026-12-08T00:00:00.000Z';
  const original = {
    id: 'object-original', kind: 'rect', x: 10, y: 20, width: 80, height: 40,
    stroke: '#111111', fill: '#eeeeee', strokeWidth: 2, opacity: 1,
    keyframes: [
      { id: 'key-start', frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
      { id: 'key-end', frame: 24, x: 110, y: 20, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
    ],
  };
  const project = validProject({
    updatedAt: timestamp,
    scenes: [{
      id: 'scene-valid', name: 'Scene', durationFrames: 24, background: '#ffffff',
      layers: [
        { id: 'layer-main', name: 'Main', visible: true, locked: false, opacity: 1, objects: [original] },
        { id: 'layer-locked', name: 'Locked', visible: true, locked: true, opacity: 1, objects: [] },
      ],
      characters: [],
    }],
  });
  const projectPath = join(rootDir, 'episode.rimanim');
  const initialBytes = Buffer.from(JSON.stringify(project));
  await writeFile(projectPath, initialBytes);
  const initialSha = createHash('sha256').update(initialBytes).digest('hex');
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (name, args) => {
    const child = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, RIM_PROJECT_DIR: rootDir, RIM_MCP_TRANSPORT: 'stdio' },
    });
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim());
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text ?? 'MCP call failed');
    return JSON.parse(response.result.content[0].text);
  };
  const layer = invoke('studio_create_layer', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerName: 'AI Ink', expectedSha256: initialSha,
  });
  let sha = layer.sha256;
  const layerEdited = invoke('studio_update_layer', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerId: layer.layer.id, expectedSha256: sha,
    patch: { name: 'AI Ink Edited', opacity: 0.85, zIndex: 5 },
  });
  sha = layerEdited.sha256;
  const drawn = invoke('studio_create_drawing_object', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerId: layer.layer.id, expectedSha256: sha,
    kind: 'path', x: 100, y: 120, width: 90, height: 60,
    stroke: '#243c32', fill: 'transparent', strokeWidth: 4, opacity: 1,
    points: [{ x: 100, y: 120 }, { x: 145, y: 150 }, { x: 190, y: 180 }], frameStart: 3, frameEnd: 8,
  });
  sha = drawn.sha256;
  assert.equal(drawn.object.frameStart, 3, 'MCP stores the first exposed frame');
  assert.equal(drawn.object.frameEnd, 8, 'MCP stores the last exposed frame');
  const camera = invoke('studio_upsert_camera_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-valid', expectedSha256: sha,
    frame: 12, x: 960, y: 540, zoom: 1.25, rotation: 3, easing: 'ease-in-out',
  });
  sha = camera.sha256;
  const temporary = invoke('studio_create_drawing_object', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerId: layer.layer.id, expectedSha256: sha,
    kind: 'rect', x: 5, y: 5, width: 10, height: 10,
  });
  sha = temporary.sha256;
  const removed = invoke('studio_delete_drawing_object', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerId: layer.layer.id,
    objectId: temporary.object.id, expectedSha256: sha,
  });
  sha = removed.sha256;
  const key = invoke('studio_upsert_object_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerId: 'layer-main', objectId: 'object-original',
    expectedSha256: sha, frame: 12, x: 160, y: 130, rotation: 12, scaleX: 1.1, scaleY: 0.9, opacity: 0.8,
  });
  sha = key.sha256;
  const duplicate = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'studio_upsert_object_keyframe', arguments: {
      name: 'episode.rimanim', sceneId: 'scene-valid', layerId: 'layer-main', objectId: 'object-original',
      expectedSha256: sha, frame: 12, x: 160, y: 130, rotation: 12, scaleX: 1.1, scaleY: 0.9, opacity: 0.8,
    } } }) + '\n',
    encoding: 'utf8', timeout: 10000, env: { ...process.env, RIM_PROJECT_DIR: rootDir, RIM_MCP_TRANSPORT: 'stdio' },
  });
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.equal(JSON.parse(duplicate.stdout.trim()).result.isError, true, 'existing keyframes require explicit replacement');
  const replaced = invoke('studio_upsert_object_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerId: 'layer-main', objectId: 'object-original',
    expectedSha256: sha, frame: 12, x: 175, y: 140, rotation: 18, scaleX: 1.2, scaleY: 0.8, opacity: 0.75,
    easing: 'ease-in-out', replaceExisting: true,
  });
  sha = replaced.sha256;
  const edited = invoke('studio_update_drawing_object', {
    name: 'episode.rimanim', sceneId: 'scene-valid', layerId: 'layer-main', objectId: 'object-original',
    expectedSha256: sha, patch: { stroke: '#ff0000', strokeWidth: 6, frameStart: 2, frameEnd: 20 },
  });
  assert.ok(edited.sha256);
  const stored = JSON.parse(await readFile(projectPath, 'utf8'));
  const scene = stored.scenes[0];
  const updatedOriginal = scene.layers[0].objects[0];
  assert.equal(updatedOriginal.stroke, '#ff0000');
  assert.equal(updatedOriginal.strokeWidth, 6);
  assert.equal(updatedOriginal.frameStart, 2, 'MCP can move a drawing cel start without replacing the object');
  assert.equal(updatedOriginal.frameEnd, 20, 'MCP can move a drawing cel end without replacing the object');
  assert.deepEqual(updatedOriginal.keyframes.map(item => item.frame), [1, 12, 24]);
  assert.deepEqual(updatedOriginal.keyframes[0], original.keyframes[0], 'the preceding keyframe remains unchanged');
  assert.deepEqual(updatedOriginal.keyframes[2], original.keyframes[1], 'the following keyframe remains unchanged');
  assert.equal(updatedOriginal.keyframes[1].x, 175);
  assert.equal(updatedOriginal.keyframes[1].easing, 'ease-in-out');
  const createdLayer = scene.layers.find(item => item.id === layer.layer.id);
  const createdObject = createdLayer.objects.find(item => item.id === drawn.object.id);
  assert.equal(createdLayer.locked, false);
  assert.equal(createdLayer.name, 'AI Ink Edited');
  assert.equal(createdLayer.opacity, 0.85);
  assert.equal(createdLayer.zIndex, 5);
  assert.deepEqual(scene.camera.keyframes.map(item => item.frame), [12]);
  assert.equal(scene.camera.keyframes[0].zoom, 1.25);
  assert.equal(scene.layers.flatMap(item => item.objects).some(item => item.id === temporary.object.id), false);
  assert.equal(createdObject.kind, 'path');
  assert.deepEqual(createdObject.points, [{ x: 100, y: 120 }, { x: 145, y: 150 }, { x: 190, y: 180 }]);
  const lockedAttempt = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'studio_create_drawing_object', arguments: {
      name: 'episode.rimanim', sceneId: 'scene-valid', layerId: 'layer-locked', expectedSha256: edited.sha256,
      kind: 'rect', x: 0, y: 0, width: 10, height: 10,
    } } }) + '\n',
    encoding: 'utf8', timeout: 10000, env: { ...process.env, RIM_PROJECT_DIR: rootDir, RIM_MCP_TRANSPORT: 'stdio' },
  });
  assert.equal(lockedAttempt.status, 0, lockedAttempt.stderr);
  assert.match(JSON.parse(lockedAttempt.stdout.trim()).result.content[0].text, /locked/);
});


test('MCP creates reusable Character DNA, instances it, enforces Character Lock and removes only the instance', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-mcp-character-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const projectPath = join(rootDir, 'character.rimanim');
  const bytes = Buffer.from(JSON.stringify(validProject()));
  await writeFile(projectPath, bytes);
  let sha = createHash('sha256').update(bytes).digest('hex');
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (name, args, expectError = false) => {
    const child = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, RIM_PROJECT_DIR: rootDir, RIM_MCP_TRANSPORT: 'stdio' },
    });
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim()).result;
    if (expectError) {
      assert.equal(response.isError, true);
      return response.content[0].text;
    }
    assert.equal(response.isError, false, response.content?.[0]?.text);
    return JSON.parse(response.content[0].text);
  };
  const dna = {
    id: 'character-kot', name: 'Кот', description: 'Тестовый персонаж',
    palette: ['#202020', '#f4f4f4', '#315b42'], locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: 'dark', eyes: 'green', clothing: 'hoodie', accessories: ['cap'] },
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -180, maxRotation: 180 },
    ] },
  };
  const created = invoke('studio_create_character_dna', {
    name: 'character.rimanim', expectedSha256: sha, character: dna,
  });
  sha = created.sha256;
  const attached = invoke('studio_add_character_to_scene', {
    name: 'character.rimanim', sceneId: 'scene-valid', characterId: dna.id, expectedSha256: sha,
    instanceName: 'Кот — основной', x: 420, y: 680, scaleX: 1, scaleY: 1, rotation: 0,
  });
  sha = attached.sha256;
  assert.equal(attached.instance.characterId, dna.id);
  assert.equal(attached.instance.keyframes[0].frame, 1);
  const updatedDNA = { ...dna, description: 'Обновлённый паспорт', locked: false };
  const updated = invoke('studio_update_character_dna', {
    name: 'character.rimanim', characterId: dna.id, expectedSha256: sha, character: updatedDNA,
  });
  sha = updated.sha256;
  const locked = invoke('studio_set_character_lock', {
    name: 'character.rimanim', characterId: dna.id, expectedSha256: sha,
    expectedLocked: false, locked: true,
  });
  sha = locked.sha256;
  assert.match(invoke('studio_update_character_dna', {
    name: 'character.rimanim', characterId: dna.id, expectedSha256: sha,
    character: { ...updatedDNA, locked: true },
  }, true), /locked/);
  const removed = invoke('studio_remove_character_instance', {
    name: 'character.rimanim', sceneId: 'scene-valid', instanceId: attached.instance.id, expectedSha256: sha,
  });
  const stored = JSON.parse(await readFile(projectPath, 'utf8'));
  assert.equal(stored.characters.length, 1, 'removing an instance must not delete reusable Character DNA');
  assert.equal(stored.characters[0].locked, true);
  assert.equal(stored.characters[0].description, 'Обновлённый паспорт');
  assert.equal(stored.scenes[0].characters.length, 0);
  assert.equal(removed.removedInstanceId, attached.instance.id);
});

test('MCP saves, applies and deletes reusable motion clips without damaging scene tracks', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-mcp-motion-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const projectPath = join(rootDir, 'motion.rimanim');
  const character = {
    id: 'character-kot', name: 'Кот', description: 'test', palette: ['#202020'],
    locked: true, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -45, maxRotation: 45 },
    ] },
  };
  const project = validProject({
    characters: [character],
    scenes: [{
      id: 'scene-valid', name: 'Scene', durationFrames: 48, background: '#ffffff', layers: [],
      characters: [{
        id: 'instance-kot', characterId: character.id, name: 'Кот',
        keyframes: [{ id: 'base-transform', frame: 1, x: 100, y: 200, rotation: 0, scaleX: 1, scaleY: 1 }],
        poseKeyframes: [],
      }],
    }],
  });
  const initial = Buffer.from(JSON.stringify(project));
  await writeFile(projectPath, initial);
  let sha = createHash('sha256').update(initial).digest('hex');
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (name, args, expectError = false) => {
    const child = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, RIM_PROJECT_DIR: rootDir, RIM_MCP_TRANSPORT: 'stdio' },
    });
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim()).result;
    if (expectError) { assert.equal(response.isError, true); return response.content[0].text; }
    assert.equal(response.isError, false, response.content?.[0]?.text);
    return JSON.parse(response.content[0].text);
  };
  const clip = {
    id: 'walk-cycle', name: 'Walk cycle', description: '12-frame loop',
    durationFrames: 12, loopable: true,
    transformKeyframes: [
      { id: 'walk-1', frame: 1, dx: 0, dy: 0, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: 'walk-12', frame: 12, dx: 20, dy: 0, rotation: 10, scaleX: 1, scaleY: 1 },
    ],
    poseKeyframes: [
      { id: 'pose-1', frame: 1, pose: { root: 0 } },
      { id: 'pose-12', frame: 12, pose: { root: 15 } },
    ],
  };
  const saved = invoke('studio_save_motion_clip', { name: 'motion.rimanim', expectedSha256: sha, clip });
  sha = saved.sha256;
  const listed = invoke('studio_list_motion_clips', { name: 'motion.rimanim' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'walk-cycle');
  assert.equal(listed[0].transformKeyframeCount, 2);
  const applied = invoke('studio_apply_motion_clip', {
    name: 'motion.rimanim', sceneId: 'scene-valid', instanceId: 'instance-kot',
    clipId: 'walk-cycle', expectedSha256: sha, startFrame: 5, loopCount: 2,
  });
  sha = applied.sha256;
  assert.match(invoke('studio_apply_motion_clip', {
    name: 'motion.rimanim', sceneId: 'scene-valid', instanceId: 'instance-kot',
    clipId: 'walk-cycle', expectedSha256: sha, startFrame: 5,
  }, true), /already contains keyframes/);
  const replaced = invoke('studio_apply_motion_clip', {
    name: 'motion.rimanim', sceneId: 'scene-valid', instanceId: 'instance-kot',
    clipId: 'walk-cycle', expectedSha256: sha, startFrame: 5, loopCount: 2, replaceExisting: true,
  });
  sha = replaced.sha256;
  const deleted = invoke('studio_delete_motion_clip', {
    name: 'motion.rimanim', clipId: 'walk-cycle', expectedSha256: sha,
  });
  const stored = JSON.parse(await readFile(projectPath, 'utf8'));
  assert.deepEqual(stored.motionLibrary, []);
  assert.deepEqual(stored.scenes[0].characters[0].keyframes.map(key => key.frame), [1, 5, 16, 17, 28]);
  assert.deepEqual(stored.scenes[0].characters[0].poseKeyframes.map(key => key.frame), [5, 16, 17, 28]);
  assert.equal(deleted.deletedClipId, 'walk-cycle');
});


test('QC repair proposals cannot be rebound to a different project revision', async () => {
  const revision = 'a'.repeat(64);
  const reportJson = JSON.stringify({ schemaVersion: 1, sceneRevision: revision, findings: [] });
  const result = await callTool('studio_quality_repair_plan', { reportJson, sceneRevision: revision });
  assert.equal(result.sceneRevision, revision);
  assert.equal(result.automaticMutation, false);
  await assert.rejects(() => callTool('studio_quality_repair_plan', {
    reportJson, sceneRevision: 'b'.repeat(64),
  }), /revision does not match/);
  await assert.rejects(() => callTool('studio_quality_repair_plan', {
    reportJson, sceneRevision: 'not-a-hash',
  }), /required format/);
});

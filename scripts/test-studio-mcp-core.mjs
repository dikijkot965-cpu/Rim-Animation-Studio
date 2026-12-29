import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { MCP_TOOLS, handleMcpMessage, validateArgs, normalizeRenderJobArtifactResponse, getQueuedRenderJobDiagnostic } from '../supabase/functions/studio-mcp/core.mjs';
import { getMcpRegistryVersion } from '../src/core/mcpRegistryVersion.mjs';
import { requiredScopeForTool } from '../supabase/functions/studio-mcp/oauth.mjs';
import { dispatchAudioTool } from '../supabase/functions/studio-mcp/audioTools.mjs';

class Query {
  constructor(client, table) { this.client = client; this.table = table; this.filters = []; this.sort = null; this.max = null; this.insertValue = null; }
  select() { return this; }
  insert(value) { this.insertValue = value; return this; }
  eq(key, value) { this.filters.push([key, value, 'eq']); return this; }
  in(key, values) { this.filters.push([key, values, 'in']); return this; }
  order(key, options = {}) { this.sort = [key, options.ascending !== false]; return this; }
  limit(value) { this.max = value; return this; }
  rows() {
    const source = this.table === 'rim_project_heads' ? [...this.client.state.heads.values()]
      : this.table === 'rim_project_revisions' ? [...this.client.state.revisions.values()]
      : this.table === 'rim_render_jobs' ? [...(this.client.state.renderJobs ?? [])] : [];
    let rows = source.filter(row => this.filters.every(([key, value, op]) => op === 'in' ? value.includes(row[key]) : key === 'payload->>ownerId' ? row.payload?.ownerId === value : row[key] === value));
    if (this.sort) rows.sort((a, b) => (a[this.sort[0]] < b[this.sort[0]] ? -1 : a[this.sort[0]] > b[this.sort[0]] ? 1 : 0) * (this.sort[1] ? 1 : -1));
    if (this.max !== null) rows = rows.slice(0, this.max);
    return rows;
  }
  async maybeSingle() {
    const rows = this.rows();
    return rows.length > 1 ? { data: null, error: { message: 'multiple rows' } } : { data: rows[0] ?? null, error: null };
  }
  async single() {
    if (this.insertValue) {
      this.client.state.renderJobs ??= [];
      if (this.client.state.renderJobs.some(row => row.idempotency_key === this.insertValue.idempotency_key)) return { data: null, error: { code: '23505', message: 'duplicate idempotency key' } };
      const row = { id: '33333333-3333-4333-8333-333333333333', ...this.insertValue, status: 'queued', progress: 0, attempts: 0, max_attempts: this.insertValue.max_attempts };
      this.client.state.renderJobs.push(row);
      return { data: row, error: null };
    }
    const rows = this.rows();
    return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: 'expected one row' } };
  }
  then(resolve, reject) { return Promise.resolve({ data: this.rows(), error: null }).then(resolve, reject); }
}

class MemorySupabase {
  constructor(state, userId) {
    this.state = state; this.userId = userId;
    this.storage = { from: bucket => ({
      upload: async (path, blob) => {
        if (bucket !== 'rim-projects') return { error: { message: 'wrong bucket' } };
        if (this.state.objects.has(path)) return { error: { message: 'Object already exists' } };
        this.state.objects.set(path, new Blob([blob]));
        return { data: { path }, error: null };
      },
      download: async path => {
        const blob = this.state.objects.get(path);
        return blob ? { data: blob, error: null } : { data: null, error: { message: 'not found' } };
      },
    }) };
  }
  from(table) { return new Query(this, table); }
  async rpc(name, args) {
    assert.equal(name, 'rim_commit_project_revision_for_owner');
    assert.equal(args.p_owner_id, this.userId, 'service-role commit must use the authenticated credential owner');
    const key = this.userId + '|' + args.p_name;
    const current = this.state.heads.get(key);
    if (args.p_expected_revision === null ? Boolean(current) : current?.revision_id !== args.p_expected_revision) {
      return { data: null, error: { message: 'project revision conflict' } };
    }
    const existing = [...this.state.revisions.values()].find(row => row.owner_id === this.userId && row.name === args.p_name && row.sha256 === args.p_sha256);
    const revision = existing ?? {
      id: 'revision-' + (++this.state.sequence),
      owner_id: this.userId, name: args.p_name, sha256: args.p_sha256,
      bytes: args.p_bytes, storage_path: args.p_storage_path, created_at: new Date().toISOString(),
    };
    this.state.revisions.set(revision.id, revision);
    this.state.heads.set(key, { owner_id: this.userId, name: args.p_name, revision_id: revision.id, updated_at: new Date().toISOString() });
    return { data: revision.id, error: null };
  }
}

function validProject() {
  const timestamp = '2026-12-08T00:00:00.000Z';
  return {
    format: 'rimanim', schemaVersion: 1, id: 'edge-mcp-project', name: 'Edge MCP project',
    createdAt: timestamp, updatedAt: timestamp,
    settings: { width: 1920, height: 1080, fps: 24 },
    characters: [],
    scenes: [{ id: 'scene-1', name: 'Scene 1', durationFrames: 24, background: '#ffffff', layers: [], characters: [] }],
  };
}

test('remote AI Director, QC repair and Motion Library stay aligned with editor implementations', async () => {
  const [remoteDirector, localDirector, remoteRepair, localAnalyzer, remoteMotion, localMotion, remoteAnalyzer, remoteReviewPack, localReviewPack, remoteGraph, localGraph, remoteRigStability, localRigStability] = await Promise.all([
    readFile(new URL('../supabase/functions/studio-mcp/directorPlanner.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/production/directorPlanner.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/qualityRepair.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/quality/continuityAnalyzer.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/motionLibrary.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/animation/motionLibrary.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/continuityAnalyzer.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/sceneReviewPack.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/quality/sceneReviewPack.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/animationGraph.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/quality/animationGraph.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../supabase/functions/studio-mcp/_shared/src/quality/rigStability.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/quality/rigStability.mjs', import.meta.url), 'utf8'),
  ]);
  assert.equal(remoteDirector, localDirector);
  assert.equal(remoteRepair.trim(), localAnalyzer.slice(localAnalyzer.indexOf('export function planMinimalRepairs')).trim());
  assert.equal(remoteMotion, localMotion.replace("from '../core/projectSchema.mjs'", "from './projectSchema.mjs'"));
  assert.equal(remoteAnalyzer, localAnalyzer, 'remote continuity analyzer must stay byte-identical to the editor implementation');
  assert.equal(remoteReviewPack, localReviewPack, 'remote scene review pack must stay byte-identical to the local implementation');
  assert.equal(remoteGraph, localGraph, 'remote animation graph analyzer must stay byte-identical to the local implementation');
});

test('remote Studio MCP schema stays identical to the editor project schema apart from its constraint import', async () => {
  const root = await readFile(new URL('../src/core/projectSchema.mjs', import.meta.url), 'utf8');
  const edge = await readFile(new URL('../supabase/functions/studio-mcp/projectSchema.mjs', import.meta.url), 'utf8');
  const normalizeConstraintImport = source => source
    .replace("import { validateRigConstraints } from '../animation/constraints.mjs';", "import { validateRigConstraints } from '<shared-rig-constraints>';")
    .replace("import { validateRigConstraints } from './_shared/src/animation/constraints.mjs';", "import { validateRigConstraints } from '<shared-rig-constraints>';");
  assert.ok(root.includes("from '../animation/constraints.mjs'"));
  assert.ok(edge.includes("from './_shared/src/animation/constraints.mjs'"));
  assert.equal(normalizeConstraintImport(edge), normalizeConstraintImport(root));
  const rigReadbackTool = MCP_TOOLS.find(tool => tool.name === 'studio_read_character_rig');
  assert.ok(rigReadbackTool.inputSchema.properties.sceneId && rigReadbackTool.inputSchema.properties.instanceId && rigReadbackTool.inputSchema.properties.frame, 'rig readback must accept an optional scene instance and exact frame');
  const createCelTool = MCP_TOOLS.find(tool => tool.name === 'studio_create_drawing_object');
  const updateCelTool = MCP_TOOLS.find(tool => tool.name === 'studio_update_drawing_object');
  assert.ok(createCelTool.inputSchema.properties.frameStart && createCelTool.inputSchema.properties.frameEnd, 'remote MCP create schema must publish frame exposure');
  assert.ok(updateCelTool.inputSchema.properties.patch.properties.frameStart && updateCelTool.inputSchema.properties.patch.properties.frameEnd, 'remote MCP update schema must publish frame exposure');
  assert.equal(MCP_TOOLS.length, 115);
  assert.equal(new Set(MCP_TOOLS.map(tool => tool.name)).size, MCP_TOOLS.length);
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_capabilities'));
  const sceneReviewTool = MCP_TOOLS.find(tool => tool.name === 'studio_analyze_scene_quality');
  assert.ok(sceneReviewTool, 'remote MCP must expose bounded scene quality review');
  assert.equal(sceneReviewTool.inputSchema.properties.sampleCount.maximum, 16);
  assert.equal(requiredScopeForTool('studio_analyze_scene_quality'), 'studio:read', 'scene quality review must not require write permission');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_read_character_mesh'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_read_character_rig'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_read_character_pose_library'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_manage_character_pose_library'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_create_scene_template'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_set_scene_duration'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_list_queued_jobs'));
  assert.equal(requiredScopeForTool('studio_list_queued_jobs'), 'studio:read');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_review_pack'));
  assert.equal(requiredScopeForTool('studio_review_pack'), 'studio:read');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_apply_shot_list'));
  assert.equal(requiredScopeForTool('studio_apply_shot_list'), 'studio:write');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_audio_synthesize_voiceover'));
  assert.equal(requiredScopeForTool('studio_audio_synthesize_voiceover'), 'studio:write');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_apply_character_preset'));
  assert.equal(requiredScopeForTool('studio_apply_character_preset'), 'studio:write');
  assert.equal(requiredScopeForTool('studio_set_scene_duration'), 'studio:write');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_layout_characters'));
  assert.equal(requiredScopeForTool('studio_create_scene_template'), 'studio:write');
  assert.equal(requiredScopeForTool('studio_layout_characters'), 'studio:write');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_prop_interaction'));
  assert.equal(requiredScopeForTool('studio_prop_interaction'), 'studio:write');
  const mouthKeyframeTool=MCP_TOOLS.find(tool=>tool.name==='studio_set_character_mouth_keyframes');
  const faceKeyframeTool=MCP_TOOLS.find(tool=>tool.name==='studio_set_character_face_keyframes');
  assert.ok(faceKeyframeTool && faceKeyframeTool.inputSchema.properties.keyframes.maxItems===1000);
  assert.deepEqual(faceKeyframeTool.inputSchema.properties.keyframes.items.required,['id','frame','eyeOpenLeft','eyeOpenRight','gazeX','gazeY','browLeft','browRight','jawOpen','smile']);
  assert.equal(requiredScopeForTool('studio_set_character_face_keyframes'),'studio:write');
  assert.ok(mouthKeyframeTool && mouthKeyframeTool.inputSchema.properties.keyframes.maxItems===1000);
  const rigConstraintTool=MCP_TOOLS.find(tool=>tool.name==='studio_set_rig_constraints');
  assert.ok(rigConstraintTool && rigConstraintTool.inputSchema.properties.constraints.maxItems===128);
  const poseClipTool = MCP_TOOLS.find(tool => tool.name === 'studio_animate_pose_clip');
  assert.ok(poseClipTool, 'remote MCP must expose named-pose clip authoring');
  assert.ok(poseClipTool.inputSchema.properties.sampleCount && poseClipTool.inputSchema.properties.fromPoseName && poseClipTool.inputSchema.properties.toPoseName);
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_read_character_timeline'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_read_layer_timeline'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_batch_edit_layer_timeline'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_evaluate_character_pose'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_set_character_pose_by_name'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_batch_edit_character_timeline'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_get_frame'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_get_frames'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_create_starter_project'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_update_character_mesh'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_batch_create_drawing_objects'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_batch_upsert_object_keyframes'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_batch_update_drawing_objects'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_batch_upsert_camera_keyframes'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_audio_read_lipsync'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_audio_set_lipsync'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'studio_audio_align_lipsync_from_transcript'));
  assert.notEqual(getMcpRegistryVersion(MCP_TOOLS, '0.5.0'), getMcpRegistryVersion(MCP_TOOLS.slice(1), '0.5.0'), 'registry fingerprint must change when a tool is added');
  const initialized = await handleMcpMessage(null, 'user-1', { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.equal(initialized.result.serverInfo.version, getMcpRegistryVersion(MCP_TOOLS, '0.5.0'));
  const capabilities = await handleMcpMessage(null, 'user-1', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'studio_capabilities', arguments: {} } });
  assert.equal(capabilities.result.isError, false);
  const catalog = JSON.parse(capabilities.result.content[0].text);
  assert.equal(catalog.toolCount, MCP_TOOLS.length);
  assert.equal(catalog.featureFlags.frameReadback, true);
  assert.equal(catalog.featureFlags.frameRangeReadback, true);
  assert.equal(catalog.featureFlags.starterProjectBootstrap, true);
  assert.equal(catalog.featureFlags.characterRigReadback, true);
  assert.equal(catalog.featureFlags.faceKeyframeAuthoring, true);
  assert.equal(catalog.featureFlags.sceneQualityReview, true);
  assert.equal(catalog.featureFlags.sceneTemplates, true);
  assert.equal(catalog.featureFlags.characterLayout, true);
  assert.equal(catalog.featureFlags.propInteraction, true);
  assert.equal(catalog.featureFlags.namedBonePoseAuthoring, true);
  assert.equal(catalog.featureFlags.timelineBatchEditing, true);
  assert.equal(catalog.featureFlags.layerTimelineReadback, true);
  assert.equal(catalog.featureFlags.layerTimelineBatchEditing, true);
  assert.equal(catalog.featureFlags.motionLibrary, true);
  assert.equal(catalog.featureFlags.pathAnimation, true);
   assert.equal(catalog.featureFlags.cameraShots, true);
  assert.equal(catalog.featureFlags.cameraMoves, true);
  assert.equal(catalog.featureFlags.cameraShake, true);
  assert.equal(catalog.featureFlags.rasterCelAuthoring, true);
  assert.equal(catalog.featureFlags.renderJobs, true);
  assert.equal(catalog.featureFlags.sceneDiff, true);
  assert.equal(catalog.featureFlags.animationLayers, true);
  assert.equal(catalog.featureFlags.bezierCurves, true);
  assert.equal(catalog.featureFlags.secondaryMotion, true);
  assert.equal(catalog.featureFlags.ikPoseAuthoring, true);
  assert.equal(catalog.featureFlags.footPlant, true);
  assert.equal(catalog.featureFlags.lipSyncAuthoring, true);
  assert.equal(catalog.featureFlags.transcriptGuidedLipSync, true);
  assert.equal(catalog.featureFlags.lipSyncServerRender, true);
  assert.equal(catalog.featureFlags.bezierCurves, true);
  assert.equal(catalog.featureFlags.secondaryMotion, true);
  assert.equal(catalog.featureFlags.ikPoseAuthoring, true);
  assert.ok(catalog.tools.some(tool => tool.name === 'studio_create_drawing_object'));
  assert.ok(catalog.tools.some(tool => tool.name === 'studio_animate_transform'));
  assert.ok(catalog.tools.some(tool => tool.name === 'studio_animate_path'));
  assert.ok(catalog.tools.some(tool => tool.name === 'studio_camera_follow'));
   assert.ok(catalog.tools.some(tool => tool.name === 'studio_camera_shot'));
  assert.ok(catalog.tools.some(tool => tool.name === 'studio_camera_move'));
  assert.ok(catalog.tools.some(tool => tool.name === 'studio_camera_shake'));
  const cameraShakeTool = MCP_TOOLS.find(tool => tool.name === 'studio_camera_shake');
  assert.ok(cameraShakeTool.inputSchema.properties.durationFrames, 'camera shake must accept an explicit bounded duration');
  assert.ok(cameraShakeTool.inputSchema.properties.frequency, 'camera shake must expose deterministic frequency control');
  assert.ok(cameraShakeTool.inputSchema.properties.replaceExisting, 'camera shake must require explicit keyframe replacement permission');

  assert.ok(catalog.featureDomains.includes('motion-library'));
  assert.ok(catalog.featureDomains.includes('frame-exposure'));
  assert.ok(catalog.featureDomains.includes('character-rig'));
  assert.ok(catalog.featureDomains.includes('character-pose'));
  assert.ok(catalog.featureDomains.includes('timeline-readback'));
});

test('remote MCP bundles stay byte-identical to their source dependencies', async () => {
  const pairs = [
    ['../src/animation/sceneDiff.mjs', '../supabase/functions/studio-mcp/_shared/src/animation/sceneDiff.mjs'],
    ['../src/animation/rigReadback.mjs', '../supabase/functions/studio-mcp/_shared/src/animation/rigReadback.mjs'],
    ['../src/core/mcpRegistryVersion.mjs', '../supabase/functions/studio-mcp/_shared/src/core/mcpRegistryVersion.mjs'],
    ['../src/core/assetPipeline.mjs', '../supabase/functions/studio-mcp/_shared/src/core/assetPipeline.mjs'],
    ['../src/core/rasterCel.mjs', '../supabase/functions/studio-mcp/_shared/src/core/rasterCel.mjs'],
    ['../src/core/pngDecoder.mjs', '../supabase/functions/studio-mcp/_shared/src/core/pngDecoder.mjs'],
    ['../services/mcp-server/headlessRenderer.mjs', '../supabase/functions/studio-mcp/_shared/services/mcp-server/headlessRenderer.mjs'],
    ['../services/mcp-server/headlessCharacterRenderer.mjs', '../supabase/functions/studio-mcp/_shared/services/mcp-server/headlessCharacterRenderer.mjs'],
  ];
  for (const [source, bundled] of pairs) {
    const [sourceText, bundledText] = await Promise.all([
      readFile(new URL(source, import.meta.url), 'utf8'),
      readFile(new URL(bundled, import.meta.url), 'utf8'),
    ]);
    assert.equal(bundledText, sourceText, `Edge bundle dependency ${bundled} must match ${source}`);
  }
});

test('remote MCP provides authenticated project revisions and a complete Character DNA/animation lifecycle', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-11111111-1111-4111-8111-111111111111';
  const client = new MemorySupabase(state, userId);
  const request = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request('tools/call', { name, arguments: args }));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text);
    return JSON.parse(response.result.content[0].text);
  };
  const fail = async (name, args = {}, pattern) => {
    const response = await handleMcpMessage(client, userId, request('tools/call', { name, arguments: args }));
    assert.equal(response.result?.isError, true);
    if (pattern) assert.match(response.result.content[0].text, pattern);
  };

  const initialized = await handleMcpMessage(client, userId, request('initialize', { protocolVersion: '2025-03-26' }));
  assert.equal(initialized.result.serverInfo.name, 'rim-studio-supabase-mcp');
  assert.equal(initialized.result.serverInfo.version, getMcpRegistryVersion(MCP_TOOLS, '0.5.0'));
  const listed = await handleMcpMessage(client, userId, request('tools/list'));
  assert.equal(listed.result.tools.length, MCP_TOOLS.length);
  assert.equal(listed.result._meta.registryVersion, getMcpRegistryVersion(MCP_TOOLS, '0.5.0'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_capabilities'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_analyze_scene_quality'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_validate_video_export'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_create_scene_template'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_layout_characters'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_prop_interaction'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_read_character_mesh'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_get_frame'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_get_frames'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_batch_create_drawing_objects'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_batch_update_drawing_objects'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_batch_upsert_object_keyframes'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_batch_upsert_camera_keyframes'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_update_character_mesh'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_enqueue_scene_render'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_enqueue_render'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_get_render_job'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'studio_cancel_render_job'));
  for (const name of ['studio_project_summary','studio_ai_director_plan','studio_quality_repair_plan','studio_list_motion_clips','studio_save_motion_clip','studio_apply_motion_clip','studio_delete_motion_clip','studio_task_create','studio_task_status','studio_task_start_stage','studio_task_complete_stage','studio_task_fail_stage','studio_task_cancel']) assert.ok(listed.result.tools.some(tool => tool.name === name), name + ' must be exposed remotely');

  await fail('studio_enqueue_render', {
    projectId: 'project-1', sceneId: 'scene-1', idempotencyKey: 'guard-test',
    inputPrefix: 'another-owner/project-1/scene-1/frames',
    outputPrefix: userId + '/project-1/scene-1/output',
    width: 1920, height: 1080, fps: 24, frameCount: 24,
  }, /authenticated account\/project\/scene namespace/);

  const created = await call('studio_write_project', { name: 'episode.rimanim', project: validProject() });
  assert.equal(created.unchanged, false);
  let read = await call('studio_read_project', { name: 'episode.rimanim' });
  assert.equal(read.sha256, created.sha256);
  assert.equal(read.project.scenes[0].id, 'scene-1');
  const pngBase64 = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00]).toString('base64');
  const asset = await call('studio_register_asset', {
    name: 'episode.rimanim', expectedSha256: read.sha256, assetName: 'BG ref',
    category: 'background', mimeType: 'image/png', dataBase64: pngBase64, sceneId: 'scene-1',
  });
  assert.equal(asset.asset.bytes, 9);
  const assetList = await call('studio_list_assets', { name: 'episode.rimanim' });
  assert.equal(assetList.assets.length, 1);
  assert.equal(assetList.assets[0].dataBase64, undefined);
  const assetReadResponse = await handleMcpMessage(client, userId, request('tools/call', { name: 'studio_read_asset', arguments: { name: 'episode.rimanim', assetId: asset.asset.id } }));
  assert.equal(assetReadResponse.result.content[0].type, 'image', 'cloud asset reads must expose image content to the model');
  const assetRead = JSON.parse(assetReadResponse.result.content[1].text);
  assert.equal(assetRead.asset.sha256, asset.asset.sha256);
  const characterCreated = await call('studio_create_character_dna', {
    name: 'episode.rimanim', expectedSha256: assetRead.sha256,
    character: { id: 'asset-character', name: 'Ref Character', description: '', palette: [], locked: false, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 }, appearance: { hair: '', eyes: '', clothing: '', accessories: [] } },
  });
  const characterAsset = await call('studio_set_character_reference_asset', {
    name: 'episode.rimanim', characterId: 'asset-character', assetId: asset.asset.id,
    attached: true, expectedSha256: characterCreated.sha256,
  });
  assert.deepEqual(characterAsset.character.referenceAssetIds, [asset.asset.id]);
  assert.equal(characterAsset.character.revision, 2);

  const detached = await call('studio_set_scene_asset', {
    name: 'episode.rimanim', sceneId: 'scene-1', assetId: asset.asset.id,
    attached: false, expectedSha256: characterAsset.sha256,
  });
  assert.equal(detached.attached, false);
  read = await call('studio_read_project', { name: 'episode.rimanim' });

  const summary = await call('studio_project_summary', { name: 'episode.rimanim' });
  assert.equal(summary.sha256, read.sha256);
  assert.equal(summary.scenes, 1);
  assert.equal(summary.characters, 1, 'asset reference test creates one reusable Character DNA record');
  const director = await call('studio_ai_director_plan', { name: 'episode.rimanim', sceneId: 'scene-1' });
  assert.equal(director.sha256, read.sha256);
  assert.equal(director.plan.mode, 'deterministic-orchestration');
  assert.equal(director.plan.automaticMutation, false);
  assert.equal(director.plan.readiness.ready, false);
  const repair = await call('studio_quality_repair_plan', {
    reportJson: JSON.stringify({ schemaVersion: 1, sceneRevision: read.sha256, findings: [{ type: 'motion_jump', frame: 12, severity: 'medium' }] }),
    sceneRevision: read.sha256,
  });
  assert.equal(repair.sceneRevision, read.sha256);
  assert.equal(repair.automaticMutation, false);
  assert.equal(repair.proposals[0].requiresApproval, true);

  const emptyPreflight = await call('studio_validate_video_export', { name: 'episode.rimanim', sceneId: 'scene-1' });
  assert.equal(emptyPreflight.ready, false);
  assert.ok(emptyPreflight.blockers.some(item => /Scene is empty/.test(item)));

  const layerResult = await call('studio_create_layer', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerName: 'Background', expectedSha256: read.sha256,
  });
  const objectResult = await call('studio_create_drawing_object', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id,
    expectedSha256: layerResult.sha256, kind: 'rect', x: 10, y: 20, width: 120, height: 80,
    stroke: '#111111', fill: '#eeeeee', opacity: 1, frameStart: 3, frameEnd: 8,
  });
  assert.equal(objectResult.object.frameStart, 3, 'remote MCP must expose the first drawing exposure frame');
  assert.equal(objectResult.object.frameEnd, 8, 'remote MCP must expose the last drawing exposure frame');
  const batchObjects = await call('studio_batch_create_drawing_objects', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, expectedSha256: objectResult.sha256,
    objects: [
      { kind: 'ellipse', x: 180, y: 30, width: 40, height: 40, fill: '#00aa88', opacity: 0.9 },
      { kind: 'path', x: 0, y: 0, width: 40, height: 40, stroke: '#222222', fill: 'transparent', points: [{ x: 0, y: 0 }, { x: 20, y: 40 }, { x: 40, y: 0 }] },
    ],
  });
  assert.equal(batchObjects.createdCount, 2);
  assert.equal(new Set(batchObjects.objects.map(item => item.id)).size, 2);
  assert.equal(batchObjects.objects[1].points.length, 3);
  await fail('studio_batch_create_drawing_objects', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, expectedSha256: batchObjects.sha256,
    objects: [{ kind: 'rect', x: 0, y: 0, width: 10, height: 10, frameStart: 20, frameEnd: 2 }],
  }, /frameStart must not exceed frameEnd/);
  const batchUpdated = await call('studio_batch_update_drawing_objects', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, expectedSha256: batchObjects.sha256,
    updates: [
      { objectId: batchObjects.objects[0].id, patch: { fill: '#112233', opacity: 0.75 } },
      { objectId: batchObjects.objects[1].id, patch: { stroke: '#aabbcc', strokeWidth: 3 } },
    ],
  });
  assert.equal(batchUpdated.updatedCount, 2);
  assert.equal(batchUpdated.objects[0].fill, '#112233');
  assert.equal(batchUpdated.objects[1].stroke, '#aabbcc');
  await fail('studio_batch_update_drawing_objects', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, expectedSha256: batchUpdated.sha256,
    updates: [
      { objectId: batchObjects.objects[0].id, patch: { opacity: 0.5 } },
      { objectId: batchObjects.objects[0].id, patch: { opacity: 0.25 } },
    ],
  }, /duplicate object IDs/);
  const objectUpdate = await call('studio_update_drawing_object', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id,
    objectId: objectResult.object.id, expectedSha256: batchUpdated.sha256, patch: { fill: '#ff0000', frameStart: 2, frameEnd: 20 },
  });
  assert.equal(objectUpdate.object.fill, '#ff0000');
  assert.equal(objectUpdate.object.frameStart, 2, 'remote MCP can move the start of a drawing exposure');
  assert.equal(objectUpdate.object.frameEnd, 20, 'remote MCP can move the end of a drawing exposure');
  await fail('studio_update_drawing_object', { name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, objectId: objectResult.object.id, expectedSha256: objectUpdate.sha256, patch: { frameStart: 21, frameEnd: 20 } }, /frameStart must not exceed frameEnd/);
  const objectKey = await call('studio_upsert_object_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id,
    objectId: objectResult.object.id, expectedSha256: objectUpdate.sha256,
    frame: 12, x: 100, y: 90, rotation: 15, scaleX: -1, scaleY: 1, opacity: 1,
  });
  assert.equal(objectKey.keyframe.frame, 12);
  assert.equal(objectKey.keyframe.scaleX, -1, 'remote MCP supports mirrored vector-object keyframes');
  const batchObjectKeys = await call('studio_batch_upsert_object_keyframes', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, objectId: objectResult.object.id,
    expectedSha256: objectKey.sha256,
    keyframes: [
      { frame: 16, x: 140, y: 90, rotation: 30, scaleX: 1, scaleY: 1, opacity: 1, easing: 'ease-in-out' },
      { frame: 20, x: 180, y: 100, rotation: 0, scaleX: 1, scaleY: 1, opacity: 0.8 },
    ],
  });
  assert.equal(batchObjectKeys.writtenCount, 2);
  assert.equal(batchObjectKeys.totalKeyframes, 3);
  assert.deepEqual(batchObjectKeys.keyframes.map(item => item.frame), [16, 20]);
  await fail('studio_batch_upsert_object_keyframes', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, objectId: objectResult.object.id,
    expectedSha256: batchObjectKeys.sha256,
    keyframes: [
      { frame: 22, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
      { frame: 22, x: 1, y: 1, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1 },
    ],
  }, /duplicate keyframe frame positions/);
  const cameraKey = await call('studio_upsert_camera_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-1', expectedSha256: batchObjectKeys.sha256,
    frame: 12, x: 960, y: 540, zoom: 1.2, rotation: 0,
  });
  assert.equal(cameraKey.keyframe.zoom, 1.2);
  const batchCameraKeys = await call('studio_batch_upsert_camera_keyframes', {
    name: 'episode.rimanim', sceneId: 'scene-1', expectedSha256: cameraKey.sha256,
    keyframes: [
      { frame: 16, x: 900, y: 540, zoom: 1.4, rotation: 0, easing: 'ease-in-out' },
      { frame: 24, x: 960, y: 540, zoom: 1, rotation: 0 },
    ],
  });
  assert.equal(batchCameraKeys.writtenCount, 2);
  assert.equal(batchCameraKeys.totalKeyframes, 3);
  await fail('studio_batch_upsert_camera_keyframes', {
    name: 'episode.rimanim', sceneId: 'scene-1', expectedSha256: batchCameraKeys.sha256,
    keyframes: [
      { frame: 18, x: 0, y: 0, zoom: 1, rotation: 0 },
      { frame: 18, x: 1, y: 1, zoom: 1, rotation: 0 },
    ],
  }, /duplicate camera keyframe frame positions/);
  const preflight = await call('studio_validate_video_export', { name: 'episode.rimanim', sceneId: 'scene-1' });
  assert.equal(preflight.ready, true);
  assert.equal(preflight.profile.frameCount, 24);
  assert.equal(preflight.profile.fps, 24);
  assert.equal(preflight.content.visibleDrawingObjects, 3);
  assert.equal(preflight.content.objectKeyframes, 3);
  assert.equal(preflight.content.cameraKeyframes, 3);
  assert.equal(preflight.scene.durationSeconds, 1);
  assert.match(preflight.exportPath, /studio_enqueue_scene_render/);
  assert.ok(preflight.limitations.some(item => /trusted distributed Node\.js\/FFmpeg worker/.test(item)));
  assert.ok(preflight.limitations.every(item => !/browser\/editor frame producer/.test(item)), 'direct project rendering must not depend on browser-generated frames');
  await fail('studio_enqueue_scene_render', {
    name: 'episode.rimanim', sceneId: 'scene-1', expectedSha256: '0'.repeat(64),
    idempotencyKey: 'stale-revision',
  }, /Project revision conflict/);
  const queuedRender = await call('studio_enqueue_scene_render', {
    name: 'episode.rimanim', sceneId: 'scene-1', expectedSha256: batchCameraKeys.sha256,
    idempotencyKey: 'first-video-1',
  });
  assert.equal(queuedRender.renderMode, 'server-project');
  assert.equal(queuedRender.job.status, 'queued');
  assert.equal(state.renderJobs[0].payload.renderMode, 'project');
  assert.equal(state.renderJobs[0].payload.projectSha256, batchCameraKeys.sha256);
  assert.equal(state.renderJobs[0].payload.outputPrefix, userId + '/edge-mcp-project/scene-1/renders');
  assert.equal(JSON.parse(state.renderJobs[0].payload.sourceProjectRaw).id, 'edge-mcp-project');
  const idempotentRender = await call('studio_enqueue_scene_render', {
    name: 'episode.rimanim', sceneId: 'scene-1', expectedSha256: batchCameraKeys.sha256,
    idempotencyKey: 'first-video-1',
  });
  assert.equal(idempotentRender.idempotent, true);
  state.renderJobs.push({ ...state.renderJobs[0], id: '44444444-4444-4444-8444-444444444444', payload: { ...state.renderJobs[0].payload, ownerId: 'other-owner' } });
  const queuedJobs = await call('studio_list_queued_jobs', { limit: 10 });
  assert.equal(queuedJobs.count, 1, 'queue listing must be scoped to the authenticated owner');
  assert.equal(queuedJobs.jobs[0].id, queuedRender.job.id);
  assert.equal(queuedJobs.jobs[0].queuedBecause, 'no_worker');
  assert.equal(queuedJobs.jobs[0].workerConfigured, null);
  assert.equal('payload' in queuedJobs.jobs[0], false, 'queue listing must not expose raw render payloads');
  const layerUpdate = await call('studio_update_layer', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id,
    expectedSha256: batchCameraKeys.sha256, patch: { opacity: 0.8 },
  });
  assert.equal(layerUpdate.layer.opacity, 0.8);
  const layerObjectKey = await call('studio_upsert_object_keyframe', { name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, objectId: objectResult.object.id, expectedSha256: layerUpdate.sha256, frame: 12, x: 120, y: 80, rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, replaceExisting: true });
  const layerTimeline = await call('studio_read_layer_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id });
  assert.equal(layerTimeline.objectCount, 3);
  assert.deepEqual(layerTimeline.objects.find(item => item.objectId === objectResult.object.id).keyframes.map(key => key.frame), [12, 16, 20]);
  const objectTimelineEdit = await call('studio_batch_edit_layer_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id, objectId: objectResult.object.id, expectedSha256: layerObjectKey.sha256, operation: 'copy', fromFrame: 12, toFrame: 12, targetFrame: 18 });
  assert.equal(objectTimelineEdit.trackResult.inserted, 1);
  assert.deepEqual(objectTimelineEdit.trackResult.keys.map(key => key.frame), [12, 16, 18, 20]);
  const deletedObject = await call('studio_delete_drawing_object', {
    name: 'episode.rimanim', sceneId: 'scene-1', layerId: layerResult.layer.id,
    objectId: objectResult.object.id, expectedSha256: objectTimelineEdit.sha256,
  });
  assert.equal(deletedObject.deletedObjectId, objectResult.object.id);
  read = await call('studio_read_project', { name: 'episode.rimanim' });

  const character = {
    id: 'character-kot', name: 'Кот', description: 'Dark hoodie character',
    palette: ['#202020'], locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: 'dark', eyes: 'green', clothing: 'hoodie', accessories: [] },
    skeleton: { rootBoneId: 'root', bones: [
      { id: 'root', name: 'Root', parentId: null, length: 40, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'lower', name: 'Lower', parentId: 'root', length: 40, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
      { id: 'foot', name: 'Foot', parentId: 'lower', length: 10, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 },
    ] },
  };
  let saved = await call('studio_create_character_dna', {
    name: 'episode.rimanim', expectedSha256: read.sha256, character,
  });
  assert.equal(saved.character.revision, 1, 'new Character DNA starts at revision 1');
  const added = await call('studio_add_character_to_scene', {
    name: 'episode.rimanim', sceneId: 'scene-1', characterId: character.id,
    expectedSha256: saved.sha256, instanceName: 'Кот', x: 300, y: 400,
  });
  assert.equal(added.instance.keyframes[0].x, 300);
  saved = await call('studio_upsert_character_pose_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id,
    expectedSha256: added.sha256, frame: 12, pose: { root: 45 },
  });
  assert.equal(saved.keyframe.pose.root, 45);
  saved = await call('studio_upsert_animation_layer', {name:'episode.rimanim',sceneId:'scene-1',instanceId:added.instance.id,expectedSha256:saved.sha256,layer:{id:'layer-1',name:'Pose polish',mode:'additive',weight:.5,enabled:true,transformKeyframes:[{id:'layer-transform-1',frame:12,x:0,y:0,rotation:0,scaleX:1,scaleY:1},{id:'layer-transform-2',frame:24,x:40,y:20,rotation:30,scaleX:1.2,scaleY:1.1}],poseKeyframes:[{id:'layer-pose-1',frame:12,pose:{root:5}}]}});
  assert.equal(saved.layerCount,1);
  saved = await call('studio_set_bezier_curve', {name:'episode.rimanim',sceneId:'scene-1',instanceId:added.instance.id,expectedSha256:saved.sha256,track:'layer-transform',layerId:'layer-1',keyframeId:'layer-transform-1',x1:.25,y1:.1,x2:.25,y2:1});
  assert.equal(saved.keyframe.easing,'cubic-bezier(0.25,0.1,0.25,1)');
  saved = await call('studio_set_secondary_motion', {name:'episode.rimanim',sceneId:'scene-1',instanceId:added.instance.id,expectedSha256:saved.sha256,settings:[{type:'breathing',amplitude:2,frequency:.25,boneIds:['root']}]});
  assert.equal(saved.secondaryMotion[0].type,'breathing');
  saved=await call('studio_set_rig_constraints',{name:'episode.rimanim',sceneId:'scene-1',instanceId:added.instance.id,expectedSha256:saved.sha256,constraints:[{id:'gaze-1',type:'look-at',boneId:'lower',target:{x:50,y:20},weight:.75,startFrame:1,endFrame:24}]});
  assert.equal(saved.constraintCount,1);
  assert.equal(saved.constraints[0].type,'look-at');
  saved=await call('studio_set_character_mouth_keyframes',{name:'episode.rimanim',sceneId:'scene-1',instanceId:added.instance.id,expectedSha256:saved.sha256,keyframes:[{id:'mouth-1',frame:1,viseme:'closed'},{id:'mouth-2',frame:12,viseme:'open'},{id:'mouth-3',frame:24,viseme:'rest'}]});
  assert.equal(saved.mouthKeyCount,3);
  assert.deepEqual(saved.mouthKeyframes.map(key=>key.frame),[1,12,24]);
  const rig = await call('studio_read_character_rig', { name: 'episode.rimanim', characterId: character.id });
  assert.equal(rig.rootBoneId, 'root');
  assert.equal(rig.bones[0].name, 'Root');
  assert.equal(rig.bones[0].minRotation, -90);
  assert.equal(rig.bones.find(bone => bone.id === 'lower').parentName, 'Root');
  assert.deepEqual(rig.bones.find(bone => bone.id === 'lower').children, ['Foot']);
  assert.deepEqual(rig.bones.find(bone => bone.id === 'foot').chainPath, ['Root', 'Lower', 'Foot']);
  assert.deepEqual(rig.bones.find(bone => bone.id === 'lower').restWorld.start, { x: 40, y: 0 });
  assert.equal(rig.hierarchy[0].hierarchy[0].hierarchy[0].name, 'Foot');
  const timeline = await call('studio_read_character_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id });
  assert.equal(timeline.animationLayers.length,1);
  assert.equal(timeline.secondaryMotion.length,1);
  assert.equal(timeline.poseKeyCount, 1);
  assert.deepEqual(timeline.poseKeyframes.map(key => key.frame), [12]);
  const evaluated = await call('studio_evaluate_character_pose', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, frame: 12 });
  assert.ok(evaluated.poseByBoneName.Root>45,'pose readback includes additive animation layer and deterministic secondary motion');
  assert.ok(evaluated.instanceTransform && Number.isFinite(evaluated.instanceTransform.x),'pose readback includes evaluated instance transform');
  assert.ok(evaluated.worldPoseByBoneId.root && Number.isFinite(evaluated.worldPoseByBoneId.root.end.x),'pose readback includes world-space root endpoints');
  assert.ok(evaluated.bones.every(bone => Number.isFinite(bone.world.scaledLength)),'every bone includes finite world-space length');
  await fail('studio_set_character_pose_by_name', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, expectedSha256: saved.sha256, frame: 18, poseByBoneName: { Missing: 0 } }, /Unknown bone name/);
  saved = await call('studio_set_character_pose_by_name', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, expectedSha256: saved.sha256, frame: 18, poseByBoneName: { Root: 20 } });
  assert.equal(saved.keyframe.pose.root, 20);
  const between = await call('studio_evaluate_character_pose', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, frame: 15 });
  assert.ok(between.poseByBoneName.Root>35.1&&between.poseByBoneName.Root<40,'evaluated pose includes base interpolation, additive layer and secondary motion');
  assert.ok(between.instanceTransform.x>300,'pose readback includes the weighted transform layer using its cubic Bézier easing');
  const ikResult = await call('studio_solve_character_ik', {name:'episode.rimanim',sceneId:'scene-1',instanceId:added.instance.id,expectedSha256:saved.sha256,frame:13,rootBoneId:'root',childBoneId:'lower',rootPosition:{x:0,y:0},target:{x:40,y:40},bendDirection:1});
  assert.equal(ikResult.reachable,true);
  assert.ok(ikResult.error<.01);
  saved=ikResult;
  const footPlant = await call('studio_solve_foot_plant',{name:'episode.rimanim',sceneId:'scene-1',instanceId:added.instance.id,expectedSha256:saved.sha256,frame:14,rootBoneId:'root',childBoneId:'lower',footBoneId:'foot',rootPosition:{x:0,y:0},target:{x:50,y:40},bendDirection:1});
  assert.equal(footPlant.reachable,true);
  assert.ok(footPlant.error<.01);
  saved=footPlant;
  saved = await call('studio_batch_edit_character_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, expectedSha256: saved.sha256, track: 'pose', operation: 'copy', fromFrame: 12, toFrame: 12, targetFrame: 20 });
  assert.equal(saved.trackResults.pose.inserted, 1);
  saved = await call('studio_batch_edit_character_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, expectedSha256: saved.sha256, track: 'pose', operation: 'shift', fromFrame: 20, toFrame: 20, offsetFrames: 1 });
  assert.equal(saved.trackResults.pose.keys.find(key => key.frame === 21).frame, 21);
  saved = await call('studio_batch_edit_character_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, expectedSha256: saved.sha256, track: 'pose', operation: 'scale', fromFrame: 12, toFrame: 18, scaleFactor: 2 });
  assert.ok(saved.trackResults.pose.keys.some(key => key.frame === 24));
  saved = await call('studio_batch_edit_character_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, expectedSha256: saved.sha256, track: 'pose', operation: 'delete', fromFrame: 21, toFrame: 21 });
  assert.equal(saved.trackResults.pose.deleted, 1);
  await fail('studio_batch_edit_character_timeline', { name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id, expectedSha256: saved.sha256, track: 'pose', operation: 'shift', fromFrame: 1, toFrame: 3, offsetFrames: 1 }, /No keyframes exist/);
  saved = await call('studio_set_character_lock', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: saved.sha256,
    expectedLocked: false, locked: true,
  });
  await fail('studio_update_character_dna', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: saved.sha256,
    character: { ...character, name: 'Tampered', locked: true },
  }, /locked/);
  const lockedMeshRead = await call('studio_read_character_mesh', { name: 'episode.rimanim', characterId: character.id });
  assert.equal(lockedMeshRead.locked, true);
  assert.equal(lockedMeshRead.counts.vertices, 0);
  await fail('studio_update_character_mesh', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: saved.sha256,
    expectedCharacterRevision: 1, mesh: { vertices: [], polygons: [] },
  }, /locked/);
  const unlockedDna = await call('studio_set_character_lock', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: saved.sha256,
    expectedLocked: true, locked: false,
  });
  assert.equal(unlockedDna.locked, false, 'explicit lock operation may unlock without altering DNA');
  const mesh = {
    vertices: [
      { id: 'v1', x: 0, y: 0, weights: { root: 1 } },
      { id: 'v2', x: 100, y: 0, weights: { root: 1 } },
      { id: 'v3', x: 50, y: 100, weights: { root: 1 } },
    ],
    polygons: [{ id: 'p1', vertexIds: ['v1','v2','v3'], fill: '#202020', stroke: '#000000', strokeWidth: 1, layer: 0 }],
  };
  const meshSaved = await call('studio_update_character_mesh', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: unlockedDna.sha256,
    expectedCharacterRevision: 1, mesh,
  });
  assert.equal(meshSaved.characterRevision, 2);
  assert.deepEqual(meshSaved.counts, { vertices: 3, polygons: 1, polygonReferences: 3 });
  const meshRead = await call('studio_read_character_mesh', { name: 'episode.rimanim', characterId: character.id });
  assert.deepEqual(meshRead.mesh, mesh);
  assert.deepEqual(meshRead.skeleton.bones.map(bone => bone.id), ['root','lower','foot']);
  await fail('studio_update_character_mesh', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: meshSaved.sha256,
    expectedCharacterRevision: 1, mesh,
  }, /Character revision conflict/);
  await fail('studio_update_character_mesh', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: meshSaved.sha256,
    expectedCharacterRevision: 2,
    mesh: { vertices: [{ id: 'bad', x: 0, y: 0, weights: { missingBone: 1 } }], polygons: [] },
  }, /Unknown skin influence bone/);
  const revisedDna = await call('studio_update_character_dna', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: meshSaved.sha256,
    character: { ...character, mesh, name: 'Кот — revised' },
  });
  assert.equal(revisedDna.character.revision, 3, 'DNA revisions increase monotonically across mesh and DNA edits');
  const lockedAgain = await call('studio_set_character_lock', {
    name: 'episode.rimanim', characterId: character.id, expectedSha256: revisedDna.sha256,
    expectedLocked: false, locked: true,
  });
  const lockedPose = await call('studio_upsert_character_pose_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id,
    expectedSha256: lockedAgain.sha256, frame: 18, pose: { root: -30 },
  });
  assert.equal(lockedPose.keyframe.pose.root, -30, 'design lock must not block animation');
  await fail('studio_upsert_character_pose_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id,
    expectedSha256: lockedPose.sha256, frame: 20, pose: { root: 120 },
  }, /configured rotation limits/);
  const transform = await call('studio_upsert_character_transform_keyframe', {
    name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id,
    expectedSha256: lockedPose.sha256, frame: 18, x: 500, y: 250, rotation: 15, scaleX: 1, scaleY: 1,
  });
  const clip = {
    id: 'walk-cycle', name: 'Walk cycle', description: 'Small deterministic transform clip',
    durationFrames: 24, loopable: false,
    transformKeyframes: [
      { id: 'walk-1', frame: 1, dx: 0, dy: 0, rotation: 0, scaleX: 1, scaleY: 1 },
      { id: 'walk-24', frame: 24, dx: 60, dy: 0, rotation: 0, scaleX: 1, scaleY: 1 },
    ],
    poseKeyframes: [],
  };
  const clipSaved = await call('studio_save_motion_clip', {
    name: 'episode.rimanim', expectedSha256: transform.sha256, clip,
  });
  assert.equal(clipSaved.clip.id, clip.id);
  const clips = await call('studio_list_motion_clips', { name: 'episode.rimanim' });
  assert.equal(clips.length, 1);
  assert.equal(clips[0].transformKeyframeCount, 2);
  const appliedClip = await call('studio_apply_motion_clip', {
    name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id,
    clipId: clip.id, expectedSha256: clipSaved.sha256, startFrame: 1, replaceExisting: true,
  });
  assert.equal(appliedClip.loopCount, 1);
  const deletedClip = await call('studio_delete_motion_clip', {
    name: 'episode.rimanim', clipId: clip.id, expectedSha256: appliedClip.sha256,
  });
  assert.equal(deletedClip.deletedClipId, clip.id);
  assert.equal((await call('studio_list_motion_clips', { name: 'episode.rimanim' })).length, 0);
  const removed = await call('studio_remove_character_instance', {
    name: 'episode.rimanim', sceneId: 'scene-1', instanceId: added.instance.id,
    expectedSha256: deletedClip.sha256,
  });
  assert.equal(removed.removedInstanceId, added.instance.id);
  read = await call('studio_read_project', { name: 'episode.rimanim' });
  assert.equal(read.project.characters.find(item => item.id === character.id)?.locked, true);
  assert.equal(read.project.scenes[0].characters.length, 0);
  assert.ok(read.project.characters.some(item => item.id === character.id));
  const revisions = await call('studio_list_project_revisions', { name: 'episode.rimanim' });
  assert.ok(revisions.length >= 5);

  await fail('studio_write_project', { name: '../escape.rimanim', project: validProject() }, /Invalid project name/);
  const otherUser = new MemorySupabase(state, 'user-22222222-2222-4222-8222-222222222222');
  const otherList = await handleMcpMessage(otherUser, otherUser.userId, request('tools/call', { name: 'studio_list_projects', arguments: {} }));
  assert.equal(JSON.parse(otherList.result.content[0].text).length, 0, 'project listing is scoped to the authenticated user');
});


test('remote MCP refuses to enqueue an empty scene even when preflight is bypassed', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-33333333-3333-4333-8333-333333333333';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text);
    return JSON.parse(response.result.content[0].text);
  };
  const fail = async (name, args = {}, pattern) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, true);
    if (pattern) assert.match(response.result.content[0].text, pattern);
  };
  const project = validProject();
  project.id = 'empty-render-project';
  const saved = await call('studio_write_project', { name: 'empty-scene.rimanim', project });
  const preflight = await call('studio_validate_video_export', { name: 'empty-scene.rimanim', sceneId: 'scene-1' });
  assert.equal(preflight.ready, false);
  assert.match(preflight.blockers.join(' '), /Scene is empty/);
  await fail('studio_enqueue_scene_render', {
    name: 'empty-scene.rimanim', sceneId: 'scene-1', expectedSha256: saved.sha256, idempotencyKey: 'empty-scene',
  }, /Scene is empty/);
  assert.equal(state.renderJobs.length, 0, 'empty projects must never enter the render queue');
});

test('remote MCP validates nested JSON Schema constraints before dispatch', () => {
  const tool = MCP_TOOLS.find(item => item.name === 'studio_create_drawing_object');
  assert.ok(tool);
  const base = {
    name: 'scene.rimanim', sceneId: 'scene-1', layerId: 'layer-1',
    expectedSha256: 'a'.repeat(64), kind: 'path', x: 0, y: 0, width: 100, height: 100,
    points: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
  };
  assert.doesNotThrow(() => validateArgs(tool, base));
  assert.throws(() => validateArgs(tool, { ...base, width: -1 }), /below the minimum/);
  assert.throws(() => validateArgs(tool, { ...base, expectedSha256: 'bad' }), /required format/);
  assert.throws(() => validateArgs(tool, { ...base, points: [{ x: 0, y: 0 }] }), /minimum items/);
  assert.throws(() => validateArgs(tool, { ...base, points: [{ x: 0, y: 0 }, { x: 1, y: 1, extra: true }] }), /Unknown argument/);
  assert.throws(() => validateArgs(tool, { ...base, points: [{ x: '0', y: 0 }, { x: 1, y: 1 }] }), /finite number/);
  assert.throws(() => validateArgs(tool, { ...base, unexpected: true }), /Unknown argument/);
});

test('remote MCP initialization negotiates a supported protocol version instead of echoing unsupported client versions', async () => {
  const client = {};
  const request = protocolVersion => ({
    jsonrpc: '2.0',
    id: 'initialize-version',
    method: 'initialize',
    params: { protocolVersion },
  });

  const supported = await handleMcpMessage(client, 'user-protocol-test', request('2025-03-26'));
  assert.equal(supported.result.protocolVersion, '2025-03-26');

  const unsupported = await handleMcpMessage(client, 'user-protocol-test', request('2024-11-05'));
  assert.equal(unsupported.result.protocolVersion, '2025-03-26');
  assert.equal(unsupported.id, 'initialize-version');

  const missing = await handleMcpMessage(client, 'user-protocol-test', {
    jsonrpc: '2.0', id: 2, method: 'initialize', params: {},
  });
  assert.equal(missing.result.protocolVersion, '2025-03-26');
});


test('remote MCP raster cel tools support RGBA authoring, visual readback and pixel diff', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-22222222-2222-4222-8222-222222222222';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client,userId,request(name,args));
    assert.equal(response.result?.isError,false,response.result?.content?.[0]?.text ?? 'remote raster tool failed');
    const textBlock=response.result.content.find(item=>item.type==='text');
    const value=textBlock?JSON.parse(textBlock.text):{};
    value._hasImage=response.result.content.some(item=>item.type==='image');
    value._imageCount=response.result.content.filter(item=>item.type==='image').length;
    return value;
  };
  const fail = async (name,args,pattern) => {
    const response=await handleMcpMessage(client,userId,request(name,args));
    assert.equal(response.result?.isError,true);
    if(pattern)assert.match(response.result.content[0].text,pattern);
  };
  const project=validProject();project.settings.width=16;project.settings.height=16;
  const created=await call('studio_write_project',{name:'raster-edge.rimanim',project});
  const layer=await call('studio_create_layer',{name:'raster-edge.rimanim',sceneId:'scene-1',layerName:'Raster Ink',expectedSha256:created.sha256});
  const cel=await call('studio_create_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,expectedSha256:layer.sha256,frame:2,width:16,height:16});
  assert.equal(cel.cel.frame,2);assert.equal(cel.cel.rgbaBytes,1024);
  const brush=await call('studio_brush_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id,expectedSha256:cel.sha256,points:[{x:4,y:4},{x:8,y:8}],size:3,color:[255,0,0,255]});
  const batch=await call('studio_batch_raster_strokes',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id,expectedSha256:brush.sha256,strokes:[{points:[{x:10,y:3},{x:12,y:3}],size:2,color:[0,255,0,255]},{points:[{x:3,y:10},{x:5,y:10}],size:2,color:[255,255,0,255]}]});
  await fail('studio_patch_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id,expectedSha256:cel.sha256,x:0,y:0,width:1,height:1,data:'AP8A/w=='},/Project changed since it was read/);
  const patch=await call('studio_patch_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id,expectedSha256:batch.sha256,x:0,y:0,width:1,height:1,data:'AP8A/w=='});
  const fill=await call('studio_fill_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id,expectedSha256:patch.sha256,x:15,y:15,color:[0,0,255,255]});
  const duplicate=await call('studio_duplicate_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,sourceFrame:2,targetFrame:3,expectedSha256:fill.sha256});assert.equal(duplicate.cel.frame,3);
  const read=await call('studio_read_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id});
  assert.equal(read.format,'rgba8');assert.equal(read.data.length,1368);
  const pngFrame=await call('studio_get_frame',{name:'raster-edge.rimanim',sceneId:'scene-1',frame:2});
  assert.equal(pngFrame._hasImage,true);assert.equal(pngFrame.width,16);assert.ok(pngFrame.pngSha256);assert.equal(pngFrame.rgbaBase64,undefined);
  const range=await call('studio_get_frames',{name:'raster-edge.rimanim',sceneId:'scene-1',fromFrame:1,toFrame:5,step:2});
  assert.equal(range._imageCount,3);assert.deepEqual(range.frames.map(item=>item.frame),[1,3,5]);
  const semanticDiff=await call('studio_diff_scene_frames',{name:'raster-edge.rimanim',sceneId:'scene-1',fromFrame:2,toFrame:3});
  assert.equal(semanticDiff.summary.rasterCelsModified,2);
  assert.equal(semanticDiff.changedRasterCels.length,2);
  await fail('studio_get_frames',{name:'raster-edge.rimanim',sceneId:'scene-1',fromFrame:1,toFrame:12},/8-frame limit/);
  const frame=await call('studio_render_frame_readback',{name:'raster-edge.rimanim',sceneId:'scene-1',frame:2,includeRgba:true});
  assert.equal(frame._hasImage,true);assert.equal(frame.width,16);assert.ok(frame.rgbaSha256);assert.ok(frame.rgbaBase64);
  const diff=await call('studio_pixel_diff',{width:16,height:16,expectedRgba:frame.rgbaBase64,actualRgba:frame.rgbaBase64});
  assert.equal(diff.exact,true);assert.equal(diff.mismatchPixels,0);
  const locked=await call('studio_update_layer',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,expectedSha256:duplicate.sha256,patch:{locked:true}});
  await fail('studio_brush_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id,expectedSha256:locked.sha256,points:[{x:1,y:1}],size:1,color:[255,255,255,255]},/locked/);
  const unlocked=await call('studio_update_layer',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,expectedSha256:locked.sha256,patch:{locked:false}});
  const deleted=await call('studio_delete_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:cel.cel.id,expectedSha256:unlocked.sha256});
  assert.equal(deleted.deletedCelId,cel.cel.id);
  const deletedCopy=await call('studio_delete_raster_cel',{name:'raster-edge.rimanim',sceneId:'scene-1',layerId:layer.layer.id,celId:duplicate.cel.id,expectedSha256:deleted.sha256});assert.equal(deletedCopy.deletedCelId,duplicate.cel.id);
});

test('remote MCP creates revision-guarded high-level character transform blocks', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-44444444-4444-4444-8444-444444444444';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text);
    return JSON.parse(response.result.content[0].text);
  };
  const fail = async (name, args = {}, pattern) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, true);
    if (pattern) assert.match(response.result.content[0].text, pattern);
  };
  const project = validProject();
  project.id = 'animate-transform-project';
  project.characters = [{ id: 'dna-1', name: 'Test Character', description: '', palette: ['#000000'], locked: true, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 }, appearance: { hair: '', eyes: '', clothing: '', accessories: [] } }];
  project.scenes[0].durationFrames = 48;
  project.scenes[0].characters = [{ id: 'instance-1', characterId: 'dna-1', name: 'Test Character', keyframes: [{ id: 'base-1', frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1 }] }];
  const created = await call('studio_write_project', { name: 'animate.rimanim', project });
  const tool = MCP_TOOLS.find(item => item.name === 'studio_animate_transform');
  assert.ok(tool);
  const args = { name: 'animate.rimanim', sceneId: 'scene-1', instanceId: 'instance-1', expectedSha256: created.sha256, startFrame: 10, durationFrames: 12, from: { x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1 }, to: { x: 300, y: 240, rotation: 45, scaleX: 1.2, scaleY: 1.2 }, easing: 'ease-in-out' };
  assert.doesNotThrow(() => validateArgs(tool, args));
  assert.throws(() => validateArgs(tool, { ...args, to: { ...args.to, extra: true } }), /Unknown argument/);
  const animated = await call('studio_animate_transform', args);
  assert.equal(animated.startFrame, 10);
  assert.equal(animated.endFrame, 22);
  assert.equal(animated.keyframes.length, 2);
  assert.equal(animated.keyframes[0].easing, 'ease-in-out');
  await fail('studio_animate_transform', { ...args, expectedSha256: animated.sha256 }, /already contains keyframes/);
  const replaced = await call('studio_animate_transform', { ...args, expectedSha256: animated.sha256, replaceExisting: true });
  assert.equal(replaced.replacedKeyframes, 2);
  const read = await call('studio_read_project', { name: 'animate.rimanim' });
  assert.deepEqual(read.project.scenes[0].characters[0].keyframes.map(key => key.frame), [1, 10, 22]);
});

test('remote MCP generates revision-guarded Catmull-Rom character path tracks', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-56565656-5656-4565-8565-565656565656';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => { const response = await handleMcpMessage(client, userId, request(name, args)); assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text); return JSON.parse(response.result.content[0].text); };
  const fail = async (name, args = {}, pattern) => { const response = await handleMcpMessage(client, userId, request(name, args)); assert.equal(response.result?.isError, true); if (pattern) assert.match(response.result.content[0].text, pattern); };
  const project = validProject();
  project.id = 'path-animation-project';
  project.characters = [{ id: 'dna-path', name: 'Path actor', description: '', palette: [], locked: true, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 }, appearance: { hair: '', eyes: '', clothing: '', accessories: [] } }];
  project.scenes[0].durationFrames = 48;
  project.scenes[0].characters = [{ id: 'instance-path', characterId: 'dna-path', name: 'Path actor',
    keyframes: [{ id: 'base-path', frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1 }] }];
  const created = await call('studio_write_project', { name: 'path.rimanim', project });
  const args = { name: 'path.rimanim', sceneId: 'scene-1', instanceId: 'instance-path', expectedSha256: created.sha256,
    startFrame: 10, durationFrames: 12, points: [{ x: 40, y: 80 }, { x: 100, y: 80 }, { x: 100, y: 140 }],
    sampleCount: 6, autoOrient: true, easing: 'ease-in-out' };
  const tool = MCP_TOOLS.find(item => item.name === 'studio_animate_path');
  assert.doesNotThrow(() => validateArgs(tool, args));
  const result = await call('studio_animate_path', args);
  assert.equal(result.interpolation, 'catmull-rom');
  assert.equal(result.keyframes.length, 7);
  assert.equal(result.keyframes[0].frame, 10);
  assert.equal(result.keyframes.at(-1).frame, 22);
  assert.ok(Math.abs(result.keyframes[0].rotation) < 1e-8);
  assert.ok(Math.abs(result.keyframes.at(-1).rotation - 90) < 1e-8);
  await fail('studio_animate_path', { ...args, expectedSha256: result.sha256 }, /already contains keyframes/);
  const read = await call('studio_read_project', { name: 'path.rimanim' });
  assert.equal(read.project.scenes[0].characters[0].keyframes.length, 8);
});

test('remote MCP creates a revision-guarded camera-follow track from character motion', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-55555555-5555-4555-8555-555555555555';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => { const response = await handleMcpMessage(client, userId, request(name, args)); assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text); return JSON.parse(response.result.content[0].text); };
  const fail = async (name, args = {}, pattern) => { const response = await handleMcpMessage(client, userId, request(name, args)); assert.equal(response.result?.isError, true); if (pattern) assert.match(response.result.content[0].text, pattern); };
  const project = validProject(); project.id = 'camera-follow-project';
  project.characters = [{ id: 'dna-1', name: 'Test Character', description: '', palette: ['#000000'], locked: true, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 }, appearance: { hair: '', eyes: '', clothing: '', accessories: [] } }];
  project.scenes[0].durationFrames = 48;
  project.scenes[0].characters = [{ id: 'instance-1', characterId: 'dna-1', name: 'Test Character', keyframes: [{ id: 'base-1', frame: 1, x: 10, y: 20, rotation: 0, scaleX: 1, scaleY: 1 }, { id: 'base-48', frame: 48, x: 480, y: 240, rotation: 0, scaleX: 1, scaleY: 1 }] }];
  const created = await call('studio_write_project', { name: 'camera.rimanim', project });
  const tool = MCP_TOOLS.find(item => item.name === 'studio_camera_follow'); assert.ok(tool);
  const args = { name: 'camera.rimanim', sceneId: 'scene-1', instanceId: 'instance-1', expectedSha256: created.sha256, startFrame: 10, endFrame: 22, zoom: 1.4, easing: 'ease-in-out' };
  assert.doesNotThrow(() => validateArgs(tool, args));
  const followed = await call('studio_camera_follow', args);
  assert.equal(followed.keyframes.length, 2); assert.equal(followed.keyframes[0].frame, 10); assert.equal(followed.keyframes[1].frame, 22); assert.equal(followed.keyframes[0].zoom, 1.4);
  await fail('studio_camera_follow', { ...args, expectedSha256: followed.sha256 }, /already contains keyframes/);
  const replaced = await call('studio_camera_follow', { ...args, expectedSha256: followed.sha256, replaceExisting: true }); assert.equal(replaced.replacedKeyframes, 2);
  const shotTool = MCP_TOOLS.find(item => item.name === 'studio_camera_shot'); assert.ok(shotTool);
  const shotArgs = { name: 'camera.rimanim', sceneId: 'scene-1', expectedSha256: replaced.sha256, startFrame: 10, endFrame: 22, targetInstanceIds: ['instance-1'], shotType: 'close', subjectRadius: 40, padding: 0.2, replaceExisting: true };
  assert.doesNotThrow(() => validateArgs(shotTool, shotArgs));
  const shot = await call('studio_camera_shot', shotArgs);
  assert.equal(shot.shotType, 'close'); assert.equal(shot.keyframes.length, 2); assert.equal(shot.startFraming.targetCount, 1);
  assert.ok(shot.endFraming.x > shot.startFraming.x, 'camera shot tracks the subject across the range');
  await fail('studio_camera_shot', { ...shotArgs, expectedSha256: shot.sha256, replaceExisting: false }, /already contains keyframes/);
  const shotListTool = MCP_TOOLS.find(item => item.name === 'studio_apply_shot_list'); assert.ok(shotListTool);
  const shotListArgs = { name: 'camera.rimanim', sceneId: 'scene-1', expectedSha256: shot.sha256, shots: [
    { startFrame: 1, endFrame: 8, targetInstanceIds: ['instance-1'], shotType: 'wide' },
    { startFrame: 37, endFrame: 48, targetInstanceIds: ['instance-1'], shotType: 'close' },
  ] };
  assert.doesNotThrow(() => validateArgs(shotListTool, shotListArgs));
  const shotList = await call('studio_apply_shot_list', shotListArgs);
  assert.equal(shotList.shotCount, 2);
  assert.deepEqual(shotList.shots.map(item => item.shotType), ['wide','close']);
  assert.deepEqual(shotList.shots.map(item => [item.startFrame,item.endFrame]), [[1,8],[37,48]]);
  await fail('studio_apply_shot_list', { ...shotListArgs, expectedSha256: shotList.sha256, shots: [
    { startFrame: 30, endFrame: 32, targetInstanceIds: ['instance-1'] },
    { startFrame: 32, endFrame: 34, targetInstanceIds: ['instance-1'] },
  ] }, /ordered and non-overlapping/);
  const moveTool = MCP_TOOLS.find(item => item.name === 'studio_camera_move'); assert.ok(moveTool);
  const moveArgs = { name: 'camera.rimanim', sceneId: 'scene-1', expectedSha256: shotList.sha256, startFrame: 24, endFrame: 36, moveType: 'orbit', amount: 45, focusX: 0, focusY: 0 };
  assert.doesNotThrow(() => validateArgs(moveTool, moveArgs));
  const moved = await call('studio_camera_move', moveArgs);
  assert.equal(moved.moveType, 'orbit'); assert.equal(moved.keyframes.length, 2);
  assert.ok(Math.abs(moved.to.rotation - (moved.from.rotation + 45)) < 1e-8);
  assert.ok(Math.hypot(moved.to.x - moved.from.x, moved.to.y - moved.from.y) > 1, 'orbit moves camera centre around its focus point');
  await fail('studio_camera_move', { ...moveArgs, expectedSha256: moved.sha256, replaceExisting: false }, /already contains keyframes/);
  const read = await call('studio_read_project', { name: 'camera.rimanim' }); assert.deepEqual(read.project.scenes[0].camera.keyframes.map(key => key.frame), [1, 8, 10, 22, 24, 36, 37, 48]);
});


test('remote MCP bootstraps a cloud-saved, immediately renderable 16-bone starter project', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-22222222-2222-4222-8222-222222222222';
  const client = new MemorySupabase(state, userId);
  const request = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text);
    return JSON.parse(response.result.content[0].text);
  };
  const fail = async (name, args, pattern) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, true);
    if (pattern) assert.match(response.result.content[0].text, pattern);
  };

  const created = await call('studio_create_starter_project', {
    name: 'starter-character.rimanim',
    projectTitle: 'Starter Character — Cloud',
    durationSeconds: 12,
  });
  assert.equal(created.starterTemplate, 'humanoid-16-bone-v1');
  assert.equal(created.boneCount, 16);
  assert.equal(created.transformKeyframeCount, 3);
  assert.equal(created.poseKeyframeCount, 3);
  assert.ok(created.sha256);
  assert.ok(created.revisionId);

  const read = await call('studio_read_project', { name: 'starter-character.rimanim' });
  assert.equal(read.project.name, 'Starter Character — Cloud');
  assert.equal(read.project.settings.width, 640);
  assert.equal(read.project.settings.height, 360);
  assert.equal(read.project.scenes[0].durationFrames, 288);
  assert.ok(read.project.characters[0].mesh.polygons.length >= 16, 'starter project must contain a renderable weighted humanoid mesh');
  const extended = await call('studio_set_scene_duration', { name: 'starter-character.rimanim', sceneId: created.sceneId, expectedSha256: read.sha256, durationFrames: 360 });
  assert.equal(extended.durationFrames, 360);
  assert.equal(extended.durationSeconds, 15);
  await fail('studio_set_scene_duration', { name: 'starter-character.rimanim', sceneId: created.sceneId, expectedSha256: extended.sha256, durationFrames: 100 }, /Project schema validation failed|scene duration|duration/i);
  const preset = await call('studio_apply_character_preset', { name: 'starter-character.rimanim', characterId: created.characterId, expectedSha256: extended.sha256, presetId: 'female-casual' });
  assert.equal(preset.presetId, 'female-casual');
  assert.ok(preset.mesh.vertices > 0 && preset.mesh.polygons >= 16);
  const presetRead = await call('studio_read_project', { name: 'starter-character.rimanim' });
  assert.equal(presetRead.project.characters[0].appearance.hair, 'Длинные');
  assert.ok(presetRead.project.characters[0].mesh.polygons.some(polygon => polygon.id === 'mesh-hair-back'));
  assert.equal(read.project.characters[0].skeleton.bones.length, 16);
  assert.equal(read.project.scenes[0].characters.length, 1);
  assert.equal(read.project.scenes[0].characters[0].secondaryMotion[0].type, 'breathing');

  const rig = await call('studio_read_character_rig', {
    name: 'starter-character.rimanim', characterId: created.characterId,
  });
  assert.equal(rig.bones.length, 16);
  assert.equal(rig.rootBoneId, 'pelvis');
  assert.equal(rig.hierarchy[0].name, 'Таз');
  assert.equal(rig.instance, null, 'DNA-only readback must not invent a scene instance');
  const posedRig = await call('studio_read_character_rig', {
    name: 'starter-character.rimanim', characterId: created.characterId,
    sceneId: created.sceneId, instanceId: created.instanceId, frame: 24,
  });
  assert.equal(posedRig.instance.frame, 24);
  assert.ok(posedRig.currentPose);
  assert.equal(posedRig.bones.length, 16);
  assert.equal(posedRig.worldSpace.currentBones.pelvis.start.x, posedRig.instance.transform.x);
  assert.ok(posedRig.bones.every(bone => Number.isFinite(bone.currentWorld.end.x) && bone.length >= 0));
  await fail('studio_read_character_rig', {
    name: 'starter-character.rimanim', characterId: created.characterId, sceneId: created.sceneId,
  }, /must be supplied together/);
  await fail('studio_read_character_rig', {
    name: 'starter-character.rimanim', characterId: created.characterId,
    sceneId: created.sceneId, instanceId: created.instanceId, frame: 9999,
  }, /inside the scene duration/);

  const timeline = await call('studio_read_character_timeline', {
    name: 'starter-character.rimanim', sceneId: created.sceneId, instanceId: created.instanceId,
  });
  assert.equal(timeline.transformKeyframes.length, 3);
  assert.equal(timeline.poseKeyframes.length, 3);
  assert.equal(timeline.secondaryMotion.length, 1);

  const preview = await handleMcpMessage(client, userId, request('studio_get_frames', {
    name: 'starter-character.rimanim', sceneId: created.sceneId, fromFrame: 1, toFrame: 360, step: 359,
  }));
  assert.equal(preview.result?.isError, false, preview.result?.content?.at(-1)?.text);
  assert.equal(preview.result.content[0].type, 'image', 'starter project must render to native PNG images');
  const previewMetadata = JSON.parse(preview.result.content.at(-1).text);
  assert.equal(previewMetadata.frames.length, 2);
  assert.ok(previewMetadata.frames.every(frame => frame.width === 640 && frame.height === 360 && /^[0-9a-f]{64}$/.test(frame.pngSha256)));

  const projects = await call('studio_list_projects', {});
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, 'starter-character.rimanim');

  const eightSecondStarter = await call('studio_create_starter_project', { name: 'starter-8s.rimanim', durationSeconds: 8 });
  assert.equal(eightSecondStarter.sceneDurationFrames, 192);
  const twentySecondStarter = await call('studio_create_starter_project', { name: 'starter-20s.rimanim', durationSeconds: 20 });
  assert.equal(twentySecondStarter.sceneDurationFrames, 480);
  const locked = await call('studio_set_character_lock', { name: 'starter-character.rimanim', characterId: created.characterId, expectedSha256: preset.sha256, expectedLocked: false, locked: true });
  await fail('studio_apply_character_preset', { name: 'starter-character.rimanim', characterId: created.characterId, expectedSha256: locked.sha256, presetId: 'male-casual' }, /locked/);

  const duplicate = await handleMcpMessage(client, userId, request('studio_create_starter_project', {
    name: 'starter-character.rimanim',
  }));
  assert.equal(duplicate.result?.isError, true);
  assert.match(duplicate.result.content[0].text, /Project changed since it was read/);
});


test('remote MCP authors transcript-guided visemes and server frame readback renders them', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.at(-1)?.text ?? name + ' failed');
    return JSON.parse(response.result.content[0].text);
  };
  const created = await call('studio_create_starter_project', { name: 'lipsync.rimanim', projectTitle: 'Lip-sync regression' });
  assert.equal(created.boneCount, 16);
  const frameHash = async frame => {
    const response = await handleMcpMessage(client, userId, request('studio_get_frames', {
      name: 'lipsync.rimanim', sceneId: created.sceneId, fromFrame: frame, toFrame: frame, step: 1,
    }));
    assert.equal(response.result?.isError, false, response.result?.content?.at(-1)?.text);
    assert.equal(response.result.content[0].type, 'image');
    return JSON.parse(response.result.content.at(-1).text).frames[0].pngSha256;
  };
  const before = await frameHash(24);
  const sampleRate = 22050, sampleCount = sampleRate / 2;
  const wav = Buffer.alloc(44 + sampleCount * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(sampleCount * 2, 40);
  for (let i = 0; i < sampleCount * 0.65; i += 1) wav.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * 440 * i / sampleRate)), 44 + i * 2);

  const estimated = await call('studio_audio_align_lipsync_from_transcript', {
    name: 'lipsync.rimanim', sceneId: created.sceneId, expectedSha256: created.sha256,
    instanceId: created.instanceId, transcript: 'Привет, мир!', wavBase64: wav.toString('base64'), startFrame: 1,
  });
  assert.equal(estimated.alignment.method, 'transcript-guided-energy-assisted-estimate');
  assert.equal(estimated.alignment.phonemeRecognition, false);
  assert.ok(estimated.keyframeCount > 0);
  const readEstimated = await call('studio_audio_read_lipsync', {
    name: 'lipsync.rimanim', sceneId: created.sceneId, instanceId: created.instanceId,
  });
  assert.equal(readEstimated.keyframeCount, estimated.keyframeCount);

  const authored = await call('studio_audio_set_lipsync', {
    name: 'lipsync.rimanim', sceneId: created.sceneId, expectedSha256: estimated.sha256,
    instanceId: created.instanceId, visemes: [{ frame: 24, viseme: 'tongue' }, { frame: 25, viseme: 'rest' }],
  });
  assert.equal(authored.keyframeCount, 2);
  const timeline = await call('studio_read_character_timeline', {
    name: 'lipsync.rimanim', sceneId: created.sceneId, instanceId: created.instanceId,
  });
  assert.equal(timeline.mouthKeyCount, 2);
  assert.equal(timeline.mouthKeyframes[0].viseme, 'tongue');
  const after = await frameHash(24);
  assert.notEqual(after, before, 'server frame readback must visibly change when the viseme changes');
  const cleared = await call('studio_audio_set_lipsync', {
    name: 'lipsync.rimanim', sceneId: created.sceneId, expectedSha256: authored.sha256,
    instanceId: created.instanceId, visemes: [],
  });
  assert.equal(cleared.cleared, true);
  const neutralFaceFrame = await frameHash(24);
  const faceAuthored = await call('studio_set_character_face_keyframes', {
    name: 'lipsync.rimanim', sceneId: created.sceneId, expectedSha256: cleared.sha256,
    instanceId: created.instanceId,
    keyframes: [{ id: 'face-performance-24', frame: 24, eyeOpenLeft: 0.15, eyeOpenRight: 0.2, gazeX: 0.65, gazeY: -0.25, browLeft: 0.45, browRight: 0.3, jawOpen: 0.55, smile: 0.7 }],
  });
  assert.equal(faceAuthored.faceKeyCount, 1);
  const faceTimeline = await call('studio_read_character_timeline', {
    name: 'lipsync.rimanim', sceneId: created.sceneId, instanceId: created.instanceId,
  });
  assert.equal(faceTimeline.faceKeyCount, 1);
  assert.equal(faceTimeline.faceKeyframes[0].smile, 0.7);
  const expressiveFaceFrame = await frameHash(24);
  assert.notEqual(expressiveFaceFrame, neutralFaceFrame, 'remote frame readback must visibly change when facial performance controls change');
});


test('remote MCP voiceover and mixer tools complete an optimistic-concurrency audio workflow', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text ?? name + ' failed');
    return JSON.parse(response.result.content[0].text);
  };
  const fail = async (name, args = {}, pattern) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, true);
    if (pattern) assert.match(response.result.content[0].text, pattern);
  };
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0, 'ascii'); wav.writeUInt32LE(38, 4); wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(22050, 24); wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(2, 40); wav.writeInt16LE(12000, 44);
  const project = validProject();
  project.id = 'audio-mcp-project';
  project.scenes[0].durationFrames = 48;
  const created = await call('studio_write_project', { name: 'audio-mcp.rimanim', project });
  const track = await call('studio_audio_create_track', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: created.sha256, trackName: 'Dialogue',
  });
  const updatedTrack = await call('studio_audio_update_track', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: track.sha256,
    trackId: track.track.id, patch: { effects: { lowDb: 2, midHz: 2400 } },
  });
  assert.equal(updatedTrack.track.effects.lowDb, 2);
  assert.equal(updatedTrack.track.effects.midHz, 2400);
  const attached = await call('studio_audio_attach_voiceover', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: updatedTrack.sha256,
    assetName: 'Dialogue line 1', text: 'Здравствуйте. Это тестовая реплика.', voiceId: 'ru_RU-irina-medium', wavBase64: wav.toString('base64'),
    startFrame: 3, trackId: track.track.id,
  });
  assert.equal(attached.clip.startFrame, 3);
  assert.equal(attached.clip.durationFrames, 1);
  assert.equal(attached.asset.mimeType, 'audio/wav');
  assert.equal(attached.voiceId, 'ru_RU-irina-medium');
  const timeline = await call('studio_audio_read_timeline', { name: 'audio-mcp.rimanim', sceneId: 'scene-1' });
  assert.equal(timeline.clipCount, 1);
  assert.equal(timeline.clips[0].trackId, track.track.id);
  assert.equal(timeline.tracks[0].effects.lowDb, 2);
  const preflight = await call('studio_validate_video_export', { name: 'audio-mcp.rimanim', sceneId: 'scene-1' });
  assert.equal(preflight.content.activeAudioClips, 1);
  assert.equal(preflight.content.audioTracks, 1);
  assert.equal(preflight.content.audioMixDurationSeconds, 0.125);
  const moved = await call('studio_audio_update_clip', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: timeline.projectSha256,
    clipId: attached.clip.id, patch: { startFrame: 8, gain: 0.75 },
  });
  assert.equal(moved.clip.startFrame, 8);
  const batch = await call('studio_audio_batch_update_clips', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: moved.sha256,
    updates: [{ clipId: attached.clip.id, patch: { pan: -0.25 } }],
  });
  assert.equal(batch.updatedClips[0].pan, -0.25);
  await fail('studio_audio_update_track', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: batch.sha256,
    trackId: track.track.id, patch: { ownerId: 'not-allowed' },
  }, /unsupported fields/);
  const removedTrack = await call('studio_audio_delete_track', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: batch.sha256, trackId: track.track.id,
  });
  assert.deepEqual(removedTrack.detachedClipIds, [attached.clip.id]);
  const detached = await call('studio_audio_read_timeline', { name: 'audio-mcp.rimanim', sceneId: 'scene-1' });
  assert.equal(detached.clips[0].trackId, undefined);
  const removedClip = await call('studio_audio_delete_clip', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: detached.projectSha256, clipId: attached.clip.id,
  });
  assert.equal(removedClip.deletedClipId, attached.clip.id);
  const externalWav = Buffer.from(wav);
  externalWav.writeInt16LE(-9000, 44); // distinct content hash: exercise external metadata, not asset deduplication
  const externalVoice = await call('studio_audio_attach_voiceover', {
    name: 'audio-mcp.rimanim', sceneId: 'scene-1', expectedSha256: removedClip.sha256,
    assetName: 'External voice line', text: 'External provider test.', wavBase64: externalWav.toString('base64'),
    startFrame: 12,
  });
  assert.equal(externalVoice.voiceId, null);
  assert.match(externalVoice.asset.description, /^external voice:/);
  assert.ok(externalVoice.asset.tags.includes('external'));
  assert.equal(externalVoice.asset.tags.includes('piper'), false);
  const status = await call('studio_audio_voiceover_status');
  assert.equal(status.engine, 'Piper VITS + ONNX Runtime Web');
  assert.equal(status.voices.length, 4);
  assert.equal(status.mcpCanSynthesize, false);
  assert.equal(status.mcpCanImportGeneratedWav, true);
  for (const name of ['studio_audio_voiceover_status','studio_audio_read_timeline','studio_audio_create_track','studio_audio_update_track','studio_audio_delete_track','studio_audio_create_clip','studio_audio_update_clip','studio_audio_delete_clip','studio_audio_batch_update_clips','studio_audio_attach_voiceover']) {
    assert.ok(MCP_TOOLS.some(tool => tool.name === name), 'missing remote MCP tool ' + name);
  }
});


test('remote MCP creates a dialogue block with WAV, inferred duration and clip-linked visemes in one revision', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-58585858-5858-4858-8858-585858585858';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text ?? name + ' failed');
    return JSON.parse(response.result.content[0].text);
  };
  const wav = Buffer.alloc(44 + 22050);
  wav.write('RIFF', 0, 'ascii'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(22050, 24); wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(22050, 40);
  for (let offset = 44; offset < wav.length; offset += 2) wav.writeInt16LE(9000, offset);
  const project = validProject();
  project.id = 'dialogue-block-project';
  project.scenes[0].durationFrames = 48;
  project.characters = [{
    id: 'dialogue-dna', name: 'Speaker', description: '', palette: [], locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: { rootBoneId: 'head', bones: [{ id: 'head', name: 'Head', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -30, maxRotation: 30 }] },
  }];
  project.scenes[0].characters = [{ id: 'dialogue-instance', characterId: 'dialogue-dna', name: 'Speaker', keyframes: [] }];
  project.scenes[0].audioTracks = [{ id: 'voice-bus', name: 'Dialogue', gain: 1, pan: 0, muted: false, solo: false }];
  const created = await call('studio_write_project', { name: 'dialogue-block.rimanim', project });
  const tool = MCP_TOOLS.find(item => item.name === 'studio_audio_create_dialogue_block');
  assert.ok(tool);
  assert.equal(requiredScopeForTool('studio_audio_create_dialogue_block'), 'studio:write');
  const result = await call('studio_audio_create_dialogue_block', {
    name: 'dialogue-block.rimanim', sceneId: 'scene-1', expectedSha256: created.sha256,
    text: 'Привет, мир! Как дела?', voiceId: 'ru_RU-irina-medium', wavBase64: wav.toString('base64'),
    startFrame: 5, trackId: 'voice-bus', instanceId: 'dialogue-instance', autoLipSync: true,
  });
  assert.equal(result.clip.startFrame, 5);
  assert.equal(result.durationFrames, 12);
  assert.equal(result.clip.durationFrames, 12);
  assert.equal(result.voiceId, 'ru_RU-irina-medium');
  assert.equal(result.asset.mimeType, 'audio/wav');
  assert.ok(result.lipSync.keyframeCount > 0);
  assert.ok(result.lipSync.visemeKeyframes.every(key => key.audioClipId === result.clip.id));
  const projectRead = await call('studio_read_project', { name: 'dialogue-block.rimanim' });
  assert.equal(projectRead.project.scenes[0].audioClips.length, 1);
  assert.equal(projectRead.project.scenes[0].characters[0].mouthKeyframes.length, result.lipSync.keyframeCount);
});

test('remote MCP generates dialogue ducking automation with explicit replacement protection', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-56565656-5656-4656-8656-565656565656';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text ?? name + ' failed');
    return JSON.parse(response.result.content[0].text);
  };
  const fail = async (name, args = {}, pattern) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, true);
    if (pattern) assert.match(response.result.content[0].text, pattern);
  };
  const project = validProject();
  project.id = 'dialogue-ducking-project';
  project.scenes[0].durationFrames = 100;
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0, 'ascii'); wav.writeUInt32LE(38, 4); wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(22050, 24); wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(2, 40); wav.writeInt16LE(9000, 44);
  const audioAsset = {
    id: 'ducking-audio-asset', name: 'Dialogue and music', category: 'audio', mimeType: 'audio/wav', extension: 'wav',
    bytes: wav.length, sha256: createHash('sha256').update(wav).digest('hex'),
    dataBase64: wav.toString('base64'), description: '', tags: [], createdAt: new Date().toISOString(),
  };
  project.assets = [audioAsset];
  project.scenes[0].assetIds = [audioAsset.id];
  project.scenes[0].audioTracks = [
    { id: 'voice-bus', name: 'Dialogue', gain: 1, pan: 0, muted: false, solo: false },
    { id: 'music-bus', name: 'Music', gain: 0.8, pan: 0, muted: false, solo: false },
  ];
  project.scenes[0].audioClips = [
    { id: 'dialogue-1', assetId: audioAsset.id, startFrame: 10, durationFrames: 20, gain: 1, trackId: 'voice-bus' },
    { id: 'dialogue-2', assetId: audioAsset.id, startFrame: 25, durationFrames: 20, gain: 1, trackId: 'voice-bus' },
    { id: 'music-bed', assetId: audioAsset.id, startFrame: 1, durationFrames: 100, gain: 1, trackId: 'music-bus' },
  ];
  const created = await call('studio_write_project', { name: 'dialogue-ducking.rimanim', project });
  const tool = MCP_TOOLS.find(item => item.name === 'studio_audio_generate_ducking');
  assert.ok(tool);
  assert.equal(requiredScopeForTool('studio_audio_generate_ducking'), 'studio:write');
  const args = { name: 'dialogue-ducking.rimanim', sceneId: 'scene-1', expectedSha256: created.sha256,
    voiceTrackId: 'voice-bus', targetTrackId: 'music-bus', duckDb: -15, attackFrames: 3, releaseFrames: 6 };
  const result = await call('studio_audio_generate_ducking', args);
  assert.equal(result.mergedSpeechRegions, 1);
  assert.equal(result.gainAutomation.length, 4);
  assert.equal(result.gainAutomation[0].frame, 10);
  assert.equal(result.gainAutomation.at(-1).frame, 45);
  await fail('studio_audio_generate_ducking', { ...args, expectedSha256: result.sha256 }, /replaceExisting=true/);
  const replaced = await call('studio_audio_generate_ducking', { ...args, expectedSha256: result.sha256, replaceExisting: true });
  assert.equal(replaced.replacedExistingAutomation, true);
  const status = await call('studio_audio_voiceover_status');
  assert.equal(status.mcpCanGenerateDucking, true);
});

test('remote MCP authors bounded procedural character cycles with pose and transform tracks', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-67676767-6767-4676-8676-676767676767';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => { const response = await handleMcpMessage(client, userId, request(name, args)); assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text); return JSON.parse(response.result.content[0].text); };
  const fail = async (name, args = {}, pattern) => { const response = await handleMcpMessage(client, userId, request(name, args)); assert.equal(response.result?.isError, true); if (pattern) assert.match(response.result.content[0].text, pattern); };
  const project = validProject();
  project.id = 'procedural-cycle-project';
  project.scenes[0].durationFrames = 48;
  project.characters = [{ id: 'dna-cycle', name: 'Cycle actor', description: '', palette: [], locked: true, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 }, appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: { rootBoneId: 'root', bones: [{ id: 'root', name: 'Root', parentId: null, length: 10, restAngle: 0, rotation: 0, minRotation: -45, maxRotation: 45 }] } }];
  project.scenes[0].characters = [{ id: 'instance-cycle', characterId: 'dna-cycle', name: 'Cycle actor',
    keyframes: [{ id: 'base-cycle', frame: 1, x: 100, y: 200, rotation: 0, scaleX: 1, scaleY: 1 }],
    poseKeyframes: [{ id: 'pose-cycle', frame: 1, pose: { root: 0 } }] }];
  const created = await call('studio_write_project', { name: 'cycle.rimanim', project });
  const args = { name: 'cycle.rimanim', sceneId: 'scene-1', instanceId: 'instance-cycle', expectedSha256: created.sha256,
    startFrame: 5, durationFrames: 24, cycleType: 'walk', speed: 1, stride: 40, bodyBob: 4,
    armSwing: 20, kneeBend: 30, sampleCount: 12, boneIds: { leftHip: 'root' } };
  const tool = MCP_TOOLS.find(item => item.name === 'studio_generate_character_cycle');
  assert.ok(tool); assert.doesNotThrow(() => validateArgs(tool, args));
  const result = await call('studio_generate_character_cycle', args);
  assert.equal(result.keyframes.length, 13); assert.equal(result.poseKeyframes.length, 13);
  assert.equal(result.keyframes[0].frame, 5); assert.equal(result.keyframes.at(-1).frame, 29);
  await fail('studio_generate_character_cycle', { ...args, expectedSha256: result.sha256 }, /already contains/);
});


test('remote MCP scene quality review renders bounded samples and binds report to the owned project revision', async () => {
  const state = { heads: new Map(), revisions: new Map(), objects: new Map(), renderJobs: [], sequence: 0 };
  const userId = 'user-44444444-4444-4444-8444-444444444444';
  const client = new MemorySupabase(state, userId);
  const request = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const call = async (name, args = {}) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text);
    return JSON.parse(response.result.content[0].text);
  };
  const fail = async (name, args = {}, pattern) => {
    const response = await handleMcpMessage(client, userId, request(name, args));
    assert.equal(response.result?.isError, true);
    if (pattern) assert.match(response.result.content[0].text, pattern);
  };
  const project = validProject();
  project.id = 'scene-review-project';
  project.settings = { width: 64, height: 64, fps: 24 };
  const saved = await call('studio_write_project', { name: 'review-pack.rimanim', project });
  const report = await call('studio_analyze_scene_quality', { name: 'review-pack.rimanim', sceneId: 'scene-1', sampleCount: 2 });
  const marked = await call('studio_review_pack', { name: 'review-pack.rimanim', sceneId: 'scene-1', markers: [3, 20] });
  assert.deepEqual(marked.sampleFrames, [3, 20]);
  assert.equal(marked.sampleStrategy, 'explicit-review-markers');
  assert.ok(marked.samples.every(sample => sample.reasons.includes('explicit-review-marker')));
  await fail('studio_review_pack', { name: 'review-pack.rimanim', sceneId: 'scene-1', markers: [3, 25] }, /inside the scene duration/);
  const repair = await call('studio_quality_repair_plan', { reportJson: JSON.stringify(report), sceneRevision: saved.sha256 });
  assert.equal(repair.sceneRevision, saved.sha256);
  await fail('studio_quality_repair_plan', { reportJson: JSON.stringify(report), sceneRevision: 'f'.repeat(64) }, /revision does not match/);
  assert.equal(report.sceneId, 'scene-1');
  assert.equal(report.sceneRevision, saved.sha256);
  assert.deepEqual(report.sampleFrames, [1, 24]);
  assert.equal(report.frameCount, 2);
  assert.equal(report.analysis, 'sampled-rendered-frames-animation-graph-and-rig-stability');
  assert.equal(report.rigStability.sampleFrames.length, 2);
  await fail('studio_analyze_scene_quality', { name: 'review-pack.rimanim', sceneId: 'scene-1', sampleCount: 17 }, /sampleCount/);
  await fail('studio_analyze_scene_quality', { name: 'review-pack.rimanim', sceneId: 'missing-scene' }, /Scene not found/);
});


test('local and remote rig readback evaluators stay byte-identical', async () => {
  const local = await readFile(new URL('../src/animation/rigReadback.mjs', import.meta.url), 'utf8');
  const remote = await readFile(new URL('../supabase/functions/studio-mcp/_shared/src/animation/rigReadback.mjs', import.meta.url), 'utf8');
  assert.equal(remote, local, 'remote rig readback must use the exact same transform/easing implementation as local MCP');
});


test('completed cloud render jobs expose a verified, normalized MP4 artifact contract', () => {
  const sha256 = 'a'.repeat(64);
  const data = {
    id: '33333333-3333-4333-8333-333333333333',
    status: 'succeeded',
    result: {
      bucket: 'rim-render-artifacts',
      path: 'owner/project/scene/output.mp4',
      bytes: 4096,
      sha256,
      width: 1920,
      height: 1080,
      fps: 24,
      frameCount: 48,
      audioIncluded: true,
      audioCodec: 'aac',
    },
  };
  const url = 'https://storage.example.test/object/sign/rim-render-artifacts/output.mp4?token=opaque';
  const normalized = normalizeRenderJobArtifactResponse(data, url);
  assert.equal(normalized.download.url, url);
  assert.equal(normalized.downloadUrl, url);
  assert.equal(normalized.sha256, sha256);
  assert.equal(normalized.checksumAlgorithm, 'sha256');
  assert.equal(normalized.audioIncluded, true);
  assert.deepEqual(normalized.artifact, {
    format: 'video/mp4',
    sha256,
    checksumAlgorithm: 'sha256',
    bytes: 4096,
    width: 1920,
    height: 1080,
    fps: 24,
    frameCount: 48,
    audioIncluded: true,
    audioCodec: 'aac',
  });
  assert.deepEqual(getQueuedRenderJobDiagnostic({ status: 'queued', worker_id: null, lease_expires_at: null }, 'true', 1000), {
    workerConfigured: true, queuedBecause: 'no_worker', workerId: null, leaseExpiresAt: null, heartbeatAt: null,
  });
  assert.equal(getQueuedRenderJobDiagnostic({ status: 'queued' }, 'false', 1000).queuedBecause, 'secrets_missing');
  assert.equal(getQueuedRenderJobDiagnostic({ status: 'leased', worker_id: 'worker-1', lease_expires_at: new Date(2000).toISOString() }, 'true', 1000).queuedBecause, 'lease_held');
  assert.equal(getQueuedRenderJobDiagnostic({ status: 'running', worker_id: 'worker-1', lease_expires_at: new Date(500).toISOString() }, 'true', 1000).queuedBecause, 'no_worker');
  assert.equal(getQueuedRenderJobDiagnostic({ status: 'succeeded' }, 'true', 1000).queuedBecause, null);
  assert.throws(() => normalizeRenderJobArtifactResponse({ ...data, result: { ...data.result, sha256: undefined } }, url), /SHA-256/);
  assert.throws(() => normalizeRenderJobArtifactResponse({ ...data, result: { ...data.result, audioIncluded: undefined } }, url), /audioIncluded/);
  assert.throws(() => normalizeRenderJobArtifactResponse(data, 'http://storage.example.test/output.mp4'), /HTTPS/);
  assert.throws(() => normalizeRenderJobArtifactResponse(data, url, 30), /expiry/);
});

test('remote MCP synthesizes Piper WAV through the authenticated Render Worker without a base64 tool argument', async () => {
  const wav = Buffer.alloc(44 + 3200);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(3200, 40);
  const project = { settings: { fps: 24 }, assets: [], scenes: [{ id: 'scene-1', durationFrames: 240, audioTracks: [], assetIds: [], audioClips: [] }] };
  let savedProject;
  let requestUrl = '';
  const result = await dispatchAudioTool(null, 'user-1', 'studio_audio_synthesize_voiceover', {
    name: 'tts-smoke.rimanim', sceneId: 'scene-1', expectedSha256: 'a'.repeat(64),
    text: 'Проверка синтеза речи', voiceId: 'ru_RU-irina-medium', startFrame: 1,
  }, {
    renderWorkerUrl: 'https://render.example.test',
    renderWorkerToken: 'worker-secret',
    fetchImpl: async (url, init) => {
      requestUrl = String(url);
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.authorization, 'Bearer worker-secret');
      assert.deepEqual(JSON.parse(init.body), { text: 'Проверка синтеза речи', voiceId: 'ru_RU-irina-medium' });
      return new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav', 'content-length': String(wav.length) } });
    },
    currentProject: async () => structuredClone(project),
    mutateProject: async (_client, _userId, _args, mutate) => {
      const working = structuredClone(project);
      const output = mutate(working);
      savedProject = working;
      return output;
    },
  });
  assert.equal(requestUrl, 'https://render.example.test/v1/tts');
  assert.equal(result.clip.startFrame, 1);
  assert.equal(result.clip.durationFrames, 3);
  assert.equal(result.asset.mimeType, 'audio/wav');
  assert.equal(savedProject.assets.length, 1);
  assert.equal(savedProject.scenes[0].audioClips.length, 1);
});

test('remote MCP Piper synthesis fails closed without worker credentials and rejects insecure worker URLs', async () => {
  const args = { name: 'tts.rimanim', sceneId: 'scene-1', expectedSha256: 'a'.repeat(64), text: 'Привет', startFrame: 1 };
  await assert.rejects(() => dispatchAudioTool(null, 'user-1', 'studio_audio_synthesize_voiceover', args, {
    renderWorkerUrl: '', renderWorkerToken: '',
  }), /STUDIO_RENDER_WORKER_URL and STUDIO_RENDER_WORKER_TOKEN/);
  await assert.rejects(() => dispatchAudioTool(null, 'user-1', 'studio_audio_synthesize_voiceover', args, {
    renderWorkerUrl: 'http://remote.example.test', renderWorkerToken: 'secret',
  }), /HTTPS/);
});

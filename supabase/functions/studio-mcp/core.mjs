import { projectSchema } from './projectSchema.mjs';

const BUCKET = 'rim-projects';
const MAX_PROJECT_BYTES = 5 * 1024 * 1024;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.rimanim$/;
const SHA256 = /^[0-9a-f]{64}$/;

export const MCP_TOOLS = [
  { name: 'studio_list_projects', description: 'List projects owned by the authenticated Supabase user.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_read_project', description: 'Read a validated project and its current revision SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_write_project', description: 'Create or update a project using optimistic concurrency. Locked Character DNA cannot be changed through this general write operation.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, project: { type: 'object' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','project'], additionalProperties: false } },
  { name: 'studio_list_project_revisions', description: 'List immutable revisions for one owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_restore_project_revision', description: 'Restore an immutable revision as the current project head, guarded by the current SHA-256.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, revisionId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','revisionId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_read_scene', description: 'Read one scene from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name','sceneId'], additionalProperties: false } },
  { name: 'studio_read_character', description: 'Read one Character DNA record from an owned project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name','characterId'], additionalProperties: false } },
  { name: 'studio_create_character_dna', description: 'Create an unlocked Character DNA record in an existing project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, character: { type: 'object' } }, required: ['name','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_update_character_dna', description: 'Replace one unlocked Character DNA record while preserving its ID and lock state.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, character: { type: 'object' } }, required: ['name','characterId','expectedSha256','character'], additionalProperties: false } },
  { name: 'studio_set_character_lock', description: 'Explicitly lock or unlock Character DNA with an expected previous lock state.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, expectedLocked: { type: 'boolean' }, locked: { type: 'boolean' } }, required: ['name','characterId','expectedSha256','expectedLocked','locked'], additionalProperties: false } },
  { name: 'studio_add_character_to_scene', description: 'Add an existing Character DNA record to a scene as an animatable instance.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, characterId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, instanceName: { type: 'string', minLength: 1, maxLength: 120 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 } }, required: ['name','sceneId','characterId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_remove_character_instance', description: 'Remove a scene instance without deleting the Character DNA record.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, required: ['name','sceneId','instanceId','expectedSha256'], additionalProperties: false } },
  { name: 'studio_upsert_character_pose_keyframe', description: 'Create or replace a skeleton pose keyframe, validating bone IDs and per-bone rotation limits. Character DNA Lock does not freeze animation.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, pose: { type: 'object' }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','pose'], additionalProperties: false } },
  { name: 'studio_upsert_character_transform_keyframe', description: 'Create or replace a character instance transform keyframe while preserving Character DNA Lock.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','instanceId','expectedSha256','frame','x','y','rotation','scaleX','scaleY'], additionalProperties: false } },

  { name: 'studio_create_layer', description: 'Create a new editable layer in an owned scene.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerName: { type: 'string', minLength: 1, maxLength: 120 }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}(name) {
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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

    case 'studio_create_layer':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        if (scene.layers.length >= 100) throw new Error('Scene exceeds the 100-layer limit');
        const layerName = args.layerName.trim();
        if (!layerName || scene.layers.some(layer => layer.name === layerName)) throw new Error('Layer name must be unique and non-empty');
        const zIndex = scene.layers.reduce((max, layer, index) => Math.max(max, layer.zIndex ?? index), -1) + 1;
        const layer = { id: crypto.randomUUID(), name: layerName, visible: true, locked: false, opacity: 1, objects: [], zIndex };
        scene.layers.push(layer);
        projectSchema.parse(project);
        return { sceneId: scene.id, layer };
      });
    case 'studio_create_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        if (!scene) throw new Error('Scene not found');
        const layer = scene.layers.find(item => item.id === args.layerId);
        if (!layer) throw new Error('Layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const objectCount = scene.layers.reduce((sum, item) => sum + item.objects.length, 0);
        if (objectCount >= 5000 || layer.objects.length >= 1000) throw new Error('Drawing-object limit reached');
        if (args.kind === 'path') {
          if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 10000) throw new Error('Path objects require 2 to 10,000 points');
          for (const point of args.points) { finite(point.x, 'Path point x'); finite(point.y, 'Path point y'); }
        } else if (args.points !== undefined) throw new Error('Only path objects may contain points');
        const object = { id: crypto.randomUUID(), kind: args.kind, x: finite(args.x, 'Object x'), y: finite(args.y, 'Object y'), width: finite(args.width, 'Object width', 0, 100000), height: finite(args.height, 'Object height', 0, 100000), stroke: safeColor(args.stroke ?? '#222222', 'Object stroke'), fill: safeColor(args.fill ?? 'transparent', 'Object fill'), strokeWidth: finite(args.strokeWidth ?? 2, 'Object stroke width', 0, 1000), opacity: finite(args.opacity ?? 1, 'Object opacity', 0, 1), ...(args.kind === 'path' ? { points: args.points.map(point => ({ x: point.x, y: point.y })) } : {}) };
        layer.objects.push(object);
        projectSchema.parse(project);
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
        const allowed = new Set(['x','y','width','height','stroke','fill','strokeWidth','opacity','points']);
        if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !allowed.has(key))) throw new Error('Object patch contains unsupported fields');
        const next = { ...object };
        for (const key of ['x','y','width','height','strokeWidth','opacity']) if (patch[key] !== undefined) {
          const limits = key === 'width' || key === 'height' ? [0,100000] : key === 'strokeWidth' ? [0,1000] : key === 'opacity' ? [0,1] : [-100000,100000];
          next[key] = finite(patch[key], 'Object ' + key, limits[0], limits[1]);
        }
        if (patch.stroke !== undefined) next.stroke = safeColor(patch.stroke, 'Object stroke');
        if (patch.fill !== undefined) next.fill = safeColor(patch.fill, 'Object fill');
        if (patch.points !== undefined) {
          if (object.kind !== 'path' || !Array.isArray(patch.points) || patch.points.length < 2 || patch.points.length > 10000) throw new Error('Only path objects accept 2 to 10,000 points');
          next.points = patch.points.map(point => ({ x: finite(point.x, 'Path point x'), y: finite(point.y, 'Path point y') }));
        }
        layer.objects[layer.objects.findIndex(item => item.id === object.id)] = next;
        projectSchema.parse(project);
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
        const keyframe = { id: previous?.id ?? crypto.randomUUID(), frame: args.frame, x: finite(args.x,'x'), y: finite(args.y,'y'), rotation: finite(args.rotation,'rotation',-360000,360000), scaleX: finite(args.scaleX,'scaleX',0.01,100), scaleY: finite(args.scaleY,'scaleY',0.01,100), opacity: finite(args.opacity,'opacity',0,1), ...((args.easing ?? previous?.easing) ? { easing: args.easing ?? previous.easing } : {}) };
        object.keyframes = [...keys.filter(key => key.frame !== args.frame), keyframe].sort((a,b) => a.frame-b.frame);
        projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, objectId: object.id, keyframe };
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
        if (patch.name !== undefined) {
          const name = patch.name.trim();
          if (!name || scene.layers.some(item => item.id !== layer.id && item.name === name)) throw new Error('Layer name must be unique and non-empty');
          next.name = name;
        }
        if (patch.visible !== undefined) next.visible = patch.visible;
        if (patch.locked !== undefined) next.locked = patch.locked;
        if (patch.opacity !== undefined) next.opacity = finite(patch.opacity,'Layer opacity',0,1);
        if (patch.zIndex !== undefined) next.zIndex = finite(patch.zIndex,'Layer zIndex',-100000,100000);
        scene.layers[scene.layers.findIndex(item => item.id === layer.id)] = next;
        projectSchema.parse(project);
        return { sceneId: scene.id, layer: next };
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
        projectSchema.parse(project);
        return { sceneId: scene.id, keyframe };
      });
    case 'studio_delete_drawing_object':
      return await mutateProject(client, userId, args, project => {
        const scene = project.scenes.find(item => item.id === args.sceneId);
        const layer = scene?.layers.find(item => item.id === args.layerId);
        if (!scene || !layer) throw new Error('Scene or layer not found');
        if (layer.locked) throw new Error('Target layer is locked');
        const index = layer.objects.findIndex(item => item.id === args.objectId);
        if (index < 0) throw new Error('Drawing object not found');
        const [deleted] = layer.objects.splice(index, 1);
        projectSchema.parse(project);
        return { sceneId: scene.id, layerId: layer.id, deletedObjectId: deleted.id };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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
 } }, required: ['name','sceneId','layerName','expectedSha256'], additionalProperties: false } },
  { name: 'studio_create_drawing_object', description: 'Create a validated rectangle, ellipse or path in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}(name) {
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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
 }, kind: { type: 'string', enum: ['rect','ellipse','path'] }, x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, required: ['name','sceneId','layerId','expectedSha256','kind','x','y','width','height'], additionalProperties: false } },
  { name: 'studio_update_drawing_object', description: 'Update geometry and style of one object in an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}(name) {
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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
 }, patch: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number', minimum: 0, maximum: 100000 }, height: { type: 'number', minimum: 0, maximum: 100000 }, stroke: { type: 'string', maxLength: 64 }, fill: { type: 'string', maxLength: 64 }, strokeWidth: { type: 'number', minimum: 0, maximum: 1000 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, points: { type: 'array', minItems: 2, maxItems: 10000, items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x','y'], additionalProperties: false } } }, additionalProperties: false } }, required: ['name','sceneId','layerId','objectId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_object_keyframe', description: 'Create or replace one object transform keyframe with frame bounds and optimistic revision control.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}(name) {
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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
 }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, rotation: { type: 'number' }, scaleX: { type: 'number', minimum: 0.01, maximum: 100 }, scaleY: { type: 'number', minimum: 0.01, maximum: 100 }, opacity: { type: 'number', minimum: 0, maximum: 1 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','layerId','objectId','expectedSha256','frame','x','y','rotation','scaleX','scaleY','opacity'], additionalProperties: false } },
  { name: 'studio_update_layer', description: 'Update layer name, visibility, lock state, opacity and z-order.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}(name) {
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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
 }, patch: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, visible: { type: 'boolean' }, locked: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, zIndex: { type: 'number', minimum: -100000, maximum: 100000 } }, additionalProperties: false } }, required: ['name','sceneId','layerId','expectedSha256','patch'], additionalProperties: false } },
  { name: 'studio_upsert_camera_keyframe', description: 'Create or replace one camera keyframe without disturbing neighboring keys.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}(name) {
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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
 }, frame: { type: 'integer', minimum: 1, maximum: 10800 }, x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: 0.1, maximum: 8 }, rotation: { type: 'number', minimum: -360, maximum: 360 }, easing: { type: 'string', enum: ['linear','ease-in','ease-out','ease-in-out'] }, replaceExisting: { type: 'boolean' } }, required: ['name','sceneId','expectedSha256','frame','x','y','zoom','rotation'], additionalProperties: false } },
  { name: 'studio_delete_drawing_object', description: 'Delete one drawing object from an unlocked layer.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, layerId: { type: 'string' }, objectId: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}(name) {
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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
 } }, required: ['name','sceneId','layerId','objectId','expectedSha256'], additionalProperties: false } },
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

function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required ?? []) if (!(key in args)) throw new Error('Missing required argument: ' + key);
  for (const key of Object.keys(args)) {
    const property = schema.properties?.[key];
    if (!property) {
      if (schema.additionalProperties === false) throw new Error('Unknown argument: ' + key);
      continue;
    }
    const value = args[key];
    if (property.type === 'string' && typeof value !== 'string') throw new Error(key + ' must be a string');
    if (property.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(key + ' must be an object');
    if (property.type === 'integer' && !Number.isInteger(value)) throw new Error(key + ' must be an integer');
    if (property.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(key + ' must be a finite number');
    if (property.type === 'boolean' && typeof value !== 'boolean') throw new Error(key + ' must be a boolean');
    if (property.enum && !property.enum.includes(value)) throw new Error(key + ' is not an allowed value');
  }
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
  return { head, revision, project: parsed.data, raw };
}

async function assertLockedDnaUnchanged(previous, next) {
  const nextById = new Map(next.characters.map(character => [character.id, character]));
  for (const oldCharacter of previous.characters) {
    if (!oldCharacter.locked) continue;
    const candidate = nextById.get(oldCharacter.id);
    if (!candidate || stable(oldCharacter) !== stable(candidate)) throw new Error('Locked Character DNA cannot be altered or removed; explicitly unlock it first');
  }
}

async function commitProject(client, userId, name, projectInput, expectedSha256) {
  validateProjectName(name);
  const current = await currentProject(client, userId, name);
  if (current) {
    if (typeof expectedSha256 !== 'string' || expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  } else if (expectedSha256 !== undefined && expectedSha256 !== null) {
    throw new Error('Project does not exist at the supplied expectedSha256');
  }
  const parsed = projectSchema.safeParse(projectInput);
  if (!parsed.success) throw new Error('Project schema validation failed: ' + parsed.error.issues.slice(0, 8).map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
  if (current) await assertLockedDnaUnchanged(current.project, parsed.data);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed.data));
  if (bytes.byteLength > MAX_PROJECT_BYTES) throw new Error('Remote MCP project payload exceeds 5 MiB; use the Studio cloud-sync panel for larger projects');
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
  const { data: revisionId, error: commitError } = await client.rpc('rim_commit_project_revision', {
    p_name: name,
    p_sha256: sha256,
    p_bytes: bytes.byteLength,
    p_storage_path: storagePath,
    p_expected_revision: current?.revision.id ?? null,
  });
  if (commitError || !revisionId) throw new Error('Project revision commit failed: ' + (commitError?.message ?? 'missing revision ID'));
  return { name, sha256, bytes: bytes.byteLength, revisionId, unchanged: false };
}

async function mutateProject(client, userId, args, mutator) {
  const current = await currentProject(client, userId, args.name);
  if (!current) throw new Error('Project not found');
  if (args.expectedSha256 !== current.revision.sha256) throw new Error('Project changed since it was read; retry with the latest expectedSha256');
  const extra = await mutator(current.project);
  const saved = await commitProject(client, userId, args.name, current.project, current.revision.sha256);
  return { ...saved, ...(extra ?? {}) };
}

async function callTool(client, userId, name, args) {
  const definition = MCP_TOOLS.find(tool => tool.name === name);
  if (!definition) throw new Error('Unknown tool: ' + name);
  validateArgs(definition, args);
  switch (name) {
    case 'studio_list_projects': {
      const { data, error } = await client.from('rim_project_heads').select('name,revision_id,updated_at').eq('owner_id', userId).order('updated_at', { ascending: false }).limit(200);
      if (error) throw new Error('Project listing failed: ' + error.message);
      return data ?? [];
    }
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
    case 'studio_read_character': {
      const current = await currentProject(client, userId, args.name);
      if (!current) throw new Error('Project not found');
      const character = current.project.characters.find(item => item.id === args.characterId);
      if (!character) throw new Error('Character DNA not found');
      return { sha256: current.revision.sha256, character };
    }
    case 'studio_create_character_dna':
      return await mutateProject(client, userId, args, project => {
        const character = args.character;
        if (!character || typeof character.id !== 'string' || character.locked !== false) throw new Error('New Character DNA must include a unique ID and start unlocked');
        if (project.characters.length >= 200) throw new Error('Project exceeds the 200-character limit');
        if (project.characters.some(item => item.id === character.id)) throw new Error('Character ID already exists');
        project.characters.push(character);
        return { character };
      });
    case 'studio_update_character_dna':
      return await mutateProject(client, userId, args, project => {
        const index = project.characters.findIndex(item => item.id === args.characterId);
        if (index < 0) throw new Error('Character DNA not found');
        const current = project.characters[index];
        if (current.locked) throw new Error('Character is locked; unlock it before editing DNA');
        if (!args.character || args.character.id !== current.id || args.character.locked !== current.locked) throw new Error('Character ID and lock state must remain unchanged');
        project.characters[index] = args.character;
        return { character: args.character };
      });
    case 'studio_set_character_lock':
      return await mutateProject(client, userId, args, project => {
        const character = project.characters.find(item => item.id === args.characterId);
        if (!character) throw new Error('Character DNA not found');
        if (character.locked !== args.expectedLocked) throw new Error('Character lock state changed; read the project and retry');
        character.locked = args.locked;
        return { characterId: character.id, locked: character.locked };
      });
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
      return { jsonrpc: '2.0', id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rim-studio-supabase-mcp', version: '0.1.0' } } };
    }
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        const result = await callTool(client, userId, name, args);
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

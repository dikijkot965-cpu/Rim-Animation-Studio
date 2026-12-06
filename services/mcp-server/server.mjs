#!/usr/bin/env node
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readdir, readFile, rename, rm, stat, lstat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const SERVER_NAME = 'rim-animation-studio';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSION = '2025-03-26';
const projectRoot = resolve(process.env.RIM_PROJECT_DIR ?? './projects');
const workerUrl = (process.env.RIM_RENDER_WORKER_URL ?? '').replace(/\/$/, '');
const workerToken = process.env.RIM_RENDER_TOKEN ?? '';
const MAX_PROJECT_BYTES = 64 * 1024 * 1024;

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
  if (!Number.isInteger(value.schemaVersion) || value.schemaVersion < 1) throw new Error('Project schemaVersion is missing or invalid');
  if (typeof value.id !== 'string' || !value.id) throw new Error('Project id is required');
  if (!Array.isArray(value.scenes) || !Array.isArray(value.characters)) throw new Error('Project must contain scenes and characters arrays');
  return value;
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
function safeSvgColor(value, label) {
  if (typeof value !== 'string' || value.length > 64 ||
      !(/^(#[0-9a-f]{3,8}|[a-z]{1,20})$/i).test(value)) {
    throw new Error(label + ' must be a simple CSS color');
  }
  return value;
}
function xml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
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
  let objectCount = 0;
  for (const { layer } of layers) {
    const layerOpacity = finiteNumber(layer.opacity, 'Layer opacity', 0, 1);
    for (const object of layer.objects ?? []) {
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
  parts.push('</svg>');
  return { frame, width, height, objectCount, svg: parts.join('') };
}
function validateDirectorScenePlan(plan, project) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('Scene plan must be an object');
  if (typeof plan.sceneId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(plan.sceneId)) throw new Error('sceneId must be a simple 1-80 character identifier');
  if (project.scenes.some(scene => scene.id === plan.sceneId)) throw new Error('A scene with this sceneId already exists; refusing to duplicate it');
  if (typeof plan.name !== 'string' || !plan.name.trim() || plan.name.length > 120) throw new Error('Scene name must contain 1 to 120 characters');
  if (!Number.isInteger(plan.durationFrames) || plan.durationFrames < 1 || plan.durationFrames > 10800) throw new Error('durationFrames must be an integer from 1 to 10,800');
  safeSvgColor(plan.background, 'Scene background');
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
  return { id: plan.sceneId, name: plan.name.trim(), durationFrames: plan.durationFrames, background: plan.background, layers };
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
  { name: 'studio_list_projects', description: 'List .rimanim projects in the configured project directory.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_project_summary', description: 'Return project settings and counts of scenes, characters and assets without returning full drawing data.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_read_scene', description: 'Read one scene by ID from a project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_read_character', description: 'Read one Character DNA record by ID from a project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, characterId: { type: 'string' } }, required: ['name', 'characterId'], additionalProperties: false } },
  { name: 'studio_read_project', description: 'Read a project and return its content hash for safe optimistic-concurrency updates.', inputSchema: { type: 'object', properties: { name: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\\.rimanim$' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_list_project_revisions', description: 'List immutable project snapshots created before previous writes and restores.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'studio_restore_project_revision', description: 'Restore a prior project snapshot, requiring the current project SHA to prevent overwriting concurrent edits.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, revisionId: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'revisionId', 'expectedSha256'], additionalProperties: false } },
  { name: 'studio_create_scene_from_plan', description: 'AI Director: append a validated vector scene with transform keyframes. Requires the latest project SHA-256 and snapshots the project before writing.', inputSchema: { type: 'object', properties: {
    name: { type: 'string' }, expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    plan: { type: 'object', properties: {
      sceneId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' }, name: { type: 'string', minLength: 1, maxLength: 120 },
      durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, background: { type: 'string', maxLength: 64 },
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
  { name: 'studio_render_scene_svg', description: 'Render one vector-only scene frame as deterministic headless SVG. Character rig/mesh scenes are explicitly rejected until the headless character renderer is complete.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, frame: { type: 'integer', minimum: 1 } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_write_project', description: 'Create or replace a structurally checked .rimanim project. Existing files require the current expectedSha256 returned by studio_read_project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'content'], additionalProperties: false } },
  { name: 'render_queue_list', description: 'List durable render jobs and their persisted lifecycle state.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'render_job_status', description: 'Get status and progress for one render job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_retry', description: 'Retry a failed or recovered render job when all source frames are present.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_cancel', description: 'Cancel and remove a render job. Completed jobs should be downloaded before cancellation.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_worker_health', description: 'Check connectivity and health of the configured FFmpeg render worker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'studio_list_projects':
      return await projectFiles();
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
    case 'render_queue_list':
      return await workerRequest('/v1/jobs');
    case 'render_job_status':
      return await workerRequest('/v1/jobs/' + safeJobId(args.jobId));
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
    default:
      throw new Error('Unknown tool: ' + name);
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
    return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
  if (method === 'tools/call') {
    try {
      const value = await callTool(params.name, params.arguments ?? {});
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
function bearerAuthorized(req, token) {
  const supplied = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token || !supplied) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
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
  const token = options.token ?? process.env.RIM_MCP_TOKEN ?? '';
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
      if (req.method !== 'POST' || url.pathname !== '/mcp') return httpJson(res, 404, { error: 'Route not found' });
      if (!bearerAuthorized(req, token)) return httpJson(res, 401, { error: 'Unauthorized' });
      if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
        return httpJson(res, 415, { error: 'MCP requests must use application/json' });
      }
      const accept = String(req.headers.accept ?? '');
      if (!accept.includes('application/json') && !accept.includes('text/event-stream') && accept !== '*/*') {
        return httpJson(res, 406, { error: 'Accept must include application/json or text/event-stream' });
      }
      const requestedVersion = req.headers['mcp-protocol-version'];
      if (requestedVersion && requestedVersion !== PROTOCOL_VERSION) {
        return httpJson(res, 400, { error: 'Unsupported MCP-Protocol-Version' });
      }
      const message = await readHttpJson(req);
      const response = await dispatch(message);
      if (!response) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        return res.end();
      }
      return httpJson(res, 200, response);
    } catch (error) {
      return httpJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.RIM_MCP_TRANSPORT === 'http') {
    const token = process.env.RIM_MCP_TOKEN ?? '';
    if (token.length < 32) {
      process.stderr.write('RIM_MCP_TOKEN must contain at least 32 characters for HTTP transport\n');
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

export { callTool, handle, tools, safeProjectPath, validateProject };
 },
    plan: { type: 'object', properties: {
      sceneId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80} 'Create or replace a structurally checked .rimanim project. Existing files require the current expectedSha256 returned by studio_read_project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'content'], additionalProperties: false } },
  { name: 'render_queue_list', description: 'List durable render jobs and their persisted lifecycle state.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'render_job_status', description: 'Get status and progress for one render job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_retry', description: 'Retry a failed or recovered render job when all source frames are present.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_cancel', description: 'Cancel and remove a render job. Completed jobs should be downloaded before cancellation.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_worker_health', description: 'Check connectivity and health of the configured FFmpeg render worker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'studio_list_projects':
      return await projectFiles();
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
    case 'render_queue_list':
      return await workerRequest('/v1/jobs');
    case 'render_job_status':
      return await workerRequest('/v1/jobs/' + safeJobId(args.jobId));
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
    default:
      throw new Error('Unknown tool: ' + name);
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
    return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
  if (method === 'tools/call') {
    try {
      const value = await callTool(params.name, params.arguments ?? {});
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
function bearerAuthorized(req, token) {
  const supplied = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token || !supplied) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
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
  const token = options.token ?? process.env.RIM_MCP_TOKEN ?? '';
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
      if (req.method !== 'POST' || url.pathname !== '/mcp') return httpJson(res, 404, { error: 'Route not found' });
      if (!bearerAuthorized(req, token)) return httpJson(res, 401, { error: 'Unauthorized' });
      if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
        return httpJson(res, 415, { error: 'MCP requests must use application/json' });
      }
      const accept = String(req.headers.accept ?? '');
      if (!accept.includes('application/json') && !accept.includes('text/event-stream') && accept !== '*/*') {
        return httpJson(res, 406, { error: 'Accept must include application/json or text/event-stream' });
      }
      const requestedVersion = req.headers['mcp-protocol-version'];
      if (requestedVersion && requestedVersion !== PROTOCOL_VERSION) {
        return httpJson(res, 400, { error: 'Unsupported MCP-Protocol-Version' });
      }
      const message = await readHttpJson(req);
      const response = await dispatch(message);
      if (!response) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        return res.end();
      }
      return httpJson(res, 200, response);
    } catch (error) {
      return httpJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.RIM_MCP_TRANSPORT === 'http') {
    const token = process.env.RIM_MCP_TOKEN ?? '';
    if (token.length < 32) {
      process.stderr.write('RIM_MCP_TOKEN must contain at least 32 characters for HTTP transport\n');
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

export { callTool, handle, tools, safeProjectPath, validateProject };
 }, name: { type: 'string', minLength: 1, maxLength: 120 },
      durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, background: { type: 'string', maxLength: 64 },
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
  { name: 'studio_render_scene_svg', description: 'Headless deterministic SVG render of one vector-only scene frame. Returns the SVG document and render metadata; explicitly rejects scenes containing character instances until the headless rig renderer is implemented.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, sceneId: { type: 'string' }, frame: { type: 'integer', minimum: 1 } }, required: ['name', 'sceneId'], additionalProperties: false } },
  { name: 'studio_write_project', description: 'Create or replace a structurally checked .rimanim project. Existing files require the current expectedSha256 returned by studio_read_project.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['name', 'content'], additionalProperties: false } },
  { name: 'render_queue_list', description: 'List durable render jobs and their persisted lifecycle state.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'render_job_status', description: 'Get status and progress for one render job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_retry', description: 'Retry a failed or recovered render job when all source frames are present.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_job_cancel', description: 'Cancel and remove a render job. Completed jobs should be downloaded before cancellation.', inputSchema: { type: 'object', properties: { jobId: { type: 'string', pattern: '^[0-9a-f-]{36}$' } }, required: ['jobId'], additionalProperties: false } },
  { name: 'render_worker_health', description: 'Check connectivity and health of the configured FFmpeg render worker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'studio_list_projects':
      return await projectFiles();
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
    case 'render_queue_list':
      return await workerRequest('/v1/jobs');
    case 'render_job_status':
      return await workerRequest('/v1/jobs/' + safeJobId(args.jobId));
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
    default:
      throw new Error('Unknown tool: ' + name);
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
    return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
  if (method === 'tools/call') {
    try {
      const value = await callTool(params.name, params.arguments ?? {});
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
function bearerAuthorized(req, token) {
  const supplied = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token || !supplied) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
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
  const token = options.token ?? process.env.RIM_MCP_TOKEN ?? '';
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
      if (req.method !== 'POST' || url.pathname !== '/mcp') return httpJson(res, 404, { error: 'Route not found' });
      if (!bearerAuthorized(req, token)) return httpJson(res, 401, { error: 'Unauthorized' });
      if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
        return httpJson(res, 415, { error: 'MCP requests must use application/json' });
      }
      const accept = String(req.headers.accept ?? '');
      if (!accept.includes('application/json') && !accept.includes('text/event-stream') && accept !== '*/*') {
        return httpJson(res, 406, { error: 'Accept must include application/json or text/event-stream' });
      }
      const requestedVersion = req.headers['mcp-protocol-version'];
      if (requestedVersion && requestedVersion !== PROTOCOL_VERSION) {
        return httpJson(res, 400, { error: 'Unsupported MCP-Protocol-Version' });
      }
      const message = await readHttpJson(req);
      const response = await dispatch(message);
      if (!response) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        return res.end();
      }
      return httpJson(res, 200, response);
    } catch (error) {
      return httpJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.RIM_MCP_TRANSPORT === 'http') {
    const token = process.env.RIM_MCP_TOKEN ?? '';
    if (token.length < 32) {
      process.stderr.write('RIM_MCP_TOKEN must contain at least 32 characters for HTTP transport\n');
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

export { callTool, handle, tools, safeProjectPath, validateProject };

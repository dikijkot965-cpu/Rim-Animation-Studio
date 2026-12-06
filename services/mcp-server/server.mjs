#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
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
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = path + '.' + randomUUID() + '.tmp';
      try {
        const handle = await import('node:fs/promises').then(fs => fs.open(temporary, 'wx', 0o600));
        try { await handle.writeFile(JSON.stringify(project, null, 2)); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temporary, path);
      } catch (error) { await rm(temporary, { force: true }); throw error; }
      return { name: args.name, sha256: digest(await readFile(path)), bytes: (await stat(path)).size };
    }
    case 'render_queue_list':
      return await workerRequest('/v1/jobs');
    case 'render_job_status':
      return await workerRequest('/v1/jobs/' + args.jobId);
    case 'render_job_retry':
      return await workerRequest('/v1/jobs/' + args.jobId + '/retry', { method: 'POST' });
    case 'render_job_cancel':
      return await workerRequest('/v1/jobs/' + args.jobId, { method: 'DELETE' });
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
function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}
function failure(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}
async function handle(message) {
  if (!message || message.jsonrpc !== '2.0') return;
  const { id, method, params = {} } = message;
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'initialize') {
    return result(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } });
  }
  if (method === 'ping') return result(id, {});
  if (method === 'tools/list') return result(id, { tools });
  if (method === 'tools/call') {
    try {
      const value = await callTool(params.name, params.arguments ?? {});
      return result(id, { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
    } catch (error) {
      return result(id, { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true });
    }
  }
  if (id !== undefined) failure(id, -32601, 'Method not found: ' + method);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (!line.trim()) continue;
    try { await handle(JSON.parse(line)); }
    catch (error) { process.stderr.write('RIM MCP protocol error: ' + (error instanceof Error ? error.message : String(error)) + '\n'); }
  }
}

export { callTool, handle, tools, safeProjectPath, validateProject };

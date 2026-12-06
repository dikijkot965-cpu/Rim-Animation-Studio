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

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const STAGES = new Set(['analysis','planning','character_assets','scene_layout','animation','quality_control','repair','render','delivery']);
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const locks = new Map();

function lock(id, fn) {
  const previous = locks.get(id) ?? Promise.resolve();
  const current = previous.catch(()=>{}).then(fn);
  locks.set(id, current);
  return current.finally(()=>{ if (locks.get(id) === current) locks.delete(id); });
}
function safeId(id) { if (typeof id !== 'string' || !ID.test(id)) throw new TypeError('Invalid task ID'); return id; }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function boundedJson(value, max = 64 * 1024) {
  const encoded = JSON.stringify(value ?? null);
  if (Buffer.byteLength(encoded) > max) throw new TypeError('Task payload exceeds the configured size limit');
  return encoded;
}

export class DurableTaskStore {
  constructor({ rootDir = process.env.RIM_TASK_DIR ?? './tasks' } = {}) { this.rootDir = rootDir; }
  path(id) { return join(this.rootDir, safeId(id) + '.json'); }
  async save(task) {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const path = this.path(task.id), temp = path + '.' + randomUUID() + '.tmp';
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(task, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    try { await rename(temp, path); } catch (error) { await rm(temp, { force: true }); throw error; }
  }
  async read(id) {
    try { return JSON.parse(await readFile(this.path(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw new Error('Task not found'); throw error; }
  }
  async create({ projectName, stages, metadata = {}, taskId = randomUUID() }) {
    safeId(taskId);
    if (typeof projectName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.rimanim$/.test(projectName) || projectName.includes('..')) throw new TypeError('Invalid project filename');
    if (!Array.isArray(stages) || stages.length < 1 || stages.length > 9 || stages.some(stage => !STAGES.has(stage)) || new Set(stages).size !== stages.length) throw new TypeError('Task stages must be 1..9 unique supported stages');
    boundedJson(metadata);
    const task = { schemaVersion: 1, id: taskId, projectName, status: 'queued', revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), metadata, stages: stages.map((name,index)=>({ name, order:index, status:'pending', attempts:0 })) };
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const path = this.path(taskId);
    const handle = await open(path, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(task, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    return clone(task);
  }
  async get(id) { return clone(await this.read(id)); }
  async startStage(id, stageName, expectedRevision) {
    return lock(id, async () => {
      const task = await this.read(id);
      if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
      if (task.status === 'cancelled' || task.status === 'completed') throw new Error('Task is terminal');
      const stage = task.stages.find(item=>item.name===stageName);
      if (!stage) throw new Error('Stage does not belong to this task');
      const pending = task.stages.find(item=>item.status !== 'succeeded');
      if (!pending || pending.name !== stageName) throw new Error('Stages must execute in declared order');
      if (stage.status === 'running') throw new Error('Stage is already running');
      if (!['pending','failed'].includes(stage.status)) throw new Error('Stage cannot be started');
      stage.status = 'running'; stage.attempts += 1; stage.startedAt = new Date().toISOString(); delete stage.error;
      task.status = 'running'; task.revision += 1; task.updatedAt = new Date().toISOString();
      await this.save(task); return clone(task);
    });
  }
  async completeStage(id, stageName, expectedRevision, result = null) {
    boundedJson(result);
    return lock(id, async () => {
      const task = await this.read(id);
      if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
      if (task.status === 'cancelled' || task.status === 'completed') throw new Error('Task is terminal');
      const stage = task.stages.find(item=>item.name===stageName);
      if (!stage || stage.status !== 'running') throw new Error('Only the running stage can be completed');
      stage.status = 'succeeded'; stage.completedAt = new Date().toISOString(); stage.result = result;
      task.status = task.stages.every(item=>item.status==='succeeded') ? 'completed' : 'queued';
      task.revision += 1; task.updatedAt = new Date().toISOString();
      await this.save(task); return clone(task);
    });
  }
  async failStage(id, stageName, expectedRevision, errorMessage) {
    return lock(id, async () => {
      const task = await this.read(id);
      if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
      if (task.status === 'cancelled' || task.status === 'completed') throw new Error('Task is terminal');
      const stage = task.stages.find(item=>item.name===stageName);
      if (!stage || stage.status !== 'running') throw new Error('Only the running stage can fail');
      stage.status = 'failed'; stage.error = String(errorMessage).slice(0,2000); stage.failedAt = new Date().toISOString();
      task.status = 'paused'; task.revision += 1; task.updatedAt = new Date().toISOString();
      await this.save(task); return clone(task);
    });
  }
  async cancel(id, expectedRevision) {
    return lock(id, async () => {
      const task = await this.read(id);
      if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
      if (task.status === 'completed' || task.status === 'cancelled') throw new Error('Task is terminal');
      task.status = 'cancelled'; task.revision += 1; task.updatedAt = new Date().toISOString();
      await this.save(task); return clone(task);
    });
  }
}
export const TASK_STAGES = [...STAGES];

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createRemoteTask, getRemoteTask, startRemoteTaskStage, completeRemoteTaskStage,
  failRemoteTaskStage, cancelRemoteTask, REMOTE_TASK_STAGES,
} from '../supabase/functions/studio-mcp/taskStore.mjs';

const clone = value => JSON.parse(JSON.stringify(value));
class Query {
  constructor(state, table) { this.state = state; this.table = table; this.filters = []; this.insertValue = null; this.updateValue = null; }
  select() { return this; }
  eq(key, value) { this.filters.push([key, value]); return this; }
  insert(value) { this.insertValue = value; return this; }
  update(value) { this.updateValue = value; return this; }
  rows() { return this.state.tasks.filter(row => this.filters.every(([key, value]) => row[key] === value)); }
  async single() {
    if (!this.insertValue) throw new Error('single() expected insert');
    if (this.state.tasks.some(row => row.id === this.insertValue.id)) return { data: null, error: { code: '23505' } };
    const row = clone(this.insertValue);
    this.state.tasks.push(row);
    return { data: clone(row), error: null };
  }
  async maybeSingle() {
    const rows = this.rows();
    if (rows.length > 1) return { data: null, error: { message: 'multiple rows' } };
    const row = rows[0];
    if (!row) return { data: null, error: null };
    if (this.updateValue) Object.assign(row, clone(this.updateValue));
    return { data: clone(row), error: null };
  }
}
class MemorySupabase {
  constructor() { this.state = { tasks: [] }; }
  from(table) {
    if (table !== 'rim_studio_mcp_tasks') throw new Error('unexpected table: ' + table);
    return new Query(this.state, table);
  }
}
const owner = 'user-11111111-1111-4111-8111-111111111111';
const projectName = 'feature-film.rimanim';

test('remote task lifecycle enforces order, revisions, retries and terminal states', async () => {
  const db = new MemorySupabase();
  const task = await createRemoteTask(db, owner, { projectName, stages: ['analysis','planning','render'] });
  assert.equal(task.status, 'queued');
  assert.equal(task.revision, 1);
  assert.deepEqual(task.stages.map(stage => stage.name), ['analysis','planning','render']);
  assert.deepEqual(REMOTE_TASK_STAGES, ['analysis','planning','character_assets','scene_layout','animation','quality_control','repair','render','delivery']);

  await assert.rejects(() => startRemoteTaskStage(db, owner, task.id, 'planning', 1), /declared order/);
  const started = await startRemoteTaskStage(db, owner, task.id, 'analysis', 1);
  assert.equal(started.status, 'running');
  assert.equal(started.revision, 2);
  assert.equal(started.stages[0].attempts, 1);

  const completed = await completeRemoteTaskStage(db, owner, task.id, 'analysis', 2, { sha256: 'a'.repeat(64) });
  assert.equal(completed.status, 'queued');
  assert.equal(completed.revision, 3);
  assert.equal(completed.stages[0].result.sha256, 'a'.repeat(64));
  await assert.rejects(() => startRemoteTaskStage(db, owner, task.id, 'planning', 2), /revision conflict/);

  const planning = await startRemoteTaskStage(db, owner, task.id, 'planning', 3);
  const failed = await failRemoteTaskStage(db, owner, task.id, 'planning', planning.revision, 'QC rejected the draft');
  assert.equal(failed.status, 'paused');
  assert.equal(failed.stages[1].status, 'failed');
  assert.equal(failed.stages[1].error, 'QC rejected the draft');

  const retried = await startRemoteTaskStage(db, owner, task.id, 'planning', failed.revision);
  assert.equal(retried.stages[1].attempts, 2);
  const planningDone = await completeRemoteTaskStage(db, owner, task.id, 'planning', retried.revision, { approved: true });
  const render = await startRemoteTaskStage(db, owner, task.id, 'render', planningDone.revision);
  const finished = await completeRemoteTaskStage(db, owner, task.id, 'render', render.revision, { mp4: 'signed-url' });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.stages.every(stage => stage.status === 'succeeded'), true);
  await assert.rejects(() => cancelRemoteTask(db, owner, task.id, finished.revision), /terminal/);
  await assert.rejects(() => getRemoteTask(db, 'user-22222222-2222-4222-8222-222222222222', task.id), /not found/);
});

test('remote task creation and stage transitions reject malformed and oversized input', async () => {
  const db = new MemorySupabase();
  await assert.rejects(() => createRemoteTask(db, owner, { projectName: '../escape.rimanim', stages: ['analysis'] }), /project filename/);
  await assert.rejects(() => createRemoteTask(db, owner, { projectName, stages: ['analysis','analysis'] }), /unique supported stages/);
  const task = await createRemoteTask(db, owner, { projectName, stages: ['analysis'] });
  const started = await startRemoteTaskStage(db, owner, task.id, 'analysis', 1);
  await assert.rejects(() => completeRemoteTaskStage(db, owner, task.id, 'analysis', started.revision, { text: 'x'.repeat(17000) }), /16 KiB/);
  await assert.rejects(() => failRemoteTaskStage(db, owner, task.id, 'analysis', started.revision, ''), /1..2000/);
});

test('remote task compare-and-swap allows only one concurrent transition', async () => {
  const db = new MemorySupabase();
  const task = await createRemoteTask(db, owner, { projectName, stages: ['analysis','planning'] });
  const outcomes = await Promise.allSettled([
    startRemoteTaskStage(db, owner, task.id, 'analysis', 1),
    startRemoteTaskStage(db, owner, task.id, 'analysis', 1),
  ]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(item => item.status === 'rejected').length, 1);
  assert.match(outcomes.find(item => item.status === 'rejected').reason.message, /revision conflict/);
  assert.equal((await getRemoteTask(db, owner, task.id)).revision, 2);
});

test('cloud task migration restricts all table privileges to the Edge Function service role', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261213100000_rim_studio_mcp_tasks.sql', import.meta.url), 'utf8');
  assert.match(sql, /create table if not exists public\\.rim_studio_mcp_tasks/);
  assert.match(sql, /owner_id uuid not null references auth\\.users\\(id\\) on delete cascade/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /revoke all on table public\\.rim_studio_mcp_tasks from public, anon, authenticated/);
  assert.match(sql, /grant select, insert, update, delete on table public\\.rim_studio_mcp_tasks to service_role/);
  assert.match(sql, /revision integer not null default 1 check \\(revision >= 1\\)/);
});

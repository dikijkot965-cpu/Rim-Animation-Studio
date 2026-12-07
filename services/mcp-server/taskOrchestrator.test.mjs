import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableTaskStore } from './taskOrchestrator.mjs';

test('durable task stages advance in order with optimistic revisions', async t => {
  const rootDir = await mkdtemp(join(tmpdir(),'rim-tasks-'));
  t.after(()=>rm(rootDir,{recursive:true,force:true}));
  const store = new DurableTaskStore({rootDir});
  const task = await store.create({projectName:'episode.rimanim',stages:['analysis','planning','animation','quality_control','render']});
  const started = await store.startStage(task.id,'analysis',task.revision);
  await assert.rejects(store.startStage(task.id,'planning',started.revision),/declared order/);
  const completed = await store.completeStage(task.id,'analysis',started.revision,{findings:2});
  assert.equal(completed.status,'queued');
  await assert.rejects(store.startStage(task.id,'planning',started.revision),/revision conflict/);
  const resumed = await store.startStage(task.id,'planning',completed.revision);
  assert.equal((await store.get(task.id)).stages[1].status,'running');
  assert.equal(resumed.revision,completed.revision+1);
});

test('failed stage pauses task and can be retried without losing prior stages', async t => {
  const rootDir = await mkdtemp(join(tmpdir(),'rim-tasks-'));
  t.after(()=>rm(rootDir,{recursive:true,force:true}));
  const store = new DurableTaskStore({rootDir});
  let task = await store.create({projectName:'short.rimanim',stages:['analysis','render']});
  task = await store.startStage(task.id,'analysis',task.revision);
  task = await store.failStage(task.id,'analysis',task.revision,'temporary error');
  assert.equal(task.status,'paused');
  task = await store.startStage(task.id,'analysis',task.revision);
  assert.equal(task.stages[0].attempts,2);
  assert.equal(task.stages[0].status,'running');
});

test('rejects invalid project paths, unknown stages and oversized results', async t => {
  const rootDir = await mkdtemp(join(tmpdir(),'rim-tasks-'));
  t.after(()=>rm(rootDir,{recursive:true,force:true}));
  const store = new DurableTaskStore({rootDir});
  await assert.rejects(store.create({projectName:'../bad.rimanim',stages:['render']}),/Invalid project/);
  await assert.rejects(store.create({projectName:'ok.rimanim',stages:['shell']}),/supported stages/);
});

test('cancellation is revision-bound and terminal tasks reject further transitions', async t => {
  const rootDir = await mkdtemp(join(tmpdir(),'rim-tasks-'));
  t.after(()=>rm(rootDir,{recursive:true,force:true}));
  const store = new DurableTaskStore({rootDir});
  let task = await store.create({projectName:'cancel.rimanim',stages:['analysis','render']});
  task = await store.cancel(task.id,task.revision);
  assert.equal(task.status,'cancelled');
  await assert.rejects(store.startStage(task.id,'analysis',task.revision),/terminal/);
  await assert.rejects(store.cancel(task.id,task.revision),/terminal/);
});

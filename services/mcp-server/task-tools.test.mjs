import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('MCP exposes durable task controls with read-only status and ordered stage transitions', async t => {
  const root = await mkdtemp(join(tmpdir(),'rim-mcp-task-tools-'));
  process.env.RIM_TASK_DIR = root;
  const { callTool, tools, isReadOnlyTool } = await import('./server.mjs?task-test=' + Date.now());
  t.after(async()=>{ delete process.env.RIM_TASK_DIR; await rm(root,{recursive:true,force:true}); });
  for (const name of ['studio_task_create','studio_task_status','studio_task_start_stage','studio_task_complete_stage','studio_task_fail_stage','studio_task_cancel']) assert.ok(tools.some(tool=>tool.name===name));
  assert.equal(isReadOnlyTool('studio_task_status'),true);
  assert.equal(isReadOnlyTool('studio_task_create'),false);
  let task = await callTool('studio_task_create',{projectName:'episode.rimanim',stages:['analysis','quality_control']});
  task = await callTool('studio_task_start_stage',{taskId:task.id,stage:'analysis',expectedRevision:task.revision});
  task = await callTool('studio_task_complete_stage',{taskId:task.id,stage:'analysis',expectedRevision:task.revision,resultJson:'{"ok":true}'});
  assert.equal(task.status,'queued');
  assert.equal((await callTool('studio_task_status',{taskId:task.id})).stages[0].status,'succeeded');
});

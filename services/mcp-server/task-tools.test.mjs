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
  for (const name of ['studio_task_create','studio_task_status','studio_task_start_stage','studio_task_complete_stage','studio_task_fail_stage','studio_task_cancel','distributed_render_enqueue','distributed_render_status','distributed_render_cancel']) assert.ok(tools.some(tool=>tool.name===name));
  assert.equal(isReadOnlyTool('studio_task_status'),true);
  assert.equal(isReadOnlyTool('distributed_render_status'),true);
  assert.equal(isReadOnlyTool('studio_task_create'),false);
  let task = await callTool('studio_task_create',{projectName:'episode.rimanim',stages:['analysis','quality_control']});
  task = await callTool('studio_task_start_stage',{taskId:task.id,stage:'analysis',expectedRevision:task.revision});
  task = await callTool('studio_task_complete_stage',{taskId:task.id,stage:'analysis',expectedRevision:task.revision,resultJson:'{"ok":true}'});
  assert.equal(task.status,'queued');
  assert.equal((await callTool('studio_task_status',{taskId:task.id})).stages[0].status,'succeeded');
  const previousFetch=globalThis.fetch;
  process.env.SUPABASE_URL='https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY='s'.repeat(40);
  process.env.RIM_MCP_CLOUD_OWNER_ID='11111111-1111-4111-8111-111111111111';
  process.env.RIM_MCP_CLOUD_OWNER_ID='11111111-1111-4111-8111-111111111111';
  const renderId='44444444-4444-4444-8444-444444444444';
  const renderPayload={ownerId:'11111111-1111-4111-8111-111111111111'};
  const renderPayload={ownerId:'11111111-1111-4111-8111-111111111111'};
  globalThis.fetch=async(url,options)=>({ok:true,status:200,json:async()=>options.method==='PATCH'?[{id:renderId,status:'cancelled',payload:renderPayload}]:[{id:renderId,status:'queued',payload:renderPayload}],text:async()=>''});
  try {
    const queued=await callTool('distributed_render_enqueue',{projectId:'p1',sceneId:'s1',idempotencyKey:'attempt-1',ownerId:'11111111-1111-4111-8111-111111111111',inputPrefix:'11111111-1111-4111-8111-111111111111/p1/s1/r1',outputPrefix:'11111111-1111-4111-8111-111111111111/p1/s1/out',width:320,height:180,fps:24,frameCount:12});
    assert.equal(queued.id,renderId);
    assert.equal((await callTool('distributed_render_status',{jobId:renderId})).status,'queued');
    assert.equal((await callTool('distributed_render_cancel',{jobId:renderId})).status,'cancelled');
  } finally { globalThis.fetch=previousFetch; delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY; delete process.env.RIM_MCP_CLOUD_OWNER_ID; delete process.env.RIM_MCP_CLOUD_OWNER_ID; }
});

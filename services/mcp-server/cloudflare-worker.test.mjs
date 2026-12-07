import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './cloudflare-worker.mjs';

async function call(method,params={},id=1) {
  const response = await worker.fetch(new Request('https://rim-mcp.test/mcp',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id,method,params})}));
  return {response,body:await response.json()};
}
test('MCP edge endpoint reports health and capabilities', async () => {
  const health=await worker.fetch(new Request('https://rim-mcp.test/healthz'));
  assert.equal(health.status,200);
  assert.equal((await health.json()).status,'ok');
  const result=await call('tools/call',{name:'studio_capabilities',arguments:{}});
  assert.equal(result.body.result.isError,false);
  assert.equal(JSON.parse(result.body.result.content[0].text).boundaries.projectStorage,false);
});
test('MCP edge endpoint initializes and lists its analysis tools', async () => {
  const init=await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}});
  assert.equal(init.body.result.protocolVersion,'2025-03-26');
  const list=await call('tools/list');
  assert.deepEqual(list.body.result.tools.map(item=>item.name),['studio_capabilities','studio_ai_director_plan','studio_quality_repair_plan']);
});
test('AI Director plans from a supplied schema-v1 project without mutation', async () => {
  const project={format:'rimanim',schemaVersion:1,id:'p1',name:'test',updatedAt:'now',settings:{width:1920,height:1080,fps:24},characters:[{id:'c1',locked:true,skeleton:{bones:[]}}],scenes:[{id:'s1',name:'Opening',durationFrames:120,camera:{x:960,y:540,zoom:1,rotation:0},layers:[{id:'l1',visible:true,objects:[]}],characters:[{characterId:'c1',keyframes:[{frame:1},{frame:60}]}]}]};
  const before=JSON.stringify(project);
  const result=await call('tools/call',{name:'studio_ai_director_plan',arguments:{project,sceneId:'s1'}});
  assert.equal(result.body.result.isError,false);
  const plan=JSON.parse(result.body.result.content[0].text);
  assert.equal(plan.mode,'deterministic-orchestration');
  assert.equal(plan.automaticMutation,false);
  assert.equal(plan.stages.find(stage=>stage.name==='scene_layout').status,'ready');
  assert.equal(JSON.stringify(project),before);
});
test('QC repair proposals are revision-bound and non-mutating', async () => {
  const report={schemaVersion:1,findings:[{type:'possible_flicker',frame:2,severity:'medium'},{type:'motion_jump',frame:3,severity:'medium'}]};
  const result=await call('tools/call',{name:'studio_quality_repair_plan',arguments:{report,sceneRevision:'p1:s1:r1'}});
  assert.equal(result.body.result.isError,false);
  const plan=JSON.parse(result.body.result.content[0].text);
  assert.equal(plan.automaticMutation,false);
  assert.equal(plan.sceneRevision,'p1:s1:r1');
  assert.equal(plan.proposals.length,2);
});
test('MCP edge endpoint rejects malformed payloads and unsupported methods', async () => {
  const wrong=await worker.fetch(new Request('https://rim-mcp.test/mcp',{method:'GET'}));
  assert.equal(wrong.status,405);
  const bad=await worker.fetch(new Request('https://rim-mcp.test/mcp',{method:'POST',headers:{'content-type':'application/json'},body:'{bad'}));
  assert.equal(bad.status,400);
});

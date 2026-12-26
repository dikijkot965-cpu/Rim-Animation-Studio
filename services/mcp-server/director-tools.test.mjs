import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'rim-director-tools-'));
process.env.RIM_PROJECT_DIR = root;
const { callTool, tools } = await import('./server.mjs?director-tools-test=' + Date.now());
const fixture = JSON.parse(await readFile(new URL('../../fixtures/first-test-cartoon.rimanim', import.meta.url), 'utf8'));
const filename = 'director-fixture.rimanim';
await writeFile(join(root, filename), JSON.stringify(fixture));
after(async () => { await rm(root, { recursive: true, force: true }); });

test('MCP exposes AI Director and QC proposal tools as read-only operations', async () => {
  assert.ok(tools.some(tool => tool.name === 'studio_ai_director_plan'));
  assert.ok(tools.some(tool => tool.name === 'studio_quality_repair_plan'));
  const plan = await callTool('studio_ai_director_plan', { name: filename, sceneId: fixture.scenes[0].id });
  assert.equal(plan.mode, 'deterministic-orchestration');
  assert.equal(plan.automaticMutation, false);
  const revision = 'a'.repeat(64);
  const report = { schemaVersion: 1, sceneRevision: revision, findings: [{ type: 'possible_flicker', frame: 2, severity: 'medium' }] };
  const repairs = await callTool('studio_quality_repair_plan', { reportJson: JSON.stringify(report), sceneRevision: revision });
  assert.equal(repairs.automaticMutation, false);
  assert.equal(repairs.proposals.length, 1);
});

test('MCP QC proposal tool rejects malformed or oversized reports', async () => {
  await assert.rejects(callTool('studio_quality_repair_plan', { reportJson: '{bad', sceneRevision: 'a'.repeat(64) }), /valid JSON/);
  await assert.rejects(callTool('studio_quality_repair_plan', { reportJson: JSON.stringify({ schemaVersion: 2, sceneRevision: 'a'.repeat(64), findings: [] }), sceneRevision: 'a'.repeat(64) }), /schemaVersion/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('MCP production image includes the Node audio renderer and its runtime dependencies', async () => {
  const dockerfile = await readFile(new URL('../services/mcp-server/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /\/app\/src\/audio/);
  assert.match(dockerfile, /src\/audio\/audioEffects\.mjs/);
  assert.match(dockerfile, /src\/audio\/audioDspNode\.mjs/);
  assert.match(dockerfile, /src\/audio\/audioExportNode\.mjs/);
  assert.match(dockerfile, /src\/animation\/constraints\.mjs/, 'headless renderer imports the shared rig constraint evaluator');
});

test('Render Worker production image includes the headless renderer rig constraint dependency', async () => {
  const dockerfile = await readFile(new URL('../services/render-worker/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /\/app\/src\/animation/);
  assert.match(dockerfile, /src\/animation\/constraints\.mjs/);
  assert.match(dockerfile, /services\/mcp-server\/headlessRenderer\.mjs/);
});

test('MCP Compose supports least-privilege credentials without requiring admin', async () => {
  const compose = await readFile(new URL('../compose.mcp.yml', import.meta.url), 'utf8');
  assert.match(compose, /RIM_MCP_TOKEN:\s*\$\{RIM_MCP_TOKEN:-\}/);
  assert.match(compose, /RIM_MCP_READ_TOKEN:\s*\$\{RIM_MCP_READ_TOKEN:-\}/);
  assert.match(compose, /RIM_MCP_WRITE_TOKEN:\s*\$\{RIM_MCP_WRITE_TOKEN:-\}/);
  assert.doesNotMatch(compose, /RIM_MCP_TOKEN:\s*\$\{RIM_MCP_TOKEN:\?/);
});

test('MCP environment example provides distinct read/write secrets and makes admin optional', async () => {
  const example = await readFile(new URL('../.env.mcp.example', import.meta.url), 'utf8');
  assert.match(example, /^RIM_MCP_READ_TOKEN=.+$/m);
  assert.match(example, /^RIM_MCP_WRITE_TOKEN=.+$/m);
  assert.match(example, /^# RIM_MCP_TOKEN=.+$/m);
  assert.doesNotMatch(example, /^RIM_MCP_TOKEN=.+$/m);
  assert.match(example, /^RIM_MCP_ALLOWED_ORIGINS=https:\/\//m);
});


test('MCP verification stays green when optional Supabase deployment credentials are absent', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.match(workflow, /verify-mcp:/);
  assert.match(workflow, /deploy-mcp:\s*\n\s+needs:\s+verify-mcp/);
  assert.match(workflow, /if: env\.SUPABASE_ACCESS_TOKEN != ''/);
  assert.match(workflow, /if: env\.SUPABASE_ACCESS_TOKEN == ''/);
  assert.match(workflow, /automatic deployment was \*\*skipped\*\*/i);
});


test('remote MCP deployment syncs the rig constraint module used by the headless renderer', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.match(workflow, /cp src\/animation\/constraints\.mjs supabase\/functions\/studio-mcp\/_shared\/src\/animation\/constraints\.mjs/);
});

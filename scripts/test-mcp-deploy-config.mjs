import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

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

test('MCP production image copies every shared runtime module imported by server', async () => {
  const dockerfile = await readFile(new URL('../services/mcp-server/Dockerfile', import.meta.url), 'utf8');
  const server = await readFile(new URL('../services/mcp-server/server.mjs', import.meta.url), 'utf8');
  const imports = [...server.matchAll(/from\s+['"]\.\.\/\.\.\/src\/([^'"]+\.mjs)['"]/g)].map(match => match[1]);
  const copyLines = dockerfile.split(/\r?\n/).filter(line => line.startsWith('COPY'));
  for (const relativePath of imports) {
    assert.ok(copyLines.some(line => line.includes('src/' + relativePath) && line.endsWith('./src/' + relativePath)), 'Dockerfile must copy imported module: ' + relativePath);
  }
  assert.match(server, /from ['"]\.\/rigReadback\.mjs['"]/);
  assert.ok(copyLines.some(line => line.endsWith('services/mcp-server/rigReadback.mjs ./services/mcp-server/rigReadback.mjs')), 'Docker image must copy the local rig readback adapter imported by server.mjs');
  const adapter = await readFile(new URL('../services/mcp-server/rigReadback.mjs', import.meta.url), 'utf8');
  assert.match(adapter, /from ['"]\.\.\/\.\.\/src\/animation\/rigReadback\.mjs['"]/);
  assert.ok(copyLines.some(line => line.endsWith('src/animation/rigReadback.mjs ./src/animation/rigReadback.mjs')), 'Docker image must copy the shared rig evaluator to the path used by the local MCP adapter');
});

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

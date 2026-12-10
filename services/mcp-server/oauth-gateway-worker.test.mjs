import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('OAuth gateway maps standard protected-resource and authorization-server well-known paths', async () => {
  const source = await readFile(new URL('../services/mcp-server/oauth-gateway-worker.mjs', import.meta.url), 'utf8');
  assert.match(source, /\/\.well-known\/oauth-protected-resource\/mcp/);
  assert.match(source, /\/\.well-known\/oauth-authorization-server\/mcp/);
  assert.match(source, /UPSTREAM \+ suffix/);
  assert.match(source, /pathname\.startsWith\(MCP_PREFIX \+ '\/'\)/);
});

test('OAuth gateway keeps the MCP endpoint path stable and proxies OAuth routes', async () => {
  const source = await readFile(new URL('../services/mcp-server/oauth-gateway-worker.mjs', import.meta.url), 'utf8');
  assert.match(source, /const MCP_PREFIX = '\/mcp'/);
  assert.match(source, /pathname\.slice\(MCP_PREFIX\.length\)/);
  assert.match(source, /redirect: 'manual'/);
});

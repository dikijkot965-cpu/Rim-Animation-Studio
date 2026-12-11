import test from 'node:test';
import assert from 'node:assert/strict';
import gateway, { resolveUpstreamTarget } from '../services/mcp-server/oauth-gateway.mjs';

const upstream = 'https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp';

test('gateway forwards the public MCP path and OAuth routes to Supabase Edge Function', () => {
  assert.equal(resolveUpstreamTarget('/mcp'), upstream);
  assert.equal(resolveUpstreamTarget('/mcp/'), upstream + '/');
  assert.equal(resolveUpstreamTarget('/mcp/oauth/authorize?client_id=x'), upstream + '/oauth/authorize?client_id=x');
  assert.equal(resolveUpstreamTarget('/mcp/oauth/token'), upstream + '/oauth/token');
  assert.equal(resolveUpstreamTarget('/mcp/oauth/register'), upstream + '/oauth/register');
});

test('gateway maps RFC 9728 and RFC 8414 path-specific metadata to the Edge Function', () => {
  assert.equal(resolveUpstreamTarget('/.well-known/oauth-protected-resource/mcp'), upstream + '/.well-known/oauth-protected-resource');
  assert.equal(resolveUpstreamTarget('/.well-known/oauth-authorization-server/mcp'), upstream + '/.well-known/oauth-authorization-server');
});

test('gateway refuses unknown paths rather than proxying arbitrary upstream routes', () => {
  assert.equal(resolveUpstreamTarget('/auth/v1/token'), null);
  assert.equal(resolveUpstreamTarget('/admin'), null);
  assert.equal(resolveUpstreamTarget('/mcp-extra'), null);
});

test('deployed OAuth gateway serves the authorization document as UTF-8 HTML', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<!doctype html><html lang="ru"><title>Вход в RIM</title></html>', {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
  try {
    const response = await gateway.fetch(new Request('https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/authorize?client_id=test'));
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await response.text(), /Вход в RIM/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

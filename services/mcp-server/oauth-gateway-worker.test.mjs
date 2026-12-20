import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { upstreamPath, resolveUpstreamTarget } from './oauth-gateway-worker.mjs';

test('OAuth gateway maps standard protected-resource and authorization-server well-known paths', () => {
  assert.equal(upstreamPath('/.well-known/oauth-protected-resource/mcp'), '/.well-known/oauth-protected-resource');
  assert.equal(upstreamPath('/.well-known/oauth-authorization-server/mcp'), '/.well-known/oauth-authorization-server');
  assert.equal(upstreamPath('/mcp/.well-known/oauth-authorization-server'), '/.well-known/oauth-authorization-server');
  assert.equal(upstreamPath('/mcp/oauth/token'), '/oauth/token');
  assert.equal(upstreamPath('/mcp'), '');
  assert.equal(upstreamPath('/not-mcp'), null);
  assert.equal(resolveUpstreamTarget('/mcp/oauth/token', '?a=1'), 'https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp/oauth/token?a=1');
  assert.equal(resolveUpstreamTarget('/not-mcp'), null);
});


test('OAuth gateway health endpoint probes the actual upstream instead of reporting a false green', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async url => {
      assert.equal(String(url), 'https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp');
      return new Response('ready', { status: 200 });
    };
    const healthy = await worker.fetch(new Request('https://rim-studio-mcp-oauth.dikijkot965.workers.dev/healthz'));
    assert.equal(healthy.status, 200);
    assert.equal((await healthy.json()).upstream, 'reachable');

    globalThis.fetch = async () => new Response('unavailable', { status: 503 });
    const degraded = await worker.fetch(new Request('https://rim-studio-mcp-oauth.dikijkot965.workers.dev/healthz'));
    assert.equal(degraded.status, 503);
    assert.equal((await degraded.json()).status, 'degraded');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OAuth gateway forwards method, request body, headers and preserves upstream response', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async request => {
    captured = request;
    return new Response('{"ok":true}', { status: 201, headers: { 'content-type': 'application/json' } });
  };
  try {
    const request = new Request('https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/register?mode=test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-client' },
      body: '{"client_name":"test"}',
    });
    const response = await worker.fetch(request);
    assert.equal(response.status, 201);
    assert.equal(await response.text(), '{"ok":true}');
    assert.equal(captured.url, 'https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp/oauth/register?mode=test');
    assert.equal(captured.method, 'POST');
    assert.equal(captured.headers.get('authorization'), 'Bearer test-client');
    assert.equal(await captured.text(), '{"client_name":"test"}');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OAuth authorize HTML is always served as UTF-8 HTML, even if upstream labels it as JSON', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<!doctype html><html lang="ru"><title>Вход в RIM</title></html>', {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
  try {
    const response = await worker.fetch(new Request('https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/authorize?client_id=test'));
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await response.text(), /Вход в RIM/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

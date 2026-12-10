import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveUpstreamTarget } from '../services/mcp-server/oauth-gateway.mjs';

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

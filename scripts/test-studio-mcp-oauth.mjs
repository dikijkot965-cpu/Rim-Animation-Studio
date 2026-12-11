import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAuthorizationHtml, isAllowedRedirectUri, normalizeScopes, pkceS256,
  randomOpaqueToken, requiredScopeForTool, sha256Hex,
} from '../supabase/functions/studio-mcp/oauth.mjs';

test('opaque credentials are random URL-safe tokens and only hashes are persisted', async () => {
  const token = randomOpaqueToken('rim_oat_');
  assert.match(token, /^rim_oat_[A-Za-z0-9_-]{43}$/);
  assert.match(await sha256Hex(token), /^[0-9a-f]{64}$/);
  assert.notEqual(await sha256Hex(token), token);
});

test('OAuth redirect URI policy rejects insecure and ambiguous destinations', () => {
  assert.equal(isAllowedRedirectUri('https://grok.com/oauth/callback'), true);
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:4321/callback'), true);
  assert.equal(isAllowedRedirectUri('http://example.com/callback'), false);
  assert.equal(isAllowedRedirectUri('javascript:alert(1)'), false);
  assert.equal(isAllowedRedirectUri('https://user:pass@example.com/callback'), false);
  assert.equal(isAllowedRedirectUri('https://example.com/callback#fragment'), false);
});

test('scope normalization allows only explicit RIM permissions', () => {
  assert.deepEqual(normalizeScopes('studio:read studio:render studio:read'), ['studio:read', 'studio:render']);
  assert.deepEqual(normalizeScopes(''), ['studio:read']);
  assert.throws(() => normalizeScopes('admin:all'), /Unsupported OAuth scope/);
});

test('PKCE accepts S256 only and rejects malformed verifiers', async () => {
  const verifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
  const challenge = await pkceS256(verifier);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await pkceS256('too-short'), false);
  assert.equal(await pkceS256('a'.repeat(129)), false);
});

test('MCP tool permission classification follows read, write and render boundaries', () => {
  assert.equal(requiredScopeForTool('studio_read_project'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_validate_video_export'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_write_project'), 'studio:write');
  assert.equal(requiredScopeForTool('studio_create_drawing_object'), 'studio:write');
  assert.equal(requiredScopeForTool('studio_enqueue_scene_render'), 'studio:render');
  assert.equal(requiredScopeForTool('studio_get_render_job'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_cancel_render_job'), 'studio:render');
  assert.equal(requiredScopeForTool('studio_enqueue_render'), 'studio:render');
  assert.equal(requiredScopeForTool('studio_delete_drawing_object'), 'studio:write');
  assert.equal(requiredScopeForTool('unknown_tool'), 'studio:write');
});

test('authorization consent page escapes the client label and binds the request to RIM Auth', () => {
  const html = buildAuthorizationHtml({
    clientName: '<img src=x onerror=alert(1)>',
    scopes: ['studio:read', 'studio:write'],
    params: { client_id: 'client', redirect_uri: 'https://grok.com/callback', code_challenge: 'x'.repeat(43) },
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'sb_publishable_test',
    decisionUrl: 'https://example.supabase.co/functions/v1/studio-mcp/oauth/authorize/decision',
    redirectUri: 'https://grok.com/callback?return=<script>',
  });
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
  assert.match(html, /Продолжить через RIM Auth/);
  assert.match(html, /rim_mcp_oauth=/);
  assert.match(html, /studio:read/);
  assert.match(html, /Telegram/);
  assert.match(html, /секретную фразу/);
  assert.doesNotMatch(html, /type="password"/);
  assert.equal(html.includes('/auth/v1/token'), false);
});

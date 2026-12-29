import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authenticateRimUser, buildAuthorizationHtml, isAllowedRedirectUri, normalizeScopes, pkceS256,
  buildToolScopeMap, filterToolsByScopes, MCP_TOOL_SCOPE_MAP, randomOpaqueToken, requiredScopeForTool, sha256Hex,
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
  assert.equal(requiredScopeForTool('unknown_tool'), null);
  assert.equal(requiredScopeForTool('studio_future_unclassified_tool'), null);
  assert.equal(requiredScopeForTool('toString'), null);
  assert.equal(requiredScopeForTool('constructor'), null);
  assert.equal(requiredScopeForTool('studio_analyze_scene_quality'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_review_pack'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_list_queued_jobs'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_capabilities'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_audio_voiceover_status'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_audio_read_timeline'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_audio_read_lipsync'), 'studio:read');
  assert.equal(requiredScopeForTool('studio_audio_update_clip'), 'studio:write');
  assert.equal(requiredScopeForTool('studio_audio_attach_voiceover'), 'studio:write');
});

test('tools/list filtering exposes only explicitly granted capabilities', () => {
  const tools = [
    { name: 'studio_read_project' },
    { name: 'studio_write_project' },
    { name: 'studio_enqueue_scene_render' },
    { name: 'unknown_tool' },
    { name: 'future_unregistered_tool' },
  ];
  assert.deepEqual(filterToolsByScopes(tools, ['studio:read']), [tools[0]]);
  assert.deepEqual(filterToolsByScopes(tools, ['studio:render']), [tools[2]]);
  assert.deepEqual(filterToolsByScopes(tools, ['studio:read', 'studio:write']), [tools[0], tools[1]]);
  assert.deepEqual(filterToolsByScopes(tools, []), []);
  assert.deepEqual(filterToolsByScopes(tools, ['invalid:scope', 'studio:read']), [tools[0]]);
  assert.deepEqual(filterToolsByScopes(null, ['studio:read']), []);
});

test('every advertised MCP tool has an explicit least-privilege scope classification', async () => {
  const { MCP_TOOLS } = await import('../supabase/functions/studio-mcp/core.mjs');
  assert.ok(MCP_TOOLS.length >= 54, 'tool registry should not shrink without an explicit migration');
  for (const tool of MCP_TOOLS) {
    assert.ok(
      ['studio:read', 'studio:write', 'studio:render'].includes(requiredScopeForTool(tool.name)),
      'MCP tool must have an explicit scope: ' + tool.name,
    );
  }
  assert.equal(requiredScopeForTool('studio_future_unclassified_tool'), null);
  assert.equal(requiredScopeForTool('unknown_tool'), null);
  assert.equal(requiredScopeForTool(undefined), null);
  assert.deepEqual(
    filterToolsByScopes([{ name: 'unknown_tool' }, { name: 'studio_read_project' }], ['studio:read', 'studio:write']),
    [{ name: 'studio_read_project' }],
  );
});

test('new MCP tools automatically enter the connector registry with write-only default scope', () => {
  assert.deepEqual(buildToolScopeMap([{ name: 'studio_future_editor_command' }]), {
    studio_future_editor_command: 'studio:write',
  });
  assert.throws(() => buildToolScopeMap([{ name: 'studio_duplicate' }, { name: 'studio_duplicate' }]), /Duplicate MCP tool name/);
  assert.throws(() => buildToolScopeMap([{ name: 'future_tool' }]), /studio_<snake_case>/);
});

test('OAuth scope map is a complete one-to-one classification of the remote MCP surface', async () => {
  const { MCP_TOOLS } = await import('../supabase/functions/studio-mcp/core.mjs');
  const toolNames = MCP_TOOLS.map(tool => tool.name).sort();
  const classifiedNames = Object.keys(MCP_TOOL_SCOPE_MAP).sort();
  assert.deepEqual(classifiedNames, toolNames);
  assert.equal(new Set(classifiedNames).size, classifiedNames.length);
  assert.equal(Object.values(MCP_TOOL_SCOPE_MAP).filter(scope => scope === 'studio:read').length, 31);
  assert.equal(Object.values(MCP_TOOL_SCOPE_MAP).filter(scope => scope === 'studio:write').length, MCP_TOOLS.length - 31 - 3);
  assert.equal(Object.values(MCP_TOOL_SCOPE_MAP).filter(scope => scope === 'studio:render').length, 3);
  assert.equal(requiredScopeForTool('toString'), null);
  assert.equal(requiredScopeForTool('constructor'), null);
});

test('authorization consent page escapes the client label and carries only public OAuth request data', () => {
  const params = {
    client_id: 'client',
    redirect_uri: 'https://grok.com/callback',
    state: 'state-value',
    code_challenge: 'x'.repeat(43),
    code_challenge_method: 'S256',
    scope: 'studio:read studio:write studio:render',
    resource: 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp',
  };
  const clientName = '<img src=x onerror=alert(1)>';
  const html = buildAuthorizationHtml({ clientName, scopes: ['studio:read', 'studio:write', 'studio:render'], params });
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
  assert.match(html, /Продолжить через RIM Auth/);
  assert.match(html, /rim_mcp_oauth=/);
  assert.match(html, /studio:read/);
  assert.match(html, /кадров и аудиодорожек/);
  assert.match(html, /ассетов и аудиомикшера/);
  assert.match(html, /микширование звука/);
  assert.match(html, /Telegram/);
  assert.match(html, /class="card"/);
  assert.match(html, /class="permissions"/);
  assert.match(html, /prefers-reduced-motion/);
  assert.match(html, /focus-visible/);
  assert.match(html, /Защищённое соединение/);
  assert.match(html, /секретная фраза/);
  assert.doesNotMatch(html, /type="password"/);
  assert.equal(html.includes('/auth/v1/token'), false);

  const match = html.match(/href="https:\/\/dikijkot965-cpu\.github\.io\/Rim\/\?rim_mcp_oauth=([^"]+)"/);
  assert.ok(match, 'RIM Auth handoff link is present');
  const encoded = decodeURIComponent(match[1]);
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
  const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  assert.equal(payload.client_id, params.client_id);
  assert.equal(payload.redirect_uri, params.redirect_uri);
  assert.equal(payload.state, params.state);
  assert.equal(payload.code_challenge, params.code_challenge);
  assert.equal(payload.client_name, clientName);
  assert.equal('access_token' in payload, false);
});


test('OAuth consent validates the RIM Messenger JWT against the RIM Auth project, not the Studio data project', async () => {
  let request;
  const userId = '123e4567-e89b-42d3-a456-426614174000';
  const user = await authenticateRimUser('rim-access-jwt', async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({ id: userId, aud: 'authenticated' }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  });
  assert.equal(user.id, userId);
  assert.equal(request.url, 'https://xxvcsaomkyknudoaixbs.supabase.co/auth/v1/user');
  assert.equal(request.init.headers.authorization, 'Bearer rim-access-jwt');
  assert.equal(request.init.headers.apikey, 'sb_publishable_8uEQ0o-7uF66sPZi8EVp5g_SDHXXJx0');
  assert.equal(request.init.cache, 'no-store');
});

test('OAuth consent rejects expired or malformed RIM sessions and fails closed on upstream errors', async () => {
  assert.equal(await authenticateRimUser('', async () => { throw new Error('must not fetch'); }), null);
  assert.equal(await authenticateRimUser('expired', async () => new Response('{}', { status: 401 })), null);
  assert.equal(await authenticateRimUser('malformed-user', async () => new Response(JSON.stringify({ id: 'not-a-uuid' }), { status: 200 })), null);
  await assert.rejects(
    authenticateRimUser('valid-looking', async () => new Response('{}', { status: 503 })),
    /HTTP 503/
  );
});

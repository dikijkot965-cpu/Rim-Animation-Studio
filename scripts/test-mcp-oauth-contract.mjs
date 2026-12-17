import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildAuthorizationHtml } from '../supabase/functions/studio-mcp/oauth.mjs';

const edge = readFileSync(new URL('../supabase/functions/studio-mcp/index.ts', import.meta.url), 'utf8');
const oauth = readFileSync(new URL('../supabase/functions/studio-mcp/oauth.mjs', import.meta.url), 'utf8');
const gateway = readFileSync(new URL('../services/mcp-server/oauth-gateway.mjs', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../docs/MCP_GROK_SETUP_RU.md', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../src/editor/CloudSyncPanel.tsx', import.meta.url), 'utf8');

test('MCP server advertises the public Cloudflare resource and OAuth issuer', () => {
  assert.match(edge, /MCP_RESOURCE_URL = 'https:\/\/rim-studio-mcp-oauth\.dikijkot965\.workers\.dev\/mcp'/);
  assert.match(edge, /MCP_RESOURCE_METADATA_URL = 'https:\/\/rim-studio-mcp-oauth\.dikijkot965\.workers\.dev\/\.well-known\/oauth-protected-resource\/mcp'/);
  assert.match(edge, /authorization_servers:\s*\[OAUTH_ISSUER\]/);
  assert.match(edge, /WWW-Authenticate/);
  assert.match(edge, /resource_metadata=/);
  assert.match(edge, /method === 'tools\/call'/);
  assert.match(edge, /method === 'tools\/list'/);
  assert.match(edge, /filterToolsByScopes/);
  assert.equal((edge.match(/filterToolsByScopes\(resultRecord\.tools, oauthScopes\)/g) ?? []).length, 1);
  assert.match(edge, /script-src 'none'/);
  assert.match(edge, /connect-src 'none'/);
  assert.match(edge, /X-Content-Type-Options/);
  assert.match(oauth, /export function filterToolsByScopes/);
  for (const name of ['studio_project_summary','studio_ai_director_plan','studio_quality_repair_plan','studio_list_motion_clips','studio_task_status']) {
    assert.match(oauth, new RegExp("'" + name + "'"));
  }
  const readToolsBlock = oauth.slice(oauth.indexOf('const READ_TOOLS = new Set(['), oauth.indexOf(']);', oauth.indexOf('const READ_TOOLS = new Set([')));
  const writeToolsBlock = oauth.slice(oauth.indexOf('const WRITE_TOOLS = new Set(['), oauth.indexOf(']);', oauth.indexOf('const WRITE_TOOLS = new Set([')));
  assert.ok(writeToolsBlock.includes("'studio_batch_raster_strokes'"), 'batched raster writes must require studio:write');
  for (const name of ['studio_project_summary','studio_ai_director_plan','studio_quality_repair_plan','studio_list_motion_clips']) {
    assert.ok(readToolsBlock.includes("'" + name + "'"), name + ' must require studio:read');
  }

  assert.match(edge, /oauth\/connections/);
  assert.match(edge, /revoked_at/);
  assert.match(edge, /access_expires_at/);
  assert.match(edge, /requestedScopes\.includes\(scope\)/);
});

test('RIM Auth handoff page is generated server-side and the server validates consent decisions', () => {
  assert.match(oauth, /buildAuthorizationHtml/);
  assert.match(oauth, /studio:read/);
  assert.match(oauth, /studio:write/);
  assert.match(oauth, /studio:render/);
  assert.match(oauth, /escapeHtml\(clientName/);
  assert.match(oauth, /escapeHtml\(loginUrl/);
  assert.match(oauth, /Продолжить через RIM Auth/);
  assert.match(edge, /code_challenge_method/);
  assert.match(edge, /body\.approve !== true/);
  assert.match(edge, /requestedScopes\.includes\(scope\)/);
});

test('Cloudflare gateway proxies MCP and standards-based well-known metadata paths', () => {
  assert.match(gateway, /UPSTREAM = 'https:\/\/rmfjdzlybnuxywnqhcaj\.supabase\.co\/functions\/v1\/studio-mcp'/);
  assert.match(gateway, /MCP_PREFIX = '\/mcp'/);
  assert.match(gateway, /oauth-protected-resource\/mcp/);
  assert.match(gateway, /oauth-authorization-server\/mcp/);
  assert.match(gateway, /redirect: 'manual'/);
});

test('Grok setup and RIM UI expose only the one-click public endpoint', () => {
  const endpoint = 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp';
  assert.ok(guide.includes(endpoint));
  assert.ok(panel.includes(endpoint));
  assert.match(panel, /Подключённые AI-приложения/);
  assert.match(panel, /revokeOAuthConnection/);
  assert.match(panel, /Обновить список/);
  assert.match(guide, /Dynamic Client Registration/);
  assert.doesNotMatch(guide, /apikey header/i);
  assert.doesNotMatch(guide, /paste.*Bearer/i);
});


test('RIM Auth identities are external principals, not rows in the Studio Supabase auth.users table', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261216142709_external_rim_auth_identity.sql', import.meta.url), 'utf8');
  for (const constraint of [
    'rim_mcp_oauth_codes_owner_id_fkey',
    'rim_mcp_oauth_tokens_owner_id_fkey',
    'rim_project_heads_owner_id_fkey',
    'rim_project_revisions_owner_id_fkey',
    'rim_studio_mcp_tasks_owner_id_fkey',
  ]) assert.match(migration, new RegExp('drop constraint if exists ' + constraint));
  assert.match(migration, /RIM Messenger Auth project/i);
  assert.match(migration, /service_role/i);
});

test('OAuth authorization landing page clearly identifies the callback and presents a responsive consent flow', () => {
  const html = buildAuthorizationHtml({
    clientName: 'Grok',
    scopes: ['studio:read', 'studio:write', 'studio:render'],
    params: {
      client_id: 'client', redirect_uri: 'https://grok.com/connectors-oauth-exchange-code/',
      state: 'state', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256',
      scope: 'studio:read studio:write studio:render',
      resource: 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp',
    },
  });
  assert.match(html, /RIM · SECURE AUTHORIZATION/);
  assert.match(html, /grok\.com\/connectors-oauth-exchange-code/);
  assert.match(html, /OAuth 2\.1 · PKCE S256/);
  assert.match(html, /@media\(max-width:480px\)/);
  assert.match(html, /Продолжить через RIM Auth/);
  assert.doesNotMatch(html, /type="password"/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const edge = readFileSync(new URL('../supabase/functions/studio-mcp/index.ts', import.meta.url), 'utf8');
const oauth = readFileSync(new URL('../supabase/functions/studio-mcp/oauth.mjs', import.meta.url), 'utf8');
const gateway = readFileSync(new URL('../services/mcp-server/oauth-gateway.mjs', import.meta.url), 'utf8');
const bridge = readFileSync(new URL('../src/application/rim-mcp-oauth-bridge.js', import.meta.url), 'utf8');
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
  assert.match(edge, /oauth\/connections/);
  assert.match(edge, /revoked_at/);
  assert.match(edge, /access_expires_at/);
  assert.match(edge, /requestedScopes\.includes\(scope\)/);
});

test('RIM Auth consent UI requests explicit scopes and the server validates the decision', () => {
  assert.match(oauth, /buildAuthorizationHtml/);
  assert.match(oauth, /studio:read/);
  assert.match(oauth, /studio:write/);
  assert.match(oauth, /studio:render/);
  assert.match(oauth, /escapeHtml\(clientName/);
  assert.match(oauth, /escapeHtml\(loginUrl/);
  assert.match(oauth, /Продолжить через RIM Auth/);
  assert.match(oauth, /code_challenge_method/);
  assert.match(bridge, /function showConsent/);
  assert.match(bridge, /const approve = element/);
  assert.match(bridge, /const deny = element/);
  assert.match(bridge, /approvedScopes/);
  assert.match(bridge, /Разрешить/);
  assert.match(bridge, /Отказать/);
  assert.match(edge, /body\.approve !== true/);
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

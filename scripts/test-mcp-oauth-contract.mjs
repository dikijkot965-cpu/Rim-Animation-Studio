import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const edge = readFileSync(new URL('../supabase/functions/studio-mcp/index.ts', import.meta.url), 'utf8');
const consent = readFileSync(new URL('../public/oauth.html', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../docs/MCP_GROK_SETUP_RU.md', import.meta.url), 'utf8');

test('remote MCP advertises Supabase OAuth protected-resource metadata', () => {
  assert.match(edge, /\.well-known\/oauth-protected-resource/);
  assert.match(edge, /authorization_servers:\s*\[OAUTH_AUTHORIZATION_SERVER\]/);
  assert.match(edge, /WWW-Authenticate/);
  assert.match(edge, /resource_metadata=/);
  assert.match(edge, /auth\.getUser\(bearer\)/);
});

test('RIM consent page authenticates and explicitly approves or denies', () => {
  assert.match(consent, /signInWithPassword/);
  assert.match(consent, /getAuthorizationDetails/);
  assert.match(consent, /approveAuthorization/);
  assert.match(consent, /denyAuthorization/);
  assert.match(consent, /Пароль и ключи не передаются Grok/);
  assert.doesNotMatch(consent, /sb_secret_|service_role/i);
});

test('Grok setup guide uses one endpoint and removes manual header setup', () => {
  assert.match(guide, /MCP Server URL/);
  assert.match(guide, /Dynamic Client Registration/);
  assert.match(guide, /oauth\.html/);
  assert.doesNotMatch(guide, /Дополнительный HTTP header: `apikey`/);
  assert.doesNotMatch(guide, /Authentication: Bearer token/);
});

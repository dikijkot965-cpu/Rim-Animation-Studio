import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beginRimStudioOAuth,
  callRimStudioTool,
  completeRimStudioOAuth,
  readRimStudioOAuthSession,
} from '../src/storage/rimStudioOAuth.mjs';

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

const endpoint = 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp';
const response = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});

test('RIM ID login registers a public PKCE client and redirects without putting secrets in the URL', async () => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  let assigned = '';
  let registration;
  const url = await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://dikijkot965-cpu.github.io', pathname: '/Rim-Animation-Studio/', assign(value) { assigned = value; } },
    fetchImpl: async (target, init) => {
      assert.equal(target, endpoint + '/oauth/register');
      registration = JSON.parse(init.body);
      return response({ client_id: 'rim_client_test', redirect_uris: registration.redirect_uris }, 201);
    },
  });
  const authorize = new URL(url);
  assert.equal(assigned, url);
  assert.equal(registration.client_name, 'RIM Animation Studio Web');
  assert.equal(registration.redirect_uris[0], 'https://dikijkot965-cpu.github.io/Rim-Animation-Studio/');
  assert.equal(authorize.searchParams.get('client_id'), 'rim_client_test');
  assert.equal(authorize.searchParams.get('scope'), 'studio:read');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.match(authorize.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(authorize.searchParams.get('resource'), endpoint);
  assert.equal(authorize.searchParams.has('code_verifier'), false);
  assert.equal(localStorage.getItem('rim.studio.oauth.client.v1'), 'rim_client_test');
  assert.ok(sessionStorage.getItem('rim.studio.oauth.pending.v1'));
});

test('RIM ID callback exchanges the one-time code and stores only the short-lived browser session', async () => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://studio.example', pathname: '/', assign() {} },
    fetchImpl: async () => response({ client_id: 'rim_client_test' }, 201),
  });
  const pending = JSON.parse(sessionStorage.getItem('rim.studio.oauth.pending.v1'));
  let submitted;
  let cleaned = '';
  const session = await completeRimStudioOAuth({
    sessionStorage,
    location: { origin: 'https://studio.example', pathname: '/', hash: '', href: 'https://studio.example/?code=one-time-code&state=' + pending.state + '&iss=' + encodeURIComponent(endpoint) },
    history: { replaceState(_state, _title, url) { cleaned = url; } },
    fetchImpl: async (url, init) => {
      assert.equal(url, endpoint + '/oauth/token');
      submitted = new URLSearchParams(init.body);
      return response({ access_token: 'rim_oat_access', refresh_token: 'rim_ort_refresh', expires_in: 3600, scope: 'studio:read' });
    },
  });
  assert.equal(submitted.get('grant_type'), 'authorization_code');
  assert.equal(submitted.get('code'), 'one-time-code');
  assert.equal(submitted.get('code_verifier'), pending.verifier);
  assert.equal(submitted.get('client_id'), 'rim_client_test');
  assert.equal(cleaned, 'https://studio.example/');
  assert.equal(session.accessToken, 'rim_oat_access');
  assert.equal(readRimStudioOAuthSession(sessionStorage).refreshToken, 'rim_ort_refresh');
  assert.equal(sessionStorage.getItem('rim.studio.oauth.pending.v1'), null);
});

test('RIM ID OAuth rejects a callback with a mismatched state', async () => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://studio.example', pathname: '/', assign() {} },
    fetchImpl: async () => response({ client_id: 'rim_client_test' }, 201),
  });
  let cleaned = '';
  await assert.rejects(completeRimStudioOAuth({
    sessionStorage,
    location: { origin: 'https://studio.example', pathname: '/', hash: '', href: 'https://studio.example/?code=x&state=wrong&iss=' + encodeURIComponent(endpoint) },
    history: { replaceState(_state, _title, url) { cleaned = url; } },
    fetchImpl: async () => { throw new Error('must not exchange an invalid state'); },
  }), /state не совпадает/);
  assert.equal(cleaned, 'https://studio.example/');
  assert.notEqual(sessionStorage.getItem('rim.studio.oauth.pending.v1'), null, 'a mismatched callback must not consume the legitimate pending request');
});

test('MCP project listing uses the RIM OAuth bearer and parses the tool result', async () => {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem('rim.studio.oauth.session.v1', JSON.stringify({
    accessToken: 'rim_oat_access', refreshToken: 'rim_ort_refresh', clientId: 'rim_client_test',
    scope: 'studio:read', expiresAt: Date.now() + 300_000,
  }));
  let request;
  const result = await callRimStudioTool('studio_list_projects', {}, {
    sessionStorage,
    fetchImpl: async (url, init) => {
      request = { url, init };
      return response({ jsonrpc: '2.0', id: 'rim-studio-web', result: { content: [{ type: 'text', text: JSON.stringify([{ name: 'scene.rimanim', revision_id: 'rev-1' }]) }], isError: false } });
    },
  });
  assert.equal(request.url, endpoint);
  assert.equal(request.init.headers.authorization, 'Bearer rim_oat_access');
  assert.equal(JSON.parse(request.init.body).params.name, 'studio_list_projects');
  assert.deepEqual(result, [{ name: 'scene.rimanim', revision_id: 'rev-1' }]);
});

test('expired RIM OAuth access tokens rotate through the refresh endpoint before MCP calls', async () => {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem('rim.studio.oauth.session.v1', JSON.stringify({
    accessToken: 'rim_oat_old', refreshToken: 'rim_ort_old', clientId: 'rim_client_test',
    scope: 'studio:read', expiresAt: Date.now() + 1000,
  }));
  const requests = [];
  const result = await callRimStudioTool('studio_list_projects', {}, {
    sessionStorage,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith('/oauth/token')) return response({ access_token: 'rim_oat_new', refresh_token: 'rim_ort_new', expires_in: 3600, scope: 'studio:read' });
      return response({ jsonrpc: '2.0', id: 'rim-studio-web', result: { content: [{ type: 'text', text: '[]' }], isError: false } });
    },
  });
  assert.equal(requests[0].url, endpoint + '/oauth/token');
  assert.equal(new URLSearchParams(requests[0].init.body).get('grant_type'), 'refresh_token');
  assert.equal(requests[1].init.headers.authorization, 'Bearer rim_oat_new');
  assert.deepEqual(result, []);
  assert.equal(readRimStudioOAuthSession(sessionStorage).refreshToken, 'rim_ort_new');
});

test('RIM ID browser client refuses all write and render tools even when their names are valid', async () => {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem('rim.studio.oauth.session.v1', JSON.stringify({
    accessToken: 'rim_oat_access', refreshToken: 'rim_ort_refresh', clientId: 'rim_client_test',
    scope: 'studio:read studio:write studio:render', expiresAt: Date.now() + 300_000,
  }));
  let requested = false;
  await assert.rejects(
    callRimStudioTool('studio_write_project', { name: 'scene.rimanim', project: {} }, {
      sessionStorage, fetchImpl: async () => { requested = true; return response({}); },
    }),
    /only the explicitly approved read-only project tools/,
  );
  await assert.rejects(
    callRimStudioTool('../admin', {}, { sessionStorage, fetchImpl: async () => response({}) }),
    /only the explicitly approved read-only project tools/,
  );
  assert.equal(requested, false);
});

test('RIM ID browser client rejects a session that does not contain studio:read', async () => {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem('rim.studio.oauth.session.v1', JSON.stringify({
    accessToken: 'rim_oat_access', refreshToken: 'rim_ort_refresh', clientId: 'rim_client_test',
    scope: 'studio:write', expiresAt: Date.now() + 300_000,
  }));
  let requested = false;
  await assert.rejects(
    callRimStudioTool('studio_list_projects', {}, {
      sessionStorage, fetchImpl: async () => { requested = true; return response({}); },
    }),
    /не имеет разрешения studio:read/,
  );
  assert.equal(requested, false);
});

test('RIM ID callback refuses a token response without the requested read scope', async () => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://studio.example', pathname: '/', assign() {} },
    fetchImpl: async () => response({ client_id: 'rim_client_test' }, 201),
  });
  const pending = JSON.parse(sessionStorage.getItem('rim.studio.oauth.pending.v1'));
  await assert.rejects(completeRimStudioOAuth({
    sessionStorage,
    location: { origin: 'https://studio.example', pathname: '/', hash: '', href: 'https://studio.example/?code=x&state=' + pending.state + '&iss=' + encodeURIComponent(endpoint) },
    history: { replaceState() {} },
    fetchImpl: async () => response({ access_token: 'rim_oat_access', refresh_token: 'rim_ort_refresh', expires_in: 3600, scope: 'studio:write' }),
  }), /не выдал разрешение studio:read/);
  assert.equal(readRimStudioOAuthSession(sessionStorage), null);
});


test('RIM ID client registration is renewed when the browser redirect URI changes', async () => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  let registrations = 0;
  const register = async (_url, init) => {
    registrations++;
    const body = JSON.parse(init.body);
    return response({ client_id: 'rim_client_' + registrations, redirect_uris: body.redirect_uris }, 201);
  };
  await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://studio.example', pathname: '/old/', assign() {} },
    fetchImpl: register,
  });
  await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://studio.example', pathname: '/new/', assign() {} },
    fetchImpl: register,
  });
  assert.equal(registrations, 2);
  assert.equal(localStorage.getItem('rim.studio.oauth.client.redirect.v1'), 'https://studio.example/new/');
  assert.equal(localStorage.getItem('rim.studio.oauth.client.v1'), 'rim_client_2');
});

test('disconnect revokes the refresh token on the MCP authorization server', async () => {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem('rim.studio.oauth.session.v1', JSON.stringify({
    accessToken: 'rim_oat_access', refreshToken: 'rim_ort_refresh', clientId: 'rim_client_test',
    scope: 'studio:read', expiresAt: Date.now() + 300_000,
  }));
  let request;
  const { revokeRimStudioOAuthSession } = await import('../src/storage/rimStudioOAuth.mjs');
  const revoked = await revokeRimStudioOAuthSession({
    sessionStorage,
    fetchImpl: async (url, init) => {
      request = { url, init };
      return new Response(null, { status: 200 });
    },
  });
  assert.equal(revoked, true);
  assert.equal(request.url, endpoint + '/oauth/revoke');
  assert.equal(new URLSearchParams(request.init.body).get('token'), 'rim_ort_refresh');
  assert.equal(sessionStorage.getItem('rim.studio.oauth.session.v1'), null);
});


test('RIM ID OAuth callback rejects an issuer other than the configured MCP resource', async () => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://studio.example', pathname: '/', assign() {} },
    fetchImpl: async () => response({ client_id: 'rim_client_test' }, 201),
  });
  const pending = JSON.parse(sessionStorage.getItem('rim.studio.oauth.pending.v1'));
  let exchanged = false;
  await assert.rejects(completeRimStudioOAuth({
    sessionStorage,
    location: { origin: 'https://studio.example', pathname: '/', hash: '', href: 'https://studio.example/?code=x&state=' + pending.state + '&iss=https%3A%2F%2Fevil.example' },
    history: { replaceState() {} },
    fetchImpl: async () => { exchanged = true; return response({}); },
  }), /Неизвестный издатель/);
  assert.equal(exchanged, false);
  assert.equal(readRimStudioOAuthSession(sessionStorage), null);
});

test('revoked refresh token clears the unusable browser session', async () => {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem('rim.studio.oauth.session.v1', JSON.stringify({
    accessToken: 'rim_oat_expired', refreshToken: 'rim_ort_revoked', clientId: 'rim_client_test',
    scope: 'studio:read', expiresAt: Date.now() - 1000,
  }));
  await assert.rejects(callRimStudioTool('studio_list_projects', {}, {
    sessionStorage,
    fetchImpl: async () => response({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400),
  }), /Refresh token revoked/);
  assert.equal(sessionStorage.getItem('rim.studio.oauth.session.v1'), null);
});


test('RIM ID OAuth denial callback is accepted only with the matching state', async () => {
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  await beginRimStudioOAuth({
    sessionStorage, localStorage,
    location: { origin: 'https://studio.example', pathname: '/', assign() {} },
    fetchImpl: async () => response({ client_id: 'rim_client_test' }, 201),
  });
  const pending = JSON.parse(sessionStorage.getItem('rim.studio.oauth.pending.v1'));
  let cleaned = '';
  await assert.rejects(completeRimStudioOAuth({
    sessionStorage,
    location: { origin: 'https://studio.example', pathname: '/', hash: '', href: 'https://studio.example/?error=access_denied&error_description=User%20denied&state=wrong' },
    history: { replaceState(_state, _title, url) { cleaned = url; } },
    fetchImpl: async () => { throw new Error('must not exchange an OAuth denial'); },
  }), /state не совпадает/);
  assert.notEqual(sessionStorage.getItem('rim.studio.oauth.pending.v1'), null);
  await assert.rejects(completeRimStudioOAuth({
    sessionStorage,
    location: { origin: 'https://studio.example', pathname: '/', hash: '', href: 'https://studio.example/?error=access_denied&error_description=User%20denied&state=' + pending.state },
    history: { replaceState(_state, _title, url) { cleaned = url; } },
    fetchImpl: async () => { throw new Error('must not exchange an OAuth denial'); },
  }), /User denied/);
  assert.equal(cleaned, 'https://studio.example/');
  assert.equal(sessionStorage.getItem('rim.studio.oauth.pending.v1'), null);
});

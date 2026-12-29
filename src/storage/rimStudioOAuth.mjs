export const RIM_STUDIO_MCP_ENDPOINT = 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp';
export const RIM_STUDIO_MCP_RESOURCE = RIM_STUDIO_MCP_ENDPOINT;
const CLIENT_KEY = 'rim.studio.oauth.client.v1';
const CLIENT_REDIRECT_KEY = 'rim.studio.oauth.client.redirect.v1';
const SESSION_KEY = 'rim.studio.oauth.session.v1';
const PENDING_KEY = 'rim.studio.oauth.pending.v1';
let refreshInFlight = null;
const READ_ONLY_TOOLS = new Set(['studio_list_projects', 'studio_read_project']);
function hasReadScope(scope) {
  return typeof scope === 'string' && scope.split(/\s+/).includes('studio:read');
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}
async function challengeFor(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}
function requireStorage(storage, name) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    throw new Error(name + ' storage is unavailable');
  }
  return storage;
}
function parseJson(value, label) {
  try { return JSON.parse(value); } catch { throw new Error(label + ' is malformed'); }
}
async function readJson(response, label) {
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(value.error_description ?? value.error ?? value.message ?? label + ' failed'));
  return value;
}
function getRedirectUri(location) {
  return location.origin + location.pathname;
}
function saveSession(session, storage) {
  requireStorage(storage, 'Session');
  storage.setItem(SESSION_KEY, JSON.stringify(session));
  return session;
}
function loadSession(storage) {
  const raw = requireStorage(storage, 'Session').getItem(SESSION_KEY);
  if (!raw) return null;
  const session = parseJson(raw, 'RIM ID session');
  if (typeof session.accessToken !== 'string' || typeof session.refreshToken !== 'string' ||
      typeof session.clientId !== 'string' || typeof session.expiresAt !== 'number') return null;
  return session;
}

export function readRimStudioOAuthSession(storage = globalThis.sessionStorage) {
  try { return loadSession(storage); } catch { return null; }
}
export function clearRimStudioOAuthSession(storage = globalThis.sessionStorage) {
  requireStorage(storage, 'Session').removeItem(SESSION_KEY);
}
export async function revokeRimStudioOAuthSession({
  fetchImpl = globalThis.fetch,
  sessionStorage = globalThis.sessionStorage,
} = {}) {
  const session = readRimStudioOAuthSession(sessionStorage);
  clearRimStudioOAuthSession(sessionStorage);
  if (!session?.refreshToken || typeof fetchImpl !== 'function') return false;
  const form = new URLSearchParams({ token: session.refreshToken, token_type_hint: 'refresh_token' });
  const response = await fetchImpl(RIM_STUDIO_MCP_ENDPOINT + '/oauth/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  if (!response.ok) throw new Error('RIM Studio не подтвердил отзыв токена: HTTP ' + response.status);
  return true;
}

export async function beginRimStudioOAuth({
  fetchImpl = globalThis.fetch,
  location = globalThis.location,
  sessionStorage = globalThis.sessionStorage,
  localStorage = globalThis.localStorage,
} = {}) {
  requireStorage(sessionStorage, 'Session');
  requireStorage(localStorage, 'Local');
  if (typeof fetchImpl !== 'function' || !location?.origin || !location?.pathname || typeof location.assign !== 'function') {
    throw new Error('Browser OAuth environment is unavailable');
  }
  const redirectUri = getRedirectUri(location);
  let clientId = localStorage.getItem(CLIENT_KEY);
  const registeredRedirectUri = localStorage.getItem(CLIENT_REDIRECT_KEY);
  if (!clientId || registeredRedirectUri !== redirectUri) {
    const response = await fetchImpl(RIM_STUDIO_MCP_ENDPOINT + '/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_name: 'RIM Animation Studio Web', redirect_uris: [redirectUri] }),
    });
    const registration = await readJson(response, 'RIM Studio OAuth client registration');
    if (typeof registration.client_id !== 'string' || !registration.client_id.startsWith('rim_client_')) {
      throw new Error('RIM Studio did not return a valid public OAuth client ID');
    }
    clientId = registration.client_id;
    localStorage.setItem(CLIENT_KEY, clientId);
    localStorage.setItem(CLIENT_REDIRECT_KEY, redirectUri);
  }
  const state = randomToken();
  const verifier = randomToken();
  const challenge = await challengeFor(verifier);
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, verifier, clientId, redirectUri }));
  const authorize = new URL(RIM_STUDIO_MCP_ENDPOINT + '/oauth/authorize');
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', clientId);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('scope', 'studio:read');
  authorize.searchParams.set('state', state);
  authorize.searchParams.set('code_challenge', challenge);
  authorize.searchParams.set('code_challenge_method', 'S256');
  authorize.searchParams.set('resource', RIM_STUDIO_MCP_RESOURCE);
  location.assign(authorize.toString());
  return authorize.toString();
}

export async function completeRimStudioOAuth({
  fetchImpl = globalThis.fetch,
  location = globalThis.location,
  history = globalThis.history,
  sessionStorage = globalThis.sessionStorage,
} = {}) {
  requireStorage(sessionStorage, 'Session');
  if (!location?.href) return null;
  const url = new URL(location.href);
  const code = url.searchParams.get('code');
  const oauthError = url.searchParams.get('error');
  const issuer = url.searchParams.get('iss');
  if (!code && !oauthError) return null;
  const cleanUrl = url.origin + url.pathname + url.hash;
  const pendingRaw = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  if (oauthError) {
    history?.replaceState?.(null, '', cleanUrl);
    throw new Error(url.searchParams.get('error_description') || oauthError);
  }
  if (issuer !== RIM_STUDIO_MCP_RESOURCE) {
    sessionStorage.removeItem(PENDING_KEY);
    history?.replaceState?.(null, '', cleanUrl);
    throw new Error('Неизвестный издатель RIM ID OAuth. Запрос отклонён.');
  }
  if (!pendingRaw) {
    history?.replaceState?.(null, '', cleanUrl);
    throw new Error('Не найдена ожидающая RIM ID OAuth-сессия. Начните вход заново.');
  }
  const pending = parseJson(pendingRaw, 'Pending OAuth request');
  if (url.searchParams.get('state') !== pending.state) {
    history?.replaceState?.(null, '', cleanUrl);
    throw new Error('RIM ID OAuth state не совпадает. Запрос отклонён.');
  }
  if (pending.redirectUri !== getRedirectUri(location)) {
    history?.replaceState?.(null, '', cleanUrl);
    throw new Error('Адрес возврата RIM ID OAuth изменился. Начните вход заново.');
  }
  try {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: pending.clientId,
      redirect_uri: pending.redirectUri,
      code,
      code_verifier: pending.verifier,
      resource: RIM_STUDIO_MCP_RESOURCE,
    });
    const response = await fetchImpl(RIM_STUDIO_MCP_ENDPOINT + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
    const token = await readJson(response, 'RIM ID token exchange');
    if (typeof token.access_token !== 'string' || !token.access_token.startsWith('rim_oat_') ||
        typeof token.refresh_token !== 'string' || !token.refresh_token.startsWith('rim_ort_') ||
        !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
      throw new Error('RIM Studio returned an invalid OAuth token response');
    }
    const grantedScope = String(token.scope ?? 'studio:read');
    if (!hasReadScope(grantedScope)) throw new Error('RIM ID не выдал разрешение studio:read. Повторите вход и подтвердите чтение проектов.');
    const session = saveSession({
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      clientId: pending.clientId,
      scope: grantedScope,
      expiresAt: Date.now() + token.expires_in * 1000,
    }, sessionStorage);
    history?.replaceState?.(null, '', cleanUrl);
    return session;
  } catch (error) {
    history?.replaceState?.(null, '', cleanUrl);
    throw error;
  }
}

async function refreshSession(session, fetchImpl, sessionStorage) {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: session.clientId,
    refresh_token: session.refreshToken,
    resource: RIM_STUDIO_MCP_RESOURCE,
  });
  const response = await fetchImpl(RIM_STUDIO_MCP_ENDPOINT + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const token = await readJson(response, 'RIM ID session refresh');
  if (typeof token.access_token !== 'string' || !token.access_token.startsWith('rim_oat_') ||
      typeof token.refresh_token !== 'string' || !token.refresh_token.startsWith('rim_ort_') ||
      !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new Error('RIM Studio returned an invalid refreshed token response');
  }
  const grantedScope = String(token.scope ?? session.scope);
  if (!hasReadScope(grantedScope)) throw new Error('Обновлённая RIM ID-сессия не содержит разрешение studio:read. Войдите заново.');
  return saveSession({
    ...session,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    scope: grantedScope,
    expiresAt: Date.now() + token.expires_in * 1000,
  }, sessionStorage);
}
async function currentSession(fetchImpl, sessionStorage) {
  let session = loadSession(sessionStorage);
  if (!session) throw new Error('Сначала войдите через RIM ID.');
  if (!hasReadScope(session.scope)) throw new Error('Сессия RIM ID не имеет разрешения studio:read. Отключите её и войдите заново.');
  if (session.expiresAt <= Date.now() + 30_000) {
    if (!refreshInFlight) {
      refreshInFlight = refreshSession(session, fetchImpl, sessionStorage).catch(error => {
        const message = String(error?.message ?? error);
        if (/invalid_grant|revoked|expired refresh token/i.test(message)) clearRimStudioOAuthSession(sessionStorage);
        throw error;
      }).finally(() => { refreshInFlight = null; });
    }
    session = await refreshInFlight;
  }
  return session;
}

export async function callRimStudioTool(name, args = {}, {
  fetchImpl = globalThis.fetch,
  sessionStorage = globalThis.sessionStorage,
} = {}) {
  if (typeof name !== 'string' || !READ_ONLY_TOOLS.has(name)) throw new TypeError('RIM Studio web session permits only the explicitly approved read-only project tools');
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is unavailable');
  const session = await currentSession(fetchImpl, sessionStorage);
  const response = await fetchImpl(RIM_STUDIO_MCP_ENDPOINT, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + session.accessToken,
      'content-type': 'application/json',
      accept: 'application/json',
      'mcp-protocol-version': '2025-03-26',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'rim-studio-web', method: 'tools/call', params: { name, arguments: args } }),
  });
  const payload = await readJson(response, 'RIM Studio MCP request');
  if (payload.error) throw new Error(String(payload.error.message ?? payload.error));
  if (payload.result?.isError) throw new Error(payload.result.content?.map(item => item.text ?? '').join('\n') || 'RIM Studio MCP tool failed');
  const content = payload.result?.content;
  if (!Array.isArray(content)) throw new Error('RIM Studio MCP returned an invalid tool response');
  const text = content.find(item => item?.type === 'text')?.text;
  if (typeof text !== 'string') throw new Error('RIM Studio MCP returned no readable result');
  try { return JSON.parse(text); } catch { return text; }
}

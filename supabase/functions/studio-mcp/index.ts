import { createClient } from 'npm:@supabase/supabase-js@2';
import { handleMcpMessage } from './core.mjs';
import { authenticateRimUser, buildAuthorizationHtml, filterToolsByScopes, isAllowedRedirectUri, normalizeScopes, pkceS256, randomOpaqueToken, requiredScopeForTool, sha256Hex } from './oauth.mjs';

const encoder = new TextEncoder();
const MAX_REQUEST_BYTES = 5 * 1024 * 1024;
const TOKEN_PREFIX = 'rim_mcp_';
const MCP_RESOURCE_URL = 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp';
const MCP_RESOURCE_METADATA_URL = 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/.well-known/oauth-protected-resource/mcp';
const OAUTH_ISSUER = MCP_RESOURCE_URL;
const OAUTH_ACCESS_TTL_SECONDS = 3600;
const OAUTH_REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;
const TOKEN_HASH = /^[0-9a-f]{64}$/;

function defaultKeyFromJson(name: string): string {
  try {
    const parsed = JSON.parse(Deno.env.get(name) ?? '{}');
    return typeof parsed.default === 'string' ? parsed.default : '';
  } catch { return ''; }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function originHeaders(request: Request): Headers | null {
  const origin = request.headers.get('origin');
  const configured = (Deno.env.get('STUDIO_MCP_ALLOWED_ORIGINS') ?? '').split(',').map(value => value.trim()).filter(Boolean);
  const allowed = new Set(['https://dikijkot965-cpu.github.io', 'https://grok.com', 'https://www.grok.com', 'https://rmfjdzlybnuxywnqhcaj.supabase.co', 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev', 'http://localhost:5173', ...configured]);
  if (origin && !allowed.has(origin)) return null;
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'MCP-Protocol-Version': '2025-03-26',
  });
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'authorization, apikey, content-type, accept, mcp-protocol-version');
    headers.set('Access-Control-Expose-Headers', 'MCP-Protocol-Version, WWW-Authenticate');
  }
  return headers;
}

function json(data: unknown, status: number, headers: Headers): Response {
  return new Response(JSON.stringify(data), { status, headers });
}

async function readJsonLimited(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Request body is required');
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw new Error('MCP request exceeds the 5 MiB endpoint limit');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function createPersonalToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const binary = Array.from(bytes, value => String.fromCharCode(value)).join('');
  return TOKEN_PREFIX + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function createAuthClient(url: string, key: string, token: string) {
  return createClient(url, key, {
    global: { headers: { Authorization: 'Bearer ' + token } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

function createServiceClient(url: string, serviceRoleKey: string) {
  // Supabase sb_secret keys belong in apikey only. Strip the SDK's default
  // Authorization: Bearer <key> header while retaining its apikey header.
  const apikeyOnlyFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.delete('authorization');
    return fetch(input, { ...init, headers });
  };
  return createClient(url, serviceRoleKey, {
    global: { fetch: apikeyOnlyFetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

async function authenticateUser(url: string, publishableKey: string, token: string) {
  const client = createAuthClient(url, publishableKey, token);
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}

async function handleTokenRoute(request: Request, pathname: string, headers: Headers, url: string, publishableKey: string, serviceClient: ReturnType<typeof createServiceClient>): Promise<Response> {
  const authorization = request.headers.get('authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) return json({ error: 'A signed-in RIM Studio account is required' }, 401, headers);
  const userToken = authorization.slice(7).trim();
  if (!userToken || userToken.startsWith(TOKEN_PREFIX)) return json({ error: 'Token management requires a Supabase user session, not an MCP key' }, 401, headers);
  const user = await authenticateUser(url, publishableKey, userToken);
  if (!user) return json({ error: 'Supabase access token is invalid or expired' }, 401, headers);

  if (request.method === 'GET') {
    const { data, error } = await serviceClient.from('rim_mcp_tokens')
      .select('id,label,created_at,last_used_at,revoked_at')
      .eq('owner_id', user.id).order('created_at', { ascending: false }).limit(20);
    if (error) return json({ error: 'MCP token listing failed' }, 500, headers);
    return json({ tokens: data ?? [] }, 200, headers);
  }

  if (request.method === 'POST' && /\/tokens\/?$/.test(pathname)) {
    const body = await readJsonLimited(request) as Record<string, unknown>;
    const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 80) : 'Grok';
    if (!label) return json({ error: 'Token label must not be empty' }, 400, headers);
    const { count, error: countError } = await serviceClient.from('rim_mcp_tokens')
      .select('id', { count: 'exact', head: true }).eq('owner_id', user.id).is('revoked_at', null);
    if (countError) return json({ error: 'MCP token quota check failed' }, 500, headers);
    if ((count ?? 0) >= 5) return json({ error: 'Maximum of five active MCP keys per account. Revoke an old key first.' }, 409, headers);
    const token = createPersonalToken();
    const tokenHash = await hashToken(token);
    const { data, error } = await serviceClient.from('rim_mcp_tokens')
      .insert({ owner_id: user.id, token_hash: tokenHash, label })
      .select('id,label,created_at').single();
    if (error || !data) return json({ error: 'Could not create personal MCP key' }, 500, headers);
    return json({ token, credential: data, warning: 'Copy this key now. It cannot be retrieved again.' }, 201, headers);
  }

  const match = pathname.match(/\/tokens\/([^/]+)\/?$/);
  if (request.method === 'DELETE' && match) {
    const id = match[1];
    if (!UUID.test(id)) return json({ error: 'Invalid MCP token ID' }, 400, headers);
    const { data, error } = await serviceClient.from('rim_mcp_tokens')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', id).eq('owner_id', user.id).is('revoked_at', null)
      .select('id').maybeSingle();
    if (error) return json({ error: 'MCP token revocation failed' }, 500, headers);
    if (!data) return json({ error: 'Active MCP key not found for this account' }, 404, headers);
    return json({ revoked: true, id }, 200, headers);
  }

  return json({ error: 'Unsupported token management method' }, 405, headers);
}


function oauthError(error: string, description: string, status = 400, headers?: Headers) {
  return json({ error, error_description: description }, status, headers ?? new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }));
}
function oauthMetadata(base: string) {
  return {
    issuer: OAUTH_ISSUER,
    authorization_endpoint: base + '/oauth/authorize',
    token_endpoint: base + '/oauth/token',
    registration_endpoint: base + '/oauth/register',
    revocation_endpoint: base + '/oauth/revoke',
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['studio:read', 'studio:write', 'studio:render'],
    client_id_metadata_document_supported: false,
    authorization_response_iss_parameter_supported: true,
  };
}
function redirectWithError(uri: string, state: string, error: string, description: string) {
  const target = new URL(uri);
  target.searchParams.set('error', error);
  target.searchParams.set('error_description', description.slice(0, 240));
  if (state) target.searchParams.set('state', state);
  return target.toString();
}
async function readOAuthClient(serviceClient: ReturnType<typeof createServiceClient>, clientId: string, redirectUri: string) {
  const { data, error } = await serviceClient.from('rim_mcp_oauth_clients')
    .select('client_id,client_name,redirect_uris').eq('client_id', clientId).maybeSingle();
  if (error || !data || !Array.isArray(data.redirect_uris) || !data.redirect_uris.includes(redirectUri)) return null;
  return data;
}
async function createOAuthTokens(serviceClient: ReturnType<typeof createServiceClient>, ownerId: string, clientId: string, scopes: string[], resource: string, familyId?: string) {
  const accessToken = randomOpaqueToken('rim_oat_');
  const refreshToken = randomOpaqueToken('rim_ort_');
  const now = new Date();
  const accessExpiresAt = new Date(now.getTime() + OAUTH_ACCESS_TTL_SECONDS * 1000).toISOString();
  const refreshExpiresAt = new Date(now.getTime() + OAUTH_REFRESH_TTL_SECONDS * 1000).toISOString();
  const row = {
    owner_id: ownerId, client_id: clientId,
    access_token_hash: await sha256Hex(accessToken),
    refresh_token_hash: await sha256Hex(refreshToken),
    scope: scopes.join(' '), resource,
    access_expires_at: accessExpiresAt, refresh_expires_at: refreshExpiresAt,
    family_id: familyId ?? crypto.randomUUID(), revoked_at: null, last_used_at: null,
  };
  const { error } = await serviceClient.from('rim_mcp_oauth_tokens').insert(row);
  if (error) throw new Error('OAuth token persistence failed: ' + error.message);
  return { access_token: accessToken, token_type: 'Bearer', expires_in: OAUTH_ACCESS_TTL_SECONDS, refresh_token: refreshToken, scope: scopes.join(' '), resource };
}
async function handleOAuthRoute(request: Request, pathname: string, headers: Headers, url: string, publishableKey: string, serviceClient: ReturnType<typeof createServiceClient>) {
  const base = MCP_RESOURCE_URL;
  if (request.method === 'GET' && pathname.endsWith('/oauth/connections')) {
    const auth = request.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return oauthError('login_required', 'Sign in to RIM Studio to view connected apps.', 401, headers);
    const user = await authenticateUser(url, publishableKey, auth.slice(7).trim());
    if (!user) return oauthError('invalid_token', 'RIM Studio session is invalid or expired.', 401, headers);
    const now = new Date().toISOString();
    const { data: tokens, error: tokenError } = await serviceClient.from('rim_mcp_oauth_tokens')
      .select('id,client_id,scope,created_at,last_used_at,access_expires_at,refresh_expires_at')
      .eq('owner_id', user.id).is('revoked_at', null)
      .or('access_expires_at.gt.' + now + ',refresh_expires_at.gt.' + now)
      .order('created_at', { ascending: false }).limit(100);
    if (tokenError) return oauthError('server_error', 'Could not load connected apps.', 500, headers);
    const clientIds = [...new Set((tokens ?? []).map((row: Record<string, unknown>) => String(row.client_id)))];
    let clientNames = new Map<string, string>();
    if (clientIds.length) {
      const { data: clients, error: clientError } = await serviceClient.from('rim_mcp_oauth_clients')
        .select('client_id,client_name').in('client_id', clientIds);
      if (clientError) return oauthError('server_error', 'Could not load connected app names.', 500, headers);
      clientNames = new Map<string, string>((clients ?? []).map((row: Record<string, unknown>) => [String(row.client_id), String(row.client_name ?? 'MCP client')] as [string, string]));
    }
    return json({
      connections: (tokens ?? []).map((row: Record<string, unknown>) => ({
        id: row.id,
        clientName: clientNames.get(String(row.client_id)) ?? 'MCP client',
        scope: String(row.scope ?? ''),
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        accessExpiresAt: row.access_expires_at,
        refreshExpiresAt: row.refresh_expires_at,
      })),
    }, 200, headers);
  }
  const connectionMatch = pathname.match(/\/oauth\/connections\/([0-9a-f-]{36})\/?$/i);
  if (request.method === 'DELETE' && connectionMatch) {
    const connectionId = connectionMatch[1];
    if (!UUID.test(connectionId)) return oauthError('invalid_request', 'Invalid connection ID.', 400, headers);
    const auth = request.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return oauthError('login_required', 'Sign in to RIM Studio to revoke a connection.', 401, headers);
    const user = await authenticateUser(url, publishableKey, auth.slice(7).trim());
    if (!user) return oauthError('invalid_token', 'RIM Studio session is invalid or expired.', 401, headers);
    const { data: revoked, error } = await serviceClient.from('rim_mcp_oauth_tokens')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', connectionId).eq('owner_id', user.id).is('revoked_at', null)
      .select('id').maybeSingle();
    if (error) return oauthError('server_error', 'Could not revoke the connection.', 500, headers);
    if (!revoked) return oauthError('invalid_request', 'Connection was not found or is already revoked.', 404, headers);
    return json({ revoked: true, connectionId }, 200, headers);
  }
  if (request.method === 'POST' && pathname.endsWith('/oauth/register')) {
    const body = await readJsonLimited(request) as Record<string, unknown>;
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (!redirectUris.length || redirectUris.length > 20 || redirectUris.some(uri => !isAllowedRedirectUri(uri))) return oauthError('invalid_redirect_uri', 'Only HTTPS and localhost HTTP redirect URIs are accepted.', 400, headers);
    const clientId = randomOpaqueToken('rim_client_');
    const clientName = typeof body.client_name === 'string' ? body.client_name.trim().slice(0, 120) : 'MCP client';
    const { error } = await serviceClient.from('rim_mcp_oauth_clients').insert({ client_id: clientId, client_name: clientName || 'MCP client', redirect_uris: redirectUris });
    if (error) return oauthError('server_error', 'Could not register this MCP client.', 500, headers);
    return json({ client_id: clientId, client_name: clientName || 'MCP client', redirect_uris: redirectUris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }, 201, headers);
  }

  if (request.method === 'GET' && pathname.endsWith('/oauth/authorize')) {
    const query = new URL(request.url).searchParams;
    const clientId = query.get('client_id') ?? '';
    const redirectUri = query.get('redirect_uri') ?? '';
    const state = query.get('state') ?? '';
    const challenge = query.get('code_challenge') ?? '';
    const method = query.get('code_challenge_method') ?? '';
    const responseType = query.get('response_type') ?? '';
    const resource = query.get('resource') ?? base;
    let scopes: string[];
    try { scopes = normalizeScopes(query.get('scope') ?? ''); } catch { return oauthError('invalid_scope', 'Unsupported RIM Studio permissions.', 400, headers); }
    if (responseType !== 'code' || method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return oauthError('invalid_request', 'Authorization code flow requires PKCE S256.', 400, headers);
    if (resource !== base) return oauthError('invalid_target', 'The requested resource does not match this RIM Studio MCP server.', 400, headers);
    const client = await readOAuthClient(serviceClient, clientId, redirectUri);
    if (!client) return oauthError('invalid_client', 'Unknown client or unregistered redirect URI.', 400, headers);
    const params = { client_id: clientId, redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', scope: scopes.join(' '), resource: base };
    const html = buildAuthorizationHtml({ clientName: client.client_name, scopes, params });
    const htmlHeaders = new Headers(headers);
    htmlHeaders.set('Content-Type', 'text/html; charset=utf-8');
    htmlHeaders.set('Content-Security-Policy', "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    htmlHeaders.set('X-Content-Type-Options', 'nosniff');
    htmlHeaders.set('Referrer-Policy', 'no-referrer');
    return new Response(html, { status: 200, headers: htmlHeaders });
  }

  if (request.method === 'POST' && pathname.endsWith('/oauth/authorize/decision')) {
    const body = await readJsonLimited(request) as Record<string, unknown>;
    const auth = request.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return oauthError('login_required', 'Sign in to your RIM Studio account first.', 401, headers);
    const userToken = auth.slice(7).trim();
    let user;
    try { user = await authenticateRimUser(userToken); }
    catch (error) {
      console.error('studio-mcp.oauth.rim_auth_verification_failed', error instanceof Error ? error.message : String(error));
      return oauthError('server_error', 'RIM Auth verification is temporarily unavailable.', 503, headers);
    }
    if (!user) return oauthError('invalid_token', 'RIM Studio session is invalid or expired.', 401, headers);
    const clientId = String(body.client_id ?? '');
    const redirectUri = String(body.redirect_uri ?? '');
    const state = typeof body.state === 'string' ? body.state : '';
    const client = await readOAuthClient(serviceClient, clientId, redirectUri);
    if (!client || body.code_challenge_method !== 'S256' || typeof body.code_challenge !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(body.code_challenge)) return oauthError('invalid_request', 'Authorization request is invalid or expired.', 400, headers);
    const redirectUrl = body.approve === true
      ? null
      : redirectWithError(redirectUri, state, 'access_denied', 'The RIM Studio account owner denied access.');
    if (body.approve !== true) return json({ redirectUrl }, 200, headers);
    let requestedScopes: string[];
    let scopes: string[];
    try {
      requestedScopes = normalizeScopes(String(body.scope ?? ''));
      scopes = normalizeScopes(typeof body.approved_scope === 'string' ? body.approved_scope : requestedScopes.join(' '));
    } catch { return oauthError('invalid_scope', 'Unsupported RIM Studio permissions.', 400, headers); }
    if (scopes.some(scope => !requestedScopes.includes(scope))) return oauthError('invalid_scope', 'You cannot approve permissions that were not requested.', 400, headers);
    if (body.resource !== base) return oauthError('invalid_target', 'Invalid RIM Studio resource.', 400, headers);
    const code = randomOpaqueToken('rim_code_');
    const { error } = await serviceClient.from('rim_mcp_oauth_codes').insert({
      code_hash: await sha256Hex(code), client_id: clientId, owner_id: user.id,
      redirect_uri: redirectUri, code_challenge: body.code_challenge,
      scope: scopes.join(' '), resource: base,
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    });
    if (error) {
      // Keep database diagnostics actionable without logging the authorization code,
      // owner UUID, redirect URI, PKCE verifier, or any bearer credential.
      console.error('studio-mcp.oauth.authorization_code_insert_failed', JSON.stringify({
        code: error.code ?? null,
        constraint: error.constraint ?? null,
        table: error.table ?? null,
      }));
      return oauthError('server_error', 'Could not create the one-time authorization code. Check the RIM Studio OAuth database configuration.', 500, headers);
    }
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('iss', OAUTH_ISSUER);
    if (state) target.searchParams.set('state', state);
    return json({ redirectUrl: target.toString() }, 200, headers);
  }

  if (request.method === 'POST' && pathname.endsWith('/oauth/token')) {
    const form = await request.formData();
    const grantType = String(form.get('grant_type') ?? '');
    const clientId = String(form.get('client_id') ?? '');
    const resource = String(form.get('resource') ?? base);
    if (resource !== base) return oauthError('invalid_target', 'Invalid RIM Studio resource.', 400, headers);
    const { data: client, error: clientError } = await serviceClient.from('rim_mcp_oauth_clients').select('client_id').eq('client_id', clientId).maybeSingle();
    if (clientError || !client) return oauthError('invalid_client', 'Unknown public OAuth client.', 401, headers);
    if (grantType === 'authorization_code') {
      const code = String(form.get('code') ?? '');
      const redirectUri = String(form.get('redirect_uri') ?? '');
      const verifier = String(form.get('code_verifier') ?? '');
      const hash = await sha256Hex(code);
      const { data: stored, error } = await serviceClient.from('rim_mcp_oauth_codes').select('*')
        .eq('code_hash', hash).eq('client_id', clientId).eq('redirect_uri', redirectUri)
        .is('used_at', null).gt('expires_at', new Date().toISOString()).maybeSingle();
      if (error || !stored || await pkceS256(verifier) !== stored.code_challenge || stored.resource !== base) return oauthError('invalid_grant', 'Authorization code, redirect URI or PKCE verifier is invalid.', 400, headers);
      const { data: consumed, error: consumeError } = await serviceClient.from('rim_mcp_oauth_codes').update({ used_at: new Date().toISOString() })
        .eq('id', stored.id).is('used_at', null).gt('expires_at', new Date().toISOString()).select('id').maybeSingle();
      if (consumeError || !consumed) return oauthError('invalid_grant', 'Authorization code has already been used or expired.', 400, headers);
      const scopes = normalizeScopes(stored.scope);
      try { return json(await createOAuthTokens(serviceClient, stored.owner_id, clientId, scopes, base), 200, headers); }
      catch { return oauthError('server_error', 'Could not issue OAuth tokens.', 500, headers); }
    }
    if (grantType === 'refresh_token') {
      const refreshToken = String(form.get('refresh_token') ?? '');
      const tokenHash = await sha256Hex(refreshToken);
      const { data: stored, error } = await serviceClient.from('rim_mcp_oauth_tokens').select('*')
        .eq('refresh_token_hash', tokenHash).eq('client_id', clientId).is('revoked_at', null)
        .gt('refresh_expires_at', new Date().toISOString()).maybeSingle();
      if (error || !stored || stored.resource !== base) return oauthError('invalid_grant', 'Refresh token is invalid, expired or revoked.', 400, headers);
      const accessToken = randomOpaqueToken('rim_oat_');
      const nextRefreshToken = randomOpaqueToken('rim_ort_');
      const now = new Date();
      const accessExpiresAt = new Date(now.getTime() + OAUTH_ACCESS_TTL_SECONDS * 1000).toISOString();
      const refreshExpiresAt = new Date(now.getTime() + OAUTH_REFRESH_TTL_SECONDS * 1000).toISOString();
      const { data: rotated, error: rotateError } = await serviceClient.from('rim_mcp_oauth_tokens').update({
        access_token_hash: await sha256Hex(accessToken), refresh_token_hash: await sha256Hex(nextRefreshToken),
        access_expires_at: accessExpiresAt, refresh_expires_at: refreshExpiresAt, last_used_at: now.toISOString(),
      }).eq('id', stored.id).eq('refresh_token_hash', tokenHash).is('revoked_at', null).select('id').maybeSingle();
      if (rotateError || !rotated) return oauthError('invalid_grant', 'Refresh token was already rotated or revoked.', 400, headers);
      return json({ access_token: accessToken, token_type: 'Bearer', expires_in: OAUTH_ACCESS_TTL_SECONDS, refresh_token: nextRefreshToken, scope: stored.scope, resource: base }, 200, headers);
    }
    return oauthError('unsupported_grant_type', 'Only authorization_code and refresh_token grants are supported.', 400, headers);
  }

  if (request.method === 'POST' && pathname.endsWith('/oauth/revoke')) {
    const form = await request.formData();
    const token = String(form.get('token') ?? '');
    if (token) {
      const hash = await sha256Hex(token);
      await serviceClient.from('rim_mcp_oauth_tokens').update({ revoked_at: new Date().toISOString() })
        .or('access_token_hash.eq.' + hash + ',refresh_token_hash.eq.' + hash).is('revoked_at', null);
    }
    return new Response(null, { status: 200, headers });
  }
  return oauthError('invalid_request', 'Unsupported OAuth endpoint or HTTP method.', 405, headers);
}

Deno.serve(async (request: Request) => {
  const headers = originHeaders(request);
  if (!headers) return new Response(JSON.stringify({ error: 'Origin is not allowed' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const publishableKey = defaultKeyFromJson('SUPABASE_PUBLISHABLE_KEYS') || Deno.env.get('SUPABASE_ANON_KEY') || Deno.env.get('SUPABASE_PUBLISHABLE_KEY');
    const serviceRoleKey = defaultKeyFromJson('SUPABASE_SECRET_KEYS') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !publishableKey || !serviceRoleKey) throw new Error('Supabase URL, publishable key or server service-role key is not configured');
    const serviceClient = createServiceClient(url, serviceRoleKey);
    const pathname = new URL(request.url).pathname;
    if (request.method === 'GET' && (pathname.endsWith('/.well-known/oauth-protected-resource') || pathname === '/.well-known/oauth-protected-resource/functions/v1/studio-mcp')) {
      return json({ resource: MCP_RESOURCE_URL, authorization_servers: [OAUTH_ISSUER], scopes_supported: ['studio:read','studio:write','studio:render'], bearer_methods_supported: ['header'] }, 200, headers);
    }
    if (request.method === 'GET' && (pathname.endsWith('/.well-known/oauth-authorization-server') || pathname === '/.well-known/oauth-authorization-server/functions/v1/studio-mcp')) {
      return json(oauthMetadata(MCP_RESOURCE_URL), 200, headers);
    }
    if (/\/oauth\/(register|authorize|authorize\/decision|token|revoke|connections(?:\/[0-9a-f-]+)?)\/?$/.test(pathname)) {
      return await handleOAuthRoute(request, pathname, headers, url, publishableKey, serviceClient);
    }
    if (request.method === 'GET' && (pathname === '/functions/v1/studio-mcp' || pathname.endsWith('/studio-mcp'))) {
      return json({ service: 'RIM Animation Studio MCP', transport: 'Streamable HTTP', oauth: true, resource: MCP_RESOURCE_URL, authorization: MCP_RESOURCE_URL + '/.well-known/oauth-authorization-server', protectedResource: MCP_RESOURCE_METADATA_URL }, 200, headers);
    }
    if (pathname.endsWith('/tokens') || /\/tokens\/[^/]+\/?$/.test(pathname)) {
      return await handleTokenRoute(request, pathname, headers, url, publishableKey, serviceClient);
    }
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, headers);

    const authorization = request.headers.get('authorization') ?? '';
    if (!authorization.startsWith('Bearer ')) {
      headers.set('WWW-Authenticate', `Bearer resource_metadata="${MCP_RESOURCE_METADATA_URL}", scope="studio:read studio:write studio:render"`);
      return json({ error: 'OAuth authorization is required. Discover the RIM Studio sign-in flow from the protected-resource metadata.' }, 401, headers);
    }
    const bearer = authorization.slice(7).trim();
    if (!bearer) {
      headers.set('WWW-Authenticate', `Bearer resource_metadata="${MCP_RESOURCE_METADATA_URL}", scope="openid"`);
      return json({ error: 'Bearer token must not be empty' }, 401, headers);
    }

    let userId: string;
    let oauthScopes: string[] | null = null;
    if (bearer.startsWith('rim_oat_')) {
      const tokenHash = await sha256Hex(bearer);
      const { data: credential, error } = await serviceClient.from('rim_mcp_oauth_tokens')
        .select('id,owner_id,scope').eq('access_token_hash', tokenHash).is('revoked_at', null)
        .gt('access_expires_at', new Date().toISOString()).maybeSingle();
      if (error || !credential) {
        headers.set('WWW-Authenticate', 'Bearer error="invalid_token", resource_metadata="' + MCP_RESOURCE_METADATA_URL + '"');
        return json({ error: 'OAuth access token is invalid, expired or revoked.' }, 401, headers);
      }
      userId = credential.owner_id;
      oauthScopes = String(credential.scope ?? '').split(/\s+/).filter(Boolean);
      await serviceClient.from('rim_mcp_oauth_tokens').update({ last_used_at: new Date().toISOString() }).eq('id', credential.id);
    } else if (bearer.startsWith(TOKEN_PREFIX)) {
      const tokenHash = await hashToken(bearer);
      if (!TOKEN_HASH.test(tokenHash)) return json({ error: 'Invalid personal MCP key' }, 401, headers);
      const { data: credential, error } = await serviceClient.from('rim_mcp_tokens')
        .select('id,owner_id').eq('token_hash', tokenHash).is('revoked_at', null).maybeSingle();
      if (error || !credential) return json({ error: 'Personal MCP key is invalid or revoked' }, 401, headers);
      userId = credential.owner_id;
      await serviceClient.from('rim_mcp_tokens').update({ last_used_at: new Date().toISOString() })
        .eq('id', credential.id).eq('owner_id', userId).is('revoked_at', null);
    } else {
      const user = await authenticateUser(url, publishableKey, bearer);
      if (!user) {
        headers.set('WWW-Authenticate', `Bearer resource_metadata="${MCP_RESOURCE_METADATA_URL}", scope="openid"`);
        return json({ error: 'Supabase access token is invalid or expired' }, 401, headers);
      }
      userId = user.id;
    }

    const message = await readJsonLimited(request);
    if (oauthScopes && message && typeof message === 'object' && (message as Record<string, unknown>).method === 'tools/call') {
      const params = (message as Record<string, any>).params ?? {};
      const required = requiredScopeForTool(params.name);
      if (!required || !oauthScopes.includes(required)) {
        const reason = required
          ? 'This RIM Studio action requires the ' + required + ' permission. Reconnect and approve that permission.'
          : 'Unknown MCP tools are denied by the RIM Studio OAuth permission boundary.';
        const denied = { jsonrpc: '2.0', id: (message as Record<string, any>).id ?? null, result: { content: [{ type: 'text', text: reason }], isError: true } };
        return json(denied, 200, headers);
      }
    }
    const response = await handleMcpMessage(serviceClient, userId, message);
    if (oauthScopes && message && typeof message === 'object' &&
        (message as Record<string, unknown>).method === 'tools/list' &&
        response && typeof response === 'object') {
      const result = (response as Record<string, unknown>).result;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const resultRecord = result as Record<string, unknown>;
        if (Array.isArray(resultRecord.tools)) {
          resultRecord.tools = filterToolsByScopes(resultRecord.tools, oauthScopes);
        }
      }
    }
    if (response === null) return new Response(null, { status: 202, headers });
    const responseBody = JSON.stringify(response);
    if (encoder.encode(responseBody).byteLength > MAX_REQUEST_BYTES) return json({ error: 'MCP response exceeds the 5 MiB endpoint limit' }, 413, headers);
    return new Response(responseBody, { status: 200, headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message.includes('5 MiB') ? 413 : message.includes('JSON') || message.includes('Unexpected end') ? 400 : 500;
    return json({ error: message }, status, headers);
  }
});

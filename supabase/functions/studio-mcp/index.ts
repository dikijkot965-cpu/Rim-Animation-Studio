import { createClient } from 'npm:@supabase/supabase-js@2';
import { handleMcpMessage } from './core.mjs';

const encoder = new TextEncoder();
const MAX_REQUEST_BYTES = 5 * 1024 * 1024;
const TOKEN_PREFIX = 'rim_mcp_';
const MCP_RESOURCE_URL = 'https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp';
const MCP_RESOURCE_METADATA_URL = MCP_RESOURCE_URL + '/.well-known/oauth-protected-resource';
const OAUTH_AUTHORIZATION_SERVER = 'https://rmfjdzlybnuxywnqhcaj.supabase.co/auth/v1';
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
  const allowed = new Set(['https://dikijkot965-cpu.github.io', 'https://grok.com', 'https://www.grok.com', 'http://localhost:5173', ...configured]);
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
    headers.set('Access-Control-Allow-Headers', 'authorization, apikey, content-type, mcp-protocol-version');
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
    if (request.method === 'GET' && pathname.endsWith('/.well-known/oauth-protected-resource')) {
      return json({
        resource: MCP_RESOURCE_URL,
        authorization_servers: [OAUTH_AUTHORIZATION_SERVER],
        scopes_supported: ['openid', 'email', 'profile'],
        bearer_methods_supported: ['header'],
      }, 200, headers);
    }
    if (pathname.endsWith('/tokens') || /\/tokens\/[^/]+\/?$/.test(pathname)) {
      return await handleTokenRoute(request, pathname, headers, url, publishableKey, serviceClient);
    }
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405, headers);

    const authorization = request.headers.get('authorization') ?? '';
    if (!authorization.startsWith('Bearer ')) {
      headers.set('WWW-Authenticate', `Bearer resource_metadata="${MCP_RESOURCE_METADATA_URL}", scope="openid"`);
      return json({ error: 'OAuth authorization is required. Discover the RIM Studio sign-in flow from the protected-resource metadata.' }, 401, headers);
    }
    const bearer = authorization.slice(7).trim();
    if (!bearer) {
      headers.set('WWW-Authenticate', `Bearer resource_metadata="${MCP_RESOURCE_METADATA_URL}", scope="openid"`);
      return json({ error: 'Bearer token must not be empty' }, 401, headers);
    }

    let userId: string;
    if (bearer.startsWith(TOKEN_PREFIX)) {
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
    const response = await handleMcpMessage(serviceClient, userId, message);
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

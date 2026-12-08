import { createClient } from 'npm:@supabase/supabase-js@2';
import { handleMcpMessage } from './core.mjs';

const encoder = new TextEncoder();
const MAX_REQUEST_BYTES = 5 * 1024 * 1024;

function originHeaders(request: Request): Headers | null {
  const origin = request.headers.get('origin');
  const allowed = (Deno.env.get('STUDIO_MCP_ALLOWED_ORIGINS') ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (origin && !allowed.includes(origin)) return null;
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'MCP-Protocol-Version': '2025-03-26',
  });
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'authorization, apikey, content-type, mcp-protocol-version');
    headers.set('Access-Control-Expose-Headers', 'MCP-Protocol-Version');
  }
  return headers;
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

Deno.serve(async (request: Request) => {
  const headers = originHeaders(request);
  if (!headers) return new Response(JSON.stringify({ error: 'Origin is not allowed' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers });
  const authorization = request.headers.get('authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) return new Response(JSON.stringify({ error: 'A Supabase access token is required' }), { status: 401, headers });
  try {
    const url = Deno.env.get('SUPABASE_URL');
    const key = Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY');
    if (!url || !key) throw new Error('Supabase URL or publishable key is not configured');
    const token = authorization.slice(7).trim();
    if (!token) return new Response(JSON.stringify({ error: 'A non-empty Supabase access token is required' }), { status: 401, headers });
    const client = createClient(url, key, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data: authData, error: authError } = await client.auth.getUser(token);
    if (authError || !authData.user) return new Response(JSON.stringify({ error: 'Supabase access token is invalid or expired' }), { status: 401, headers });
    const message = await readJsonLimited(request);
    const response = await handleMcpMessage(client, authData.user.id, message);
    if (response === null) return new Response(null, { status: 202, headers });
    const responseBody = JSON.stringify(response);
    if (encoder.encode(responseBody).byteLength > MAX_REQUEST_BYTES) return new Response(JSON.stringify({ error: 'MCP response exceeds the 5 MiB endpoint limit' }), { status: 413, headers });
    return new Response(responseBody, { status: 200, headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = message.includes('5 MiB') ? 413 : message.includes('Unexpected end') || message.includes('JSON') ? 400 : 500;
    return new Response(JSON.stringify({ error: message }), { status, headers });
  }
});

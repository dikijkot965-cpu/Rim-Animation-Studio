const UPSTREAM = 'https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp';
const MCP_PREFIX = '/mcp';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

function upstreamPath(pathname) {
  if (pathname === MCP_PREFIX || pathname.startsWith(MCP_PREFIX + '/')) {
    return pathname.slice(MCP_PREFIX.length) || '';
  }
  if (pathname === '/.well-known/oauth-protected-resource' ||
      pathname === '/.well-known/oauth-protected-resource/mcp' ||
      pathname === MCP_PREFIX + '/.well-known/oauth-protected-resource') {
    return '/.well-known/oauth-protected-resource';
  }
  if (pathname === '/.well-known/oauth-authorization-server' ||
      pathname === '/.well-known/oauth-authorization-server/mcp' ||
      pathname === MCP_PREFIX + '/.well-known/oauth-authorization-server') {
    return '/.well-known/oauth-authorization-server';
  }
  return null;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return json({ status: 'ok', service: 'rim-studio-mcp-oauth-gateway', upstream: 'active', transport: 'streamable-http' });
    }
    if (request.method === 'GET' && url.pathname === '/') {
      return json({
        service: 'RIM Animation Studio MCP',
        transport: 'Streamable HTTP',
        authentication: 'OAuth 2.1 + PKCE',
        mcp: MCP_PREFIX,
        protected_resource_metadata: '/.well-known/oauth-protected-resource/mcp',
        authorization_server_metadata: '/.well-known/oauth-authorization-server/mcp',
      });
    }
    const suffix = upstreamPath(url.pathname);
    if (suffix === null) return json({ error: 'Not found' }, 404);
    const target = new URL(UPSTREAM + suffix + url.search);
    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.set('cache-control', 'no-store');
    const forwarded = new Request(target.toString(), {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      redirect: 'manual',
    });
    return await fetch(forwarded);
  },
};

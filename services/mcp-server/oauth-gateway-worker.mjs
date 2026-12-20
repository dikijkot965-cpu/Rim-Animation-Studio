const UPSTREAM = 'https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp';
const MCP_PREFIX = '/mcp';

export function upstreamPath(pathname) {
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

export function resolveUpstreamTarget(pathname, search = '') {
  const suffix = upstreamPath(pathname);
  return suffix === null ? null : UPSTREAM + suffix + search;
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/healthz') {
      try {
        const probe = await fetch(UPSTREAM, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual' });
        if (!probe.ok) return json({ status: 'degraded', service: 'rim-studio-mcp-oauth-gateway', upstream: 'unavailable', upstream_status: probe.status }, 503);
        return json({ status: 'ok', service: 'rim-studio-mcp-oauth-gateway', upstream: 'reachable', transport: 'streamable-http' });
      } catch {
        return json({ status: 'degraded', service: 'rim-studio-mcp-oauth-gateway', upstream: 'unreachable' }, 503);
      }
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
    const target = resolveUpstreamTarget(url.pathname, url.search);
    if (!target) return json({ error: 'Not found' }, 404);
    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.set('cache-control', 'no-store');
    try {
      const requestInit = {
        method: request.method,
        headers,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
        redirect: 'manual',
      };
      // Node's Fetch implementation requires duplex for streaming bodies; Workers does not.
      if (typeof process !== 'undefined' && process.versions?.node) requestInit.duplex = 'half';
      const forwarded = new Request(target, requestInit);
      const response = await fetch(forwarded);
      const responseHeaders = new Headers(response.headers);
      // The OAuth authorize route is an HTML document. Enforce UTF-8 at the public edge
      // even if an upstream deployment accidentally labels the body as JSON or text.
      if (request.method === 'GET' && url.pathname === MCP_PREFIX + '/oauth/authorize' && response.status === 200) {
        responseHeaders.set('content-type', 'text/html; charset=utf-8');
      }
      responseHeaders.set('cache-control', 'no-store');
      responseHeaders.set('x-content-type-options', 'nosniff');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
    } catch (error) {
      console.error(JSON.stringify({ message: 'RIM MCP upstream request failed', path: url.pathname, error: error instanceof Error ? error.message : String(error) }));
      return json({ error: 'RIM MCP upstream is temporarily unavailable' }, 502);
    }
  },
};

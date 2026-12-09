const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEGMENT = /^[A-Za-z0-9._-]{1,120}$/;

function userFromJwt(token) {
  if (typeof token !== 'string') throw new TypeError('A Supabase user access token is required');
  const parts = token.split('.');
  if (parts.length !== 3) throw new TypeError('Invalid Supabase access token');
  let payload;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
  } catch { throw new TypeError('Invalid Supabase access token payload'); }
  if (payload.role !== 'authenticated' || typeof payload.sub !== 'string' || !UUID.test(payload.sub)) throw new TypeError('A user-scoped authenticated JWT is required');
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) throw new TypeError('Supabase access token has expired');
  return payload.sub;
}

function safeSegment(value, label) {
  if (typeof value !== 'string' || value === '.' || !SEGMENT.test(value) || value.includes('..')) throw new TypeError('Invalid ' + label);
  return value;
}

function safePrefix(value, userId, projectId, sceneId, label) {
  if (typeof value !== 'string' || value.length > 700 || value.startsWith('/') || value.includes('\\')) throw new TypeError('Invalid ' + label);
  const parts = value.split('/');
  if (parts.length < 4 || parts.length > 12 || parts[0] !== userId || parts[1] !== projectId || parts[2] !== sceneId || parts.some(part => part === '.' || !SEGMENT.test(part) || part.includes('..'))) {
    throw new TypeError(label + ' must remain inside the authenticated project namespace');
  }
  return value;
}

/** User-scoped client for the authenticated Supabase Edge Function; never accepts a service-role key. */
export function createStudioRenderTransport({ supabaseUrl, anonKey, accessToken, fetchImpl = fetch }) {
  if (typeof supabaseUrl !== 'string' || !/^https:\/\//.test(supabaseUrl)) throw new TypeError('Supabase URL must use HTTPS');
  if (typeof anonKey !== 'string' || anonKey.length < 20) throw new TypeError('Supabase publishable/anon key is required');
  const userId = userFromJwt(accessToken);
  const base = supabaseUrl.replace(/\/$/, '') + '/functions/v1/studio-render';

  async function request(path, init = {}) {
    const response = await fetchImpl(base + path, {
      ...init,
      headers: {
        apikey: anonKey,
        authorization: 'Bearer ' + accessToken,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(typeof body.error === 'string' ? body.error : 'Studio render request failed with HTTP ' + response.status);
      error.code = typeof body.error === 'string' ? body.error : 'HTTP_' + response.status;
      error.status = response.status;
      throw error;
    }
    return body;
  }

  return {
    userId,
    async enqueue({ projectId, sceneId, idempotencyKey, payload, priority = 0, maxAttempts = 3, signal }) {
      safeSegment(projectId, 'project ID');
      safeSegment(sceneId, 'scene ID');
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(idempotencyKey)) throw new TypeError('Invalid render idempotency key');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || new TextEncoder().encode(JSON.stringify(payload)).byteLength > 64000) throw new TypeError('Render payload must be a bounded JSON object');
      safePrefix(payload.inputPrefix, userId, projectId, sceneId, 'inputPrefix');
      safePrefix(payload.outputPrefix, userId, projectId, sceneId, 'outputPrefix');
      if (payload.inputPrefix === payload.outputPrefix) throw new TypeError('Render input and output prefixes must differ');
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new TypeError('Invalid render queue options');
      const body = JSON.stringify({ projectId, sceneId, idempotencyKey, payload, priority, maxAttempts });
      try {
        return await request('/enqueue', { method: 'POST', signal, body });
      } catch (error) {
        // A lost response is ambiguous: retry only with the same idempotency key.
        if (error && typeof error === 'object' && Number.isInteger(error.status)) throw error;
        return request('/enqueue', { method: 'POST', signal, body });
      }
    },
    async removeSourceFrames({ projectId, sceneId, prefix, frameCount, signal }) {
      safeSegment(projectId, 'project ID');
      safeSegment(sceneId, 'scene ID');
      safePrefix(prefix, userId, projectId, sceneId, 'source-frame prefix');
      if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) throw new TypeError('Invalid source-frame cleanup count');
      const paths = Array.from({ length: frameCount }, (_, index) => prefix + '/frame-' + String(index + 1).padStart(6, '0') + '.png');
      const response = await fetchImpl(supabaseUrl.replace(/\\/$/, '') + '/storage/v1/object/rim-render-artifacts', {
        method: 'DELETE', signal,
        headers: { apikey: anonKey, authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({ prefixes: paths }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error('Source-frame cleanup failed with HTTP ' + response.status);
        error.status = response.status;
        throw error;
      }
      return { deleted: Array.isArray(result) ? result.length : paths.length };
    },
    async get(jobId, { signal } = {}) {
      if (typeof jobId !== 'string' || !UUID.test(jobId)) throw new TypeError('Invalid render job ID');
      return request('/jobs/' + encodeURIComponent(jobId), { method: 'GET', signal });
    },
    async cancel(jobId, { signal } = {}) {
      if (typeof jobId !== 'string' || !UUID.test(jobId)) throw new TypeError('Invalid render job ID');
      return request('/jobs/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST', signal, body: '{}' });
    },
  };
}

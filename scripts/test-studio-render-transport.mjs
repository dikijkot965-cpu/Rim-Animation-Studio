import test from 'node:test';
import assert from 'node:assert/strict';
import { createStudioRenderTransport } from '../src/storage/studioRenderTransport.mjs';

const userId = '11111111-1111-4111-8111-111111111111';
const jobId = '33333333-3333-4333-8333-333333333333';
function token(overrides = {}) {
  const payload = { sub: userId, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600, ...overrides };
  return 'header.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.signature';
}
function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}
const payload = {
  projectId: 'project-1', sceneId: 'scene-1', width: 1920, height: 1080, fps: 24, frameCount: 48,
  inputPrefix: userId + '/project-1/scene-1/render-1',
  outputPrefix: userId + '/project-1/scene-1/render-1/output',
};

test('enqueue uses only a user JWT and sends a bounded owner-scoped render request', async () => {
  const calls = [];
  const transport = createStudioRenderTransport({
    supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token(),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response(202, { job: { id: jobId, status: 'queued' }, idempotent: false }); },
  });
  const result = await transport.enqueue({ projectId: 'project-1', sceneId: 'scene-1', idempotencyKey: 'render-1', payload });
  assert.equal(transport.userId, userId);
  assert.equal(result.job.id, jobId);
  assert.equal(calls[0].url, 'https://project.supabase.co/functions/v1/studio-render/enqueue');
  assert.equal(calls[0].init.headers.authorization, 'Bearer ' + token());
  assert.equal(calls[0].init.headers.apikey, 'p'.repeat(24));
  assert.equal(JSON.parse(calls[0].init.body).payload.ownerId, undefined, 'the server derives ownerId from the verified JWT');
});

test('rejects invalid credentials, path traversal and oversized/invalid job identity before network access', async () => {
  assert.throws(() => createStudioRenderTransport({ supabaseUrl: 'http://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token() }), /HTTPS/);
  assert.throws(() => createStudioRenderTransport({ supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token({ role: 'service_role' }) }), /user-scoped/);
  assert.throws(() => createStudioRenderTransport({ supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token({ exp: 1 }) }), /expired/);
  const transport = createStudioRenderTransport({ supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token(), fetchImpl: async () => { throw new Error('network must not be called'); } });
  await assert.rejects(transport.enqueue({ projectId: 'project-1', sceneId: 'scene-1', idempotencyKey: 'x', payload: { ...payload, inputPrefix: userId + '/other/scene/file' } }), /namespace/);
  await assert.rejects(transport.enqueue({ projectId: '.', sceneId: 'scene-1', idempotencyKey: 'x', payload }), /project ID/);
  await assert.rejects(transport.get('not-a-uuid'), /job ID/);
});

test('gets and cancels jobs through owner-authenticated routes', async () => {
  const urls = [];
  const transport = createStudioRenderTransport({
    supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token(),
    fetchImpl: async (url, init) => { urls.push({ url, init }); return response(200, { job: { id: jobId, status: init.method === 'POST' ? 'cancelled' : 'running' }, idempotent: false }); },
  });
  assert.equal((await transport.get(jobId)).job.status, 'running');
  assert.equal((await transport.cancel(jobId)).job.status, 'cancelled');
  assert.equal(urls[0].init.method, 'GET');
  assert.equal(urls[1].url.endsWith('/jobs/' + jobId + '/cancel'), true);
});

test('surfaces server-side idempotency conflicts with HTTP status and stable code', async () => {
  const transport = createStudioRenderTransport({
    supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token(),
    fetchImpl: async () => response(409, { error: 'idempotency_key_payload_conflict' }),
  });
  await assert.rejects(transport.enqueue({ projectId: 'project-1', sceneId: 'scene-1', idempotencyKey: 'x', payload }), error => error.status === 409 && error.code === 'idempotency_key_payload_conflict');
});

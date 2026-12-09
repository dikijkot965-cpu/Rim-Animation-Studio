import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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


test('ambiguous enqueue network failure retries with the same idempotency key', async () => {
  const calls = [];
  let attempt = 0;
  const transport = createStudioRenderTransport({
    supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token(),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      attempt += 1;
      if (attempt === 1) throw new TypeError('connection reset after request dispatch');
      return response(202, { job: { id: jobId, status: 'queued' }, idempotent: true });
    },
  });
  const result = await transport.enqueue({ projectId: 'project-1', sceneId: 'scene-1', idempotencyKey: 'same-run-id', payload });
  assert.equal(result.job.id, jobId);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.body, calls[1].init.body);
});

test('partial source-frame cleanup uses exact owner/project/scene frame paths and user credentials', async () => {
  const calls = [];
  const transport = createStudioRenderTransport({
    supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token(),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response(200, [{ name: 'frame-000001.png' }, { name: 'frame-000002.png' }]); },
  });
  const prefix = userId + '/project-1/scene-1/run-1';
  const result = await transport.removeSourceFrames({ projectId: 'project-1', sceneId: 'scene-1', prefix, frameCount: 2 });
  assert.deepEqual(result, { deleted: 2 });
  assert.equal(calls[0].url, 'https://project.supabase.co/storage/v1/object/rim-render-artifacts');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].init.headers.authorization, 'Bearer ' + token());
  assert.deepEqual(JSON.parse(calls[0].init.body).prefixes, [prefix + '/frame-000001.png', prefix + '/frame-000002.png']);
});

test('partial source-frame cleanup rejects another account namespace before network access', async () => {
  const transport = createStudioRenderTransport({
    supabaseUrl: 'https://project.supabase.co', anonKey: 'p'.repeat(24), accessToken: token(),
    fetchImpl: async () => { throw new Error('network must not be called'); },
  });
  await assert.rejects(transport.removeSourceFrames({
    projectId: 'project-1', sceneId: 'scene-1',
    prefix: '22222222-2222-4222-8222-222222222222/project-1/scene-1/run-1', frameCount: 2,
  }), /authenticated project namespace/);
});


test('render panel removes partial uploads only before the enqueue request is attempted', async () => {
  const panel = await readFile(new URL('../src/editor/DistributedRenderPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /let enqueueAttempted = false/);
  assert.match(panel, /enqueueAttempted = true;\s*const queued = await currentTransport\.enqueue/);
  assert.match(panel, /if \(!enqueueAttempted && uploadPrefix && expectedFrameCount > 0\)/);
  assert.match(panel, /await cleanupTransport\.removeSourceFrames/);
  assert.match(panel, /if \(controller\.signal\.aborted\) \{\s*try \{\s*await currentTransport\.cancel\(queuedId\)/);
  assert.match(panel, /priority: 0, maxAttempts: 3,\s*\}\);/);
});

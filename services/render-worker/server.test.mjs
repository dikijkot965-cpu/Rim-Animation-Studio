import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRenderWorkerServer, validateRenderJob, buildFfmpegArgs } from './server.mjs';

test('validates bounded render profiles and rejects unsafe dimensions', () => {
  assert.deepEqual(validateRenderJob({ width: 1920, height: 1080, fps: 24, frameCount: 240 }), {
    width: 1920, height: 1080, fps: 24, frameCount: 240,
  });
  assert.throws(() => validateRenderJob({ width: 1921, height: 1080, fps: 24, frameCount: 240 }), /even width/);
  assert.throws(() => validateRenderJob({ width: 7680, height: 4320, fps: 120, frameCount: 240 }), /width/);
  assert.throws(() => validateRenderJob({ width: 1920, height: 1080, fps: 24, frameCount: 999999 }), /frameCount/);
});

test('builds a fixed FFmpeg argument vector without shell interpolation', () => {
  const args = buildFfmpegArgs({ fps: 24, frameCount: 240 }, '/tmp/frames/frame-%06d.png', '/tmp/out.mp4');
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('240'));
  assert.equal(args.at(-1), '/tmp/out.mp4');
  assert.ok(!args.some((value) => value.includes(';')));
});

test('requires auth, accepts ordered PNG frames and supports idempotent retry', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-worker-'));
  const token = 'test-token-that-is-long-enough-for-local-tests';
  const server = createRenderWorkerServer({ token, rootDir, limits: { maxActiveJobs: 1 } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${token}` };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });

  const denied = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 2 }) });
  assert.equal(denied.status, 401);

  const created = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 2 }) });
  assert.equal(created.status, 201);
  const job = await created.json();

  const secondJob = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }) });
  assert.equal(secondJob.status, 429, 'active job limit is enforced');

  const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const upload = (frame) => fetch(`${base}/v1/jobs/${job.id}/frames/${frame}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: pngHeader });
  assert.equal((await upload(2)).status, 409, 'frames must be uploaded in order');
  const wrongType = await fetch(`${base}/v1/jobs/${job.id}/frames/1`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: pngHeader });
  assert.equal(wrongType.status, 415);
  const first = await upload(1);
  assert.equal(first.status, 201);
  const retry = await upload(1);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).idempotent, true);
  assert.equal((await upload(2)).status, 201);

  const complete = await fetch(`${base}/v1/jobs/${job.id}/complete`, { method: 'POST', headers: auth });
  assert.equal(complete.status, 202);
  const status = await fetch(`${base}/v1/jobs/${job.id}`, { headers: auth });
  assert.equal(status.status, 200);
  assert.ok(['encoding', 'failed'].includes((await status.json()).status));
});

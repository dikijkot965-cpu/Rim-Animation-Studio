import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRenderWorkerServer } from '../render-worker/server.mjs';

function pngHeader(width, height) {
  const data = Buffer.alloc(24);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(data);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  if (server.listening) await new Promise(resolve => server.close(resolve));
}

test('reconciles durable frame files and recovers interrupted encoding after restart', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-recovery-'));
  const token = 'restart-recovery-test-token-with-sufficient-length';
  const auth = { authorization: `Bearer ${token}` };
  let server = createRenderWorkerServer({ token, rootDir });
  let base = await listen(server);
  t.after(async () => { await close(server); await rm(rootDir, { recursive: true, force: true }); });

  const created = await fetch(base + '/v1/jobs', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const uploaded = await fetch(`${base}/v1/jobs/${id}/frames/1`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: pngHeader(1920, 1080),
  });
  assert.equal(uploaded.status, 201);
  await close(server);

  const manifestPath = join(rootDir, id, 'job.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.status = 'encoding';
  await writeFile(manifestPath, JSON.stringify(manifest));

  server = createRenderWorkerServer({ token, rootDir, ffmpegPath: '/missing-ffmpeg' });
  base = await listen(server);
  const status = await fetch(base + '/v1/jobs/' + id, { headers: auth });
  assert.equal(status.status, 200);
  const recovered = await status.json();
  assert.equal(recovered.status, 'uploading');
  assert.equal(recovered.uploadedFrames, 1);
  assert.match(recovered.error, /interrupted by worker restart/);

  const retry = await fetch(base + '/v1/jobs/' + id + '/retry', { method: 'POST', headers: auth });
  assert.equal(retry.status, 202);
});

test('lists durable jobs through the queue endpoint', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-queue-list-'));
  const token = 'queue-list-test-token-with-sufficient-length';
  const server = createRenderWorkerServer({ token, rootDir });
  const base = await listen(server);
  t.after(async () => { await close(server); await rm(rootDir, { recursive: true, force: true }); });
  const created = await fetch(base + '/v1/jobs', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(created.status, 201);
  const listed = await fetch(base + '/v1/jobs', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(listed.status, 200);
  const body = await listed.json();
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].status, 'uploading');
});

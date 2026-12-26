import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRenderWorkerServer, validateRenderJob, buildFfmpegArgs } from './server.mjs';

function makePcmWav() {
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0, 'ascii'); wav.writeUInt32LE(38, 4); wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(22050, 24); wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(2, 40); wav.writeInt16LE(0, 44);
  return wav;
}

function makePngHeader(width, height) {
  const header = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

test('enforces exact CORS origin allowlist and answers browser preflight', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-cors-'));
  const token = 'cors-test-token-that-is-long-enough-for-tests-123';
  const server = createRenderWorkerServer({ token, rootDir, allowedOrigins: ['https://studio.example'] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });

  const preflight = await fetch(`${base}/v1/jobs`, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://studio.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://studio.example');
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/i);

  const denied = await fetch(`${base}/healthz`, { headers: { origin: 'https://evil.example' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);

  const health = await fetch(`${base}/healthz`, { headers: { origin: 'https://studio.example' } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), 'https://studio.example');
});

test('validates bounded render profiles and rejects unsafe dimensions', () => {
  assert.deepEqual(validateRenderJob({ width: 1920, height: 1080, fps: 24, frameCount: 240 }), {
    width: 1920, height: 1080, fps: 24, frameCount: 240, hasAudio: false,
  });
  assert.throws(() => validateRenderJob({ width: 1921, height: 1080, fps: 24, frameCount: 240 }), /even width/);
  assert.throws(() => validateRenderJob({ width: 7680, height: 4320, fps: 120, frameCount: 240 }), /width/);
  assert.throws(() => validateRenderJob({ width: 1920, height: 1080, fps: 24, frameCount: 999999 }), /frameCount/);
});

test('builds a fixed FFmpeg argument vector without shell interpolation', () => {
  const args = buildFfmpegArgs({ fps: 24, frameCount: 240 }, '/tmp/frames/frame-%06d.png', '/tmp/out.mp4');
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('240'));
  assert.ok(args.includes('-frames:v'), 'silent renders retain an explicit frame-count cap');
  assert.ok(args.includes('-fs'));
  assert.equal(args.at(-1), '/tmp/out.mp4');
  assert.ok(!args.some((value) => value.includes(';')));
  const audioArgs = buildFfmpegArgs({ fps: 24, frameCount: 240, hasAudio: true }, '/tmp/job/frame-%06d.png', '/tmp/job/out.mp4');
  assert.ok(audioArgs.includes('/tmp/job/audio.wav'));
  assert.ok(audioArgs.includes('aac'));
  assert.ok(audioArgs.includes('1:a:0'));
  assert.ok(!audioArgs.includes('-an'));
  assert.ok(!audioArgs.includes('-frames:v'), 'audio renders use the shared duration cap so video frame termination cannot truncate AAC');
  assert.ok(!audioArgs.includes('aresample=async=1:first_pts=0'), 'already timestamped PCM WAV must not be asynchronously resampled during muxing');
  assert.ok(audioArgs.includes('apad=pad_dur=1,atrim=end_sample=441000,asetpts=N/SR/TB'), 'AAC timestamps are normalized, padded and trimmed to the exact frame-derived 44.1 kHz sample count');
  assert.ok(audioArgs.includes('-t') && audioArgs[audioArgs.indexOf('-t') + 1] === '10', 'mux output is capped to the same scene duration');
  assert.deepEqual(audioArgs.slice(audioArgs.indexOf('-c:a'), audioArgs.indexOf('-c:a') + 4), ['-c:a', 'aac', '-b:a', '192k']);
});

test('requires auth, accepts ordered PNG frames and supports idempotent retry', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-worker-'));
  const token = 'test-token-that-is-long-enough-for-local-tests';
  const fakeFfmpeg = join(rootDir, 'fake-ffmpeg.sh');
  await writeFile(fakeFfmpeg, '#!/bin/sh\nfor arg do output="$arg"; done\nprintf "fake-mp4-content" > "$output"\n');
  await chmod(fakeFfmpeg, 0o700);
  const server = createRenderWorkerServer({ token, rootDir, ffmpegPath: fakeFfmpeg, limits: { maxActiveJobs: 1 } });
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

  const pngHeader = makePngHeader(1920, 1080);
  const upload = (frame) => fetch(`${base}/v1/jobs/${job.id}/frames/${frame}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: pngHeader });
  assert.equal((await upload(2)).status, 409, 'frames must be uploaded in order');
  const malformedPng = await fetch(`${base}/v1/jobs/${job.id}/frames/1`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: Buffer.alloc(24, 1),
  });
  assert.equal(malformedPng.status, 400, 'invalid PNG signature and IHDR must be rejected');
  const wrongDimensions = await fetch(`${base}/v1/jobs/${job.id}/frames/1`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: makePngHeader(3840, 2160),
  });
  assert.equal(wrongDimensions.status, 400, 'PNG dimensions must match the declared render profile');
  const wrongType = await fetch(`${base}/v1/jobs/${job.id}/frames/1`, { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: pngHeader });
  assert.equal(wrongType.status, 415);
  // Competing payloads for the same sequence number must not overwrite one another.
  const payloadA = Buffer.concat([pngHeader, Buffer.from('attempt-A')]);
  const payloadB = Buffer.concat([pngHeader, Buffer.from('attempt-B')]);
  const concurrent = await Promise.all([
    fetch(`${base}/v1/jobs/${job.id}/frames/1`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: payloadA }),
    fetch(`${base}/v1/jobs/${job.id}/frames/1`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: payloadB }),
  ]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [201, 409],
    'only one competing payload may claim the next frame number');
  const acceptedPayload = concurrent[0].status === 201 ? payloadA : payloadB;
  const retryAccepted = await fetch(`${base}/v1/jobs/${job.id}/frames/1`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: acceptedPayload,
  });
  assert.equal(retryAccepted.status, 200, 'retrying the accepted bytes remains idempotent');
  assert.equal((await retryAccepted.json()).idempotent, true);
  assert.equal((await upload(2)).status, 201);

  const completeRequests = await Promise.all([
    fetch(`${base}/v1/jobs/${job.id}/complete`, { method: 'POST', headers: auth }),
    fetch(`${base}/v1/jobs/${job.id}/complete`, { method: 'POST', headers: auth }),
  ]);
  assert.deepEqual(completeRequests.map((response) => response.status).sort(), [202, 409],
    'only one completion request may transition the job into encoding');
  let jobStatus;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const status = await fetch(`${base}/v1/jobs/${job.id}`, { headers: auth });
    assert.equal(status.status, 200);
    jobStatus = await status.json();
    if (jobStatus.status === 'complete' || jobStatus.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(jobStatus.status, 'complete');
  assert.equal(jobStatus.outputSha256.length, 64);
  assert.equal(jobStatus.checksumAlgorithm, 'sha256');
  assert.equal(jobStatus.audioIncluded, false);
  assert.equal(jobStatus.downloadUrl, `/v1/jobs/${job.id}/output');
  const output = await fetch(`${base}/v1/jobs/${job.id}/output`, { headers: auth });
  assert.equal(output.status, 200);
  assert.equal(output.headers.get('x-rim-output-sha256'), jobStatus.outputSha256);
  assert.equal(output.headers.get('x-rim-audio-included'), 'false');
  assert.equal(await output.text(), 'fake-mp4-content');
});

test('uploads a validated WAV mix and requires it before MP4 encoding', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-audio-'));
  const token = 'audio-mux-test-token-that-is-long-enough-123';
  const fakeFfmpeg = join(rootDir, 'fake-ffmpeg.sh');
  await writeFile(fakeFfmpeg, '#!/bin/sh\nfor arg do output="$arg"; done\nprintf "fake-mp4-content" > "$output"\n');
  await chmod(fakeFfmpeg, 0o700);
  const server = createRenderWorkerServer({ token, rootDir, ffmpegPath: fakeFfmpeg });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: `Bearer ${token}` };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });
  const created = await fetch(`${base}/v1/jobs`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1, hasAudio: true }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const png = makePngHeader(1920, 1080);
  assert.equal((await fetch(`${base}/v1/jobs/${id}/frames/1`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: png })).status, 201);
  assert.equal((await fetch(`${base}/v1/jobs/${id}/complete`, { method: 'POST', headers: auth })).status, 409);
  const invalid = await fetch(`${base}/v1/jobs/${id}/audio`, { method: 'PUT', headers: { ...auth, 'content-type': 'audio/wav' }, body: Buffer.alloc(64) });
  assert.equal(invalid.status, 415);
  const wav = makePcmWav();
  const upload = () => fetch(`${base}/v1/jobs/${id}/audio`, { method: 'PUT', headers: { ...auth, 'content-type': 'audio/wav' }, body: wav });
  const accepted = await upload();
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).audioUploaded, true);
  const retry = await upload();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).idempotent, true);
  assert.equal((await fetch(`${base}/v1/jobs/${id}/complete`, { method: 'POST', headers: auth })).status, 202);
  let status;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    status = await (await fetch(`${base}/v1/jobs/${id}`, { headers: auth })).json();
    if (status.status === 'complete' || status.status === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(status.status, 'complete');
  assert.equal(status.audioIncluded, true, 'completed audio renders expose the actual muxed-audio state');
  assert.equal(status.checksumAlgorithm, 'sha256');
  assert.match(status.downloadUrl, new RegExp('^/v1/jobs/' + id + '/output

test('reserves input and output capacity before accepting a job', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-quota-'));
  const token = 'quota-test-token-that-is-long-enough-123456';
  const server = createRenderWorkerServer({
    token, rootDir, ffmpegPath: '/missing-ffmpeg',
    limits: { maxJobBytes: 600, maxOutputBytes: 500, maxTotalBytes: 1000 },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/jobs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(response.status, 507);
});


test('serializes job deletion against concurrent frame uploads', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-delete-race-'));
  const token = 'delete-race-token-that-is-long-enough-12345';
  const server = createRenderWorkerServer({ token, rootDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${token}` };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });

  const created = await fetch(`${base}/v1/jobs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const frame = Buffer.concat([makePngHeader(1920, 1080), Buffer.alloc(256 * 1024, 7)]);
  const upload = fetch(`${base}/v1/jobs/${id}/frames/1`, {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'image/png' },
    body: frame,
  });
  const deletion = fetch(`${base}/v1/jobs/${id}`, { method: 'DELETE', headers: auth });
  const [uploadResponse, deleteResponse] = await Promise.all([upload, deletion]);
  assert.ok([201, 404].includes(uploadResponse.status),
    `upload must either commit before deletion or observe the deleted job (got ${uploadResponse.status})`);
  assert.equal(deleteResponse.status, 200);
  const statusAfterDelete = await fetch(`${base}/v1/jobs/${id}`, { headers: auth });
  assert.equal(statusAfterDelete.status, 404);
});
));
});

test('reserves input and output capacity before accepting a job', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-quota-'));
  const token = 'quota-test-token-that-is-long-enough-123456';
  const server = createRenderWorkerServer({
    token, rootDir, ffmpegPath: '/missing-ffmpeg',
    limits: { maxJobBytes: 600, maxOutputBytes: 500, maxTotalBytes: 1000 },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/jobs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(response.status, 507);
});


test('serializes job deletion against concurrent frame uploads', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'rim-render-delete-race-'));
  const token = 'delete-race-token-that-is-long-enough-12345';
  const server = createRenderWorkerServer({ token, rootDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${token}` };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(rootDir, { recursive: true, force: true });
  });

  const created = await fetch(`${base}/v1/jobs`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ width: 1920, height: 1080, fps: 24, frameCount: 1 }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const frame = Buffer.concat([makePngHeader(1920, 1080), Buffer.alloc(256 * 1024, 7)]);
  const upload = fetch(`${base}/v1/jobs/${id}/frames/1`, {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'image/png' },
    body: frame,
  });
  const deletion = fetch(`${base}/v1/jobs/${id}`, { method: 'DELETE', headers: auth });
  const [uploadResponse, deleteResponse] = await Promise.all([upload, deletion]);
  assert.ok([201, 404].includes(uploadResponse.status),
    `upload must either commit before deletion or observe the deleted job (got ${uploadResponse.status})`);
  assert.equal(deleteResponse.status, 200);
  const statusAfterDelete = await fetch(`${base}/v1/jobs/${id}`, { headers: auth });
  assert.equal(statusAfterDelete.status, 404);
});

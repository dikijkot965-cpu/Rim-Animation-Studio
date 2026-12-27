import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, chmod, readdir, copyFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRenderWorkerServer } from '../services/render-worker/server.mjs';

const root = resolve(import.meta.dirname, '..');
const out = await mkdtemp(join(root, '.rim-render-pipeline-test-'));
const workerDir = await mkdtemp(join(tmpdir(), 'rim-render-pipeline-worker-'));
const fakeFfmpeg = join(workerDir, 'fake-ffmpeg.sh');
const token = 'integration-test-token-long-enough-for-worker-12345';
let server;
const makePngHeader = (width, height) => {
  const header = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
};

try {
  await writeFile(join(out, 'package.json'), '{"type":"commonjs"}');
  const compile = spawnSync('tsc', [
    join(root, 'src/core/types.ts'),
    join(root, 'src/animation/interpolate.ts'),
    join(root, 'src/animation/skeleton.ts'),
    join(root, 'src/animation/meshDeformation.ts'),
    join(root, 'src/animation/characterSkinning.ts'),
    join(root, 'src/animation/sceneEvaluator.ts'),
    join(root, 'src/animation/videoExport.ts'),
    '--target', 'ES2022', '--module', 'commonjs', '--outDir', out, '--strict', '--skipLibCheck',
  ], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  await copyFile(join(root, 'src/animation/constraints.mjs'), join(out, 'animation/constraints.mjs'));
  await copyFile(join(root, 'src/animation/rigReadback.mjs'), join(out, 'animation/rigReadback.mjs'));
  await copyFile(join(root, 'src/animation/faceAnimation.mjs'), join(out, 'animation/faceAnimation.mjs'));
  // The CommonJS test build still loads the app's native ESM audio helpers.
  // Mirror the production module layout so videoExport can resolve its audio dependencies.
  await mkdir(join(out, 'audio'), { recursive: true });
  for (const module of ['audioAutomation.mjs', 'audioRouting.mjs', 'audioEffects.mjs']) {
    await copyFile(join(root, 'src/audio', module), join(out, 'audio', module));
  }

  await writeFile(fakeFfmpeg, '#!/bin/sh\nfor arg do output="$arg"; done\nprintf "integration-mp4" > "$output"\n');
  await chmod(fakeFfmpeg, 0o700);
  server = createRenderWorkerServer({ token, rootDir: workerDir, ffmpegPath: fakeFfmpeg });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const cameraRotations = [];
  const cameraScales = [];
  const context = {
    globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1,
    clearRect() {}, fillRect() {}, strokeRect() {}, save() {}, restore() {},
    translate() {}, rotate(angle) { cameraRotations.push(angle); }, scale(x, y) { cameraScales.push([x, y]); }, beginPath() {}, moveTo() {}, lineTo() {},
    ellipse() {}, arc() {}, fill() {}, stroke() {}, closePath() {}, quadraticCurveTo() {},
  };
  const originalDocument = globalThis.document;
  globalThis.document = {
    createElement(name) {
      assert.equal(name, 'canvas');
      return {
        width: 0, height: 0,
        getContext: () => context,
        toBlob(callback) { callback(new Blob([makePngHeader(this.width, this.height)], { type: 'image/png' })); },
      };
    },
  };

  try {
    const { createProject } = await import(`file://${join(out, 'core/types.js')}`);
    const { renderSceneToMp4 } = await import(`file://${join(out, 'animation/videoExport.js')}`);
    const project = createProject('Worker integration');
    project.scenes[0].durationFrames = 4;
    project.scenes[0].camera = {
      x: project.settings.width / 2,
      y: project.settings.height / 2,
      zoom: 1,
      rotation: 0,
      keyframes: [
        { id: 'camera-export-start', frame: 1, x: 960, y: 540, zoom: 1, rotation: 0, easing: 'ease-in-out' },
        { id: 'camera-export-end', frame: 4, x: 960, y: 540, zoom: 1.25, rotation: 45, easing: 'ease-in-out' },
      ],
    };
    const progress = [];
    const mp4 = await renderSceneToMp4(project, project.scenes[0].id, {
      baseUrl, token, pollIntervalMs: 250, timeoutMs: 10_000,
    }, update => progress.push(update.phase));
    assert.equal(mp4.type, 'video/mp4');
    assert.equal(await mp4.text(), 'integration-mp4');
    assert.deepEqual(progress, ['upload', 'upload', 'upload', 'upload', 'encode', 'download']);
    assert.ok(cameraRotations.some(angle => Math.abs(angle + Math.PI / 4) < 1e-6), 'the final MP4 frame applies the animated 45-degree camera rotation');
    assert.ok(cameraScales.some(([x, y]) => Math.abs(x - 1.25) < 1e-6 && Math.abs(y - 1.25) < 1e-6), 'the final MP4 frame applies the animated camera zoom');
    assert.deepEqual(await readdir(workerDir), ['fake-ffmpeg.sh'],
      'completed worker jobs are deleted after the MP4 has been downloaded');
    console.log('PASS: four animated camera frames stream to the authenticated FFmpeg worker and return MP4 with cleanup');
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
} finally {
  if (server?.listening) await new Promise(resolveClose => server.close(resolveClose));
  await rm(out, { recursive: true, force: true });
  await rm(workerDir, { recursive: true, force: true });
}

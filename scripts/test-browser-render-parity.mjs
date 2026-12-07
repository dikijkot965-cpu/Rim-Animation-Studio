import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { renderSceneFramePng } from '../services/mcp-server/headlessRenderer.mjs';

const root = resolve(import.meta.dirname, '..');
const fixturePath = join(root, 'fixtures/pixel-diff-v1.rimanim');
const reportPath = resolve(process.env.RIM_PIXEL_DIFF_REPORT ?? join(tmpdir(), 'rim-pixel-diff-report.json'));
const frameOutputDir = resolve(process.env.RIM_PIXEL_DIFF_FRAME_DIR ?? reportPath + '.frames');
const maxDiffPixelPercent = Number(process.env.RIM_PIXEL_DIFF_MAX_PIXEL_PERCENT ?? 10);
const maxMeanChannelError = Number(process.env.RIM_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR ?? 1);
const project = JSON.parse(await readFile(fixturePath, 'utf8'));

function findExecutable(candidates) {
  for (const candidate of candidates) {
    const result = spawnSync('which', [candidate], { encoding: 'utf8' });
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  }
  return null;
}
async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolveListen));
  const port = server.address().port;
  await new Promise(resolveClose => server.close(resolveClose));
  return port;
}
async function waitFor(check, label, timeoutMs = 20000) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeoutMs) {
    try { const value = await check(); if (value) return value; }
    catch (error) { lastError = error; }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 150));
  }
  throw new Error('Timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''));
}
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolveExit => child.once('exit', resolveExit));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise(resolveDelay => setTimeout(resolveDelay, 5000))]);
  if (child.exitCode === null && child.signalCode === null) {
    const killed = new Promise(resolveExit => child.once('exit', resolveExit));
    child.kill('SIGKILL');
    await killed;
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodeRgbaPng(png) {
  const signature = Buffer.from([137,80,78,71,13,10,26,10]);
  assert.ok(png.subarray(0, 8).equals(signature), 'PNG signature is valid');
  let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const compressed = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset); const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9];
      assert.equal(bitDepth, 8, 'Only 8-bit PNG is supported by the parity harness');
      assert.equal(colorType, 6, 'Only RGBA PNG is supported by the parity harness');
      assert.equal(data[12], 0, 'Interlaced PNG is not supported by the parity harness');
    } else if (type === 'IDAT') compressed.push(data);
    else if (type === 'IEND') break;
    offset += length + 12;
  }
  assert.ok(width > 0 && height > 0, 'PNG dimensions are valid');
  assert.ok(compressed.length > 0, 'PNG contains image data');
  const raw = awaitInflateSync(Buffer.concat(compressed));
  const stride = width * 4;
  assert.equal(raw.length, height * (stride + 1), 'PNG scanline data matches the declared dimensions');
  const rgba = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const source = y * (stride + 1) + 1;
    const target = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x], left = x >= 4 ? rgba[target + x - 4] : 0;
      const up = y > 0 ? rgba[target + x - stride] : 0;
      const upperLeft = y > 0 && x >= 4 ? rgba[target + x - stride - 4] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = Math.floor((left + up) / 2);
      else if (filter === 4) predictor = paeth(left, up, upperLeft);
      else if (filter !== 0) throw new Error('Unsupported PNG filter: ' + filter);
      rgba[target + x] = (value + predictor) & 255;
    }
  }
  return { width, height, rgba };
}
import { inflateSync as awaitInflateSync } from 'node:zlib';

function comparePngs(reference, actual) {
  assert.equal(reference.width, actual.width, 'Canvas and Node image widths match');
  assert.equal(reference.height, actual.height, 'Canvas and Node image heights match');
  const channelNames = ['red', 'green', 'blue', 'alpha'];
  const channelAbsoluteError = [0, 0, 0, 0];
  const channelMaxError = [0, 0, 0, 0];
  let absoluteError = 0, maxChannelError = 0;
  let exactDifferentPixels = 0, differentPixels = 0;
  let exactAlphaDifferentPixels = 0, alphaDifferentPixels = 0;
  let minX = reference.width, minY = reference.height, maxX = -1, maxY = -1;
  for (let pixel = 0; pixel < reference.width * reference.height; pixel += 1) {
    let pixelExactlyDifferent = false, pixelDifferent = false;
    for (let channel = 0; channel < 4; channel += 1) {
      const delta = Math.abs(reference.rgba[pixel * 4 + channel] - actual.rgba[pixel * 4 + channel]);
      absoluteError += delta;
      channelAbsoluteError[channel] += delta;
      maxChannelError = Math.max(maxChannelError, delta);
      channelMaxError[channel] = Math.max(channelMaxError[channel], delta);
      if (delta !== 0) pixelExactlyDifferent = true;
      if (delta > 2) pixelDifferent = true;
      if (channel === 3 && delta !== 0) exactAlphaDifferentPixels += 1;
      if (channel === 3 && delta > 2) alphaDifferentPixels += 1;
    }
    if (pixelExactlyDifferent) exactDifferentPixels += 1;
    if (pixelDifferent) {
      differentPixels += 1;
      const x = pixel % reference.width, y = Math.floor(pixel / reference.width);
      minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
  }
  const pixelCount = reference.width * reference.height;
  return {
    width: reference.width, height: reference.height,
    maxChannelError,
    maxChannelErrorByChannel: Object.fromEntries(channelNames.map((name, index) => [name, channelMaxError[index]])),
    meanAbsoluteChannelError: Number((absoluteError / (pixelCount * 4)).toFixed(4)),
    meanAbsoluteChannelErrorByChannel: Object.fromEntries(channelNames.map((name, index) => [name, Number((channelAbsoluteError[index] / pixelCount).toFixed(4))])),
    exactDifferentPixels,
    exactDifferentPixelPercent: Number((exactDifferentPixels / pixelCount * 100).toFixed(4)),
    differentPixels,
    differentPixelPercent: Number((differentPixels / pixelCount * 100).toFixed(4)),
    exactAlphaDifferentPixels,
    alphaDifferentPixels,
    exactAlphaDifferentPixelPercent: Number((exactAlphaDifferentPixels / pixelCount * 100).toFixed(4)),
    alphaDifferentPixelPercent: Number((alphaDifferentPixels / pixelCount * 100).toFixed(4)),
    differenceBounds: differentPixels ? { minX, minY, maxX, maxY } : null,
  };
}

const chrome = process.env.CHROMIUM_PATH ?? findExecutable(['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome']);
assert.ok(chrome, 'Chromium is required. Install chromium or set CHROMIUM_PATH.');
const vitePort = await freePort(), debugPort = await freePort();
const viteUrl = 'http://127.0.0.1:' + vitePort;
const temp = await mkdtemp(join(tmpdir(), 'rim-pixel-diff-'));
const vite = spawn(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'], { cwd: root, stdio: 'ignore' });
const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=' + debugPort,
  '--user-data-dir=' + join(temp, 'profile'), 'about:blank'], { stdio: 'ignore' });
let socket;
try {
  await waitFor(async () => (await fetch(viteUrl)).ok, 'Vite development server');
  const version = await waitFor(async () => {
    const response = await fetch('http://127.0.0.1:' + debugPort + '/json/version');
    return response.ok ? response.json() : null;
  }, 'Chromium DevTools endpoint');
  const targetResponse = await fetch('http://127.0.0.1:' + debugPort + '/json/new?' + encodeURIComponent(viteUrl + '/pixel-diff-harness.html'), { method: 'PUT' });
  assert.equal(targetResponse.status, 200, 'Chromium creates the pixel-diff page target');
  const target = await targetResponse.json();
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => { socket.addEventListener('open', resolveOpen, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  const cdp = (method, params = {}) => new Promise((resolveCommand, rejectCommand) => {
    const id = ++nextId; pending.set(id, { resolve: resolveCommand, reject: rejectCommand });
    socket.send(JSON.stringify({ id, method, params }));
  });
  await cdp('Runtime.enable');
  await waitFor(async () => {
    const result = await cdp('Runtime.evaluate', { expression: 'window.rimPixelHarnessReady === true', returnByValue: true });
    return result.result?.value === true;
  }, 'production CanvasStage module to load');
  const browserResult = await cdp('Runtime.evaluate', { expression: 'window.renderRimPixelDiffFrames()', awaitPromise: true, returnByValue: true });
  if (browserResult.exceptionDetails) throw new Error(browserResult.exceptionDetails.text ?? 'Browser Canvas rendering failed');
  const browserFrames = browserResult.result.value;
  assert.equal(browserFrames.length, project.scenes.length * 3, 'Browser rendered every reference frame');
  const reports = [];
  for (const browserFrame of browserFrames) {
    const scene = project.scenes.find(item => item.id === browserFrame.sceneId);
    assert.ok(scene, 'Browser frame maps to a .rimanim scene');
    const nodeFrame = renderSceneFramePng(project, scene, browserFrame.frame);
    const browserPng = Buffer.from(browserFrame.dataUrl.split(',')[1], 'base64');
    await mkdir(frameOutputDir, { recursive: true });
    const frameBase = scene.id + '-frame-' + browserFrame.frame;
    await writeFile(join(frameOutputDir, frameBase + '.browser.png'), browserPng);
    await writeFile(join(frameOutputDir, frameBase + '.node.png'), nodeFrame.png);
    const metrics = comparePngs(decodeRgbaPng(browserPng), decodeRgbaPng(nodeFrame.png));
    reports.push({ sceneId: scene.id, frame: browserFrame.frame, ...metrics });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    fixture: 'fixtures/pixel-diff-v1.rimanim',
    frameArtifactsDirectory: frameOutputDir,
    browser: version.Browser,
    renderers: { browser: 'CanvasStage.drawSceneContent / CanvasRenderingContext2D', node: 'renderSceneFramePng / software RGBA rasterizer' },
    thresholds: { maxDiffPixelPercent, maxMeanChannelError, maxChannelError: Number(process.env.RIM_PIXEL_DIFF_MAX_CHANNEL_ERROR ?? 100), pixelChannelDeltaIgnoredForTolerantCount: 2 },
    frames: reports,
    summary: {
      frames: reports.length,
      worstDifferentPixelPercent: Math.max(...reports.map(item => item.differentPixelPercent)),
      worstMeanAbsoluteChannelError: Math.max(...reports.map(item => item.meanAbsoluteChannelError)),
      worstMaxChannelError: Math.max(...reports.map(item => item.maxChannelError)),
      worstAlphaDifferentPixelPercent: Math.max(...reports.map(item => item.alphaDifferentPixelPercent)),
      worstExactDifferentPixelPercent: Math.max(...reports.map(item => item.exactDifferentPixelPercent)),
    },
  };
  await mkdir(join(reportPath, '..'), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  for (const item of reports) {
    console.log('PIXEL-DIFF', JSON.stringify({ sceneId: item.sceneId, frame: item.frame, differentPixelPercent: item.differentPixelPercent,
      meanAbsoluteChannelError: item.meanAbsoluteChannelError, maxChannelError: item.maxChannelError,
      exactDifferentPixelPercent: item.exactDifferentPixelPercent, alphaDifferentPixelPercent: item.alphaDifferentPixelPercent,
      differenceBounds: item.differenceBounds }));
  }
  assert.ok(report.summary.worstDifferentPixelPercent <= maxDiffPixelPercent,
    'Pixel-diff percentage ' + report.summary.worstDifferentPixelPercent + '% exceeds ' + maxDiffPixelPercent + '%; see ' + reportPath);
  assert.ok(report.summary.worstMeanAbsoluteChannelError <= maxMeanChannelError,
    'Mean channel error ' + report.summary.worstMeanAbsoluteChannelError + ' exceeds ' + maxMeanChannelError + '; see ' + reportPath);
  assert.ok(report.summary.worstMaxChannelError <= report.thresholds.maxChannelError,
    'Maximum channel error ' + report.summary.worstMaxChannelError + ' exceeds ' + report.thresholds.maxChannelError + '; see ' + reportPath);
  console.log('PASS: browser Canvas and Node headless renderers compared pixel-by-pixel; report: ' + reportPath);
} finally {
  if (socket?.readyState === WebSocket.OPEN) socket.close();
  await Promise.all([stopChild(browser), stopChild(vite)]);
  await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

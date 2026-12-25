import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { renderSceneFramePng } from '../services/mcp-server/headlessRenderer.mjs';

const root = resolve(import.meta.dirname, '..');
const highResolutionFixturePath = 'fixtures/pixel-diff-1920x1080.rimanim';
const fixturePaths = ['fixtures/pixel-diff-v1.rimanim', 'fixtures/pixel-diff-image-import.rimanim', 'fixtures/first-test-cartoon.rimanim', highResolutionFixturePath, 'fixtures/pixel-diff-character-mesh.rimanim', 'fixtures/pixel-diff-animation-layers.rimanim', 'fixtures/raster-cel-parity.rimanim'];
const fixtures = new Map(await Promise.all(fixturePaths.map(async fixturePath => [
  fixturePath,
  JSON.parse(await readFile(join(root, fixturePath), 'utf8')),
])));
const reportPath = resolve(process.env.RIM_PIXEL_DIFF_REPORT ?? join(tmpdir(), 'rim-pixel-diff-report.json'));
const frameOutputDir = resolve(process.env.RIM_PIXEL_DIFF_FRAME_DIR ?? reportPath + '.frames');
const maxDiffPixelPercent = Number(process.env.RIM_PIXEL_DIFF_MAX_PIXEL_PERCENT ?? 5.5);
const maxMeanChannelError = Number(process.env.RIM_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR ?? 0.5);
const maxCharacterDiffPixelPercent = Number(process.env.RIM_CHARACTER_PIXEL_DIFF_MAX_PIXEL_PERCENT ?? 5.5);
const maxCharacterMeanChannelError = Number(process.env.RIM_CHARACTER_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR ?? 1.0);
const maxCharacterChannelError = Number(process.env.RIM_CHARACTER_PIXEL_DIFF_MAX_CHANNEL_ERROR ?? 180);
const maxMeshDiffPixelPercent = Number(process.env.RIM_MESH_PIXEL_DIFF_MAX_PIXEL_PERCENT ?? 4.0);
const maxMeshMeanChannelError = Number(process.env.RIM_MESH_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR ?? 0.70);
const maxMeshChannelError = Number(process.env.RIM_MESH_PIXEL_DIFF_MAX_CHANNEL_ERROR ?? 180);
const maxImageDiffPixelPercent = Number(process.env.RIM_IMAGE_PIXEL_DIFF_MAX_PIXEL_PERCENT ?? 0.1);
const maxImageMeanChannelError = Number(process.env.RIM_IMAGE_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR ?? 0.01);
const maxImageChannelError = Number(process.env.RIM_IMAGE_PIXEL_DIFF_MAX_CHANNEL_ERROR ?? 2);
const maxImageExactDiffPixelPercent = Number(process.env.RIM_IMAGE_PIXEL_DIFF_MAX_EXACT_PIXEL_PERCENT ?? 1.0);
const vectorFixturePath = 'fixtures/pixel-diff-v1.rimanim';
const highResolutionFixture = fixtures.get(highResolutionFixturePath);
assert.equal(highResolutionFixture.settings.width, 1920, 'high-resolution fixture width is 1920');
assert.equal(highResolutionFixture.settings.height, 1080, 'high-resolution fixture height is 1080');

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
  const visibleAbsoluteError = [0, 0, 0, 0];
  const visibleMaxError = [0, 0, 0, 0];
  let visibleAbsoluteErrorTotal = 0, maxChannelError = 0;
  let straightAbsoluteErrorTotal = 0, maxStraightRgbChannelError = 0, maxAlphaChannelError = 0;
  let exactDifferentPixels = 0, differentPixels = 0, exactStraightDifferentPixels = 0;
  let exactAlphaDifferentPixels = 0, alphaDifferentPixels = 0;
  let minX = reference.width, minY = reference.height, maxX = -1, maxY = -1;
  for (let pixel = 0; pixel < reference.width * reference.height; pixel += 1) {
    const offset = pixel * 4;
    const referenceAlpha = reference.rgba[offset + 3] / 255;
    const actualAlpha = actual.rgba[offset + 3] / 255;
    let pixelExactlyDifferent = false, pixelDifferent = false, pixelStraightDifferent = false;
    for (let channel = 0; channel < 3; channel += 1) {
      const straightDelta = Math.abs(reference.rgba[offset + channel] - actual.rgba[offset + channel]);
      straightAbsoluteErrorTotal += straightDelta;
      maxStraightRgbChannelError = Math.max(maxStraightRgbChannelError, straightDelta);
      if (straightDelta !== 0) pixelStraightDifferent = true;
      // Compare visible color in premultiplied-alpha space. Straight RGB values
      // at nearly-transparent antialiased edge pixels can differ dramatically
      // while contributing almost no visible color to the final composite.
      const referencePremultiplied = Math.round(reference.rgba[offset + channel] * referenceAlpha);
      const actualPremultiplied = Math.round(actual.rgba[offset + channel] * actualAlpha);
      const visibleDelta = Math.abs(referencePremultiplied - actualPremultiplied);
      visibleAbsoluteErrorTotal += visibleDelta;
      visibleAbsoluteError[channel] += visibleDelta;
      maxChannelError = Math.max(maxChannelError, visibleDelta);
      visibleMaxError[channel] = Math.max(visibleMaxError[channel], visibleDelta);
      if (visibleDelta !== 0) pixelExactlyDifferent = true;
      if (visibleDelta > 2) pixelDifferent = true;
    }
    const alphaDelta = Math.abs(reference.rgba[offset + 3] - actual.rgba[offset + 3]);
    straightAbsoluteErrorTotal += alphaDelta;
    visibleAbsoluteErrorTotal += alphaDelta;
    visibleAbsoluteError[3] += alphaDelta;
    maxChannelError = Math.max(maxChannelError, alphaDelta);
    visibleMaxError[3] = Math.max(visibleMaxError[3], alphaDelta);
    maxAlphaChannelError = Math.max(maxAlphaChannelError, alphaDelta);
    if (alphaDelta !== 0) {
      pixelExactlyDifferent = true;
      pixelStraightDifferent = true;
      exactAlphaDifferentPixels += 1;
    }
    if (alphaDelta > 2) {
      pixelDifferent = true;
      alphaDifferentPixels += 1;
    }
    if (pixelStraightDifferent) exactStraightDifferentPixels += 1;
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
    maxChannelErrorByChannel: Object.fromEntries(channelNames.map((name, index) => [name, visibleMaxError[index]])),
    meanAbsoluteChannelError: Number((visibleAbsoluteErrorTotal / (pixelCount * 4)).toFixed(4)),
    meanAbsoluteChannelErrorByChannel: Object.fromEntries(channelNames.map((name, index) => [name, Number((visibleAbsoluteError[index] / pixelCount).toFixed(4))])),
    maxStraightRgbChannelError,
    maxAlphaChannelError,
    meanAbsoluteStraightRgbaChannelError: Number((straightAbsoluteErrorTotal / (pixelCount * 4)).toFixed(4)),
    exactDifferentPixels,
    exactDifferentPixelPercent: Number((exactDifferentPixels / pixelCount * 100).toFixed(4)),
    differentPixels,
    differentPixelPercent: Number((differentPixels / pixelCount * 100).toFixed(4)),
    exactStraightDifferentPixels,
    exactStraightDifferentPixelPercent: Number((exactStraightDifferentPixels / pixelCount * 100).toFixed(4)),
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
  const expectedFrames = 47;
  assert.equal(browserFrames.length, expectedFrames, 'Browser rendered all vector, imported-image, raster and character reference frames');
  const reports = [];
  for (const browserFrame of browserFrames) {
    const fixturePath = browserFrame.fixture;
    const project = fixtures.get(fixturePath);
    assert.ok(project, 'Browser frame maps to a known .rimanim fixture: ' + fixturePath);
    const scene = project.scenes.find(item => item.id === browserFrame.sceneId);
    assert.ok(scene, 'Browser frame maps to a .rimanim scene');
    const nodeFrame = renderSceneFramePng(project, scene, browserFrame.frame);
    const browserPng = Buffer.from(browserFrame.dataUrl.split(',')[1], 'base64');
    await mkdir(frameOutputDir, { recursive: true });
    const fixturePrefix = fixturePath.split('/').at(-1).replace(/\\.rimanim$/, '');
    const frameBase = fixturePrefix + '-' + scene.id + '-frame-' + browserFrame.frame;
    await writeFile(join(frameOutputDir, frameBase + '.browser.png'), browserPng);
    await writeFile(join(frameOutputDir, frameBase + '.node.png'), nodeFrame.png);
    const metrics = comparePngs(decodeRgbaPng(browserPng), decodeRgbaPng(nodeFrame.png));
    reports.push({ fixture: fixturePath, sceneId: scene.id, frame: browserFrame.frame, ...metrics });
  }
  const imageReports = reports.filter(item => item.fixture === 'fixtures/pixel-diff-image-import.rimanim');
  assert.equal(imageReports.length, 1, 'The imported RGBA PNG image and mirrored transform are compared');
  assert.ok(imageReports.every(item => item.differentPixelPercent <= maxImageDiffPixelPercent && item.meanAbsoluteChannelError <= maxImageMeanChannelError && item.maxChannelError <= maxImageChannelError && item.exactDifferentPixelPercent <= maxImageExactDiffPixelPercent && item.alphaDifferentPixelPercent === 0 && item.exactAlphaDifferentPixelPercent === 0), 'Browser Canvas and headless PNG image rendering must remain within the strict image pixel-diff gate');
  const rasterReports = reports.filter(item => item.fixture === 'fixtures/raster-cel-parity.rimanim');
  assert.equal(rasterReports.length, 2, 'Both native raster cel frame exposures are compared');
  assert.ok(rasterReports.every(item => item.differentPixelPercent <= maxDiffPixelPercent && item.meanAbsoluteChannelError <= maxMeanChannelError && item.maxChannelError <= 80), 'Browser Canvas and headless RGBA raster cel output must remain within the established pixel-diff gate');
  const vectorReports = reports.filter(item => item.fixture === vectorFixturePath);
  const characterReports = reports.filter(item => item.fixture === 'fixtures/first-test-cartoon.rimanim' || item.fixture === highResolutionFixturePath);
  const highResolutionReports = reports.filter(item => item.fixture === highResolutionFixturePath);
  const meshReports = reports.filter(item => item.fixture === 'fixtures/pixel-diff-character-mesh.rimanim' || item.fixture === highResolutionFixturePath);
  const layeredAnimationReports = reports.filter(item => item.fixture === 'fixtures/pixel-diff-animation-layers.rimanim');
  assert.equal(vectorReports.length, 15, 'All 15 vector/alpha regression frames are present');
  assert.equal(characterReports.length, 7, 'All four standard and three high-resolution character/camera regression frames are present');
  assert.equal(highResolutionReports.length, 3, 'All three 1920×1080 character/camera frames are present');
  assert.ok(highResolutionReports.every(item => item.width === 1920 && item.height === 1080), 'every high-resolution comparison uses native 1920×1080 PNGs');
  assert.equal(meshReports.length, 14, 'All eleven standard and three native 1920×1080 weighted-mesh/camera frames are present');
  assert.equal(layeredAnimationReports.length, 11, 'All eleven layered-animation, Bézier and secondary-motion frames are compared');
  const worst = items => ({
    differentPixelPercent: Math.max(...items.map(item => item.differentPixelPercent)),
    meanAbsoluteChannelError: Math.max(...items.map(item => item.meanAbsoluteChannelError)),
    maxChannelError: Math.max(...items.map(item => item.maxChannelError)),
    alphaDifferentPixelPercent: Math.max(...items.map(item => item.alphaDifferentPixelPercent)),
    exactDifferentPixelPercent: Math.max(...items.map(item => item.exactDifferentPixelPercent)),
    straightRgbChannelError: Math.max(...items.map(item => item.maxStraightRgbChannelError)),
    alphaChannelError: Math.max(...items.map(item => item.maxAlphaChannelError)),
    exactAlphaDifferentPixelPercent: Math.max(...items.map(item => item.exactAlphaDifferentPixelPercent)),
  });
  const report = {
    generatedAt: new Date().toISOString(),
    fixtures: fixturePaths,
    frameArtifactsDirectory: frameOutputDir,
    browser: version.Browser,
    renderers: { browser: 'CanvasStage.drawSceneContent + evaluateSceneFrame + applyCameraTransform / CanvasRenderingContext2D', node: 'renderSceneFramePng / software RGBA rasterizer' },
    thresholds: {
      vector: { maxDiffPixelPercent, maxMeanChannelError, maxChannelError: Number(process.env.RIM_PIXEL_DIFF_MAX_CHANNEL_ERROR ?? 80) },
      image: { maxDiffPixelPercent: maxImageDiffPixelPercent, maxMeanChannelError: maxImageMeanChannelError, maxChannelError: maxImageChannelError, maxExactDiffPixelPercent: maxImageExactDiffPixelPercent, maxAlphaDifferentPixelPercent: 0, maxExactAlphaDifferentPixelPercent: 0 },
      character: { maxDiffPixelPercent: maxCharacterDiffPixelPercent, maxMeanChannelError: maxCharacterMeanChannelError, maxChannelError: maxCharacterChannelError },
      highResolutionCharacter: { maxDiffPixelPercent: maxCharacterDiffPixelPercent, maxMeanChannelError: maxCharacterMeanChannelError, maxChannelError: maxCharacterChannelError, width: 1920, height: 1080 },
      highResolutionMesh: { maxDiffPixelPercent: maxMeshDiffPixelPercent, maxMeanChannelError: maxMeshMeanChannelError, maxChannelError: maxMeshChannelError, width: 1920, height: 1080 },
      mesh: { maxDiffPixelPercent: maxMeshDiffPixelPercent, maxMeanChannelError: maxMeshMeanChannelError, maxChannelError: maxMeshChannelError },
      layeredAnimation: { maxDiffPixelPercent: maxCharacterDiffPixelPercent, maxMeanChannelError: maxCharacterMeanChannelError, maxChannelError: maxCharacterChannelError },
      pixelChannelDeltaIgnoredForTolerantCount: 2,
      colorComparison: 'premultiplied-alpha RGB plus straight alpha',
    },
    frames: reports,
    summary: {
      frames: reports.length,
      vectorRegressionGate: worst(vectorReports),
      imageRegressionGate: worst(imageReports),
      characterRegressionGate: worst(characterReports),
      highResolutionCharacterRegressionGate: worst(highResolutionReports),
      highResolutionMeshRegressionGate: worst(highResolutionReports),
      meshRegressionGate: worst(meshReports),
      layeredAnimationRegressionGate: worst(layeredAnimationReports),
      overall: worst(reports),
    },
  };
  await mkdir(join(reportPath, '..'), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  for (const item of reports) {
    console.log('PIXEL-DIFF', JSON.stringify({ fixture: item.fixture, sceneId: item.sceneId, frame: item.frame, differentPixelPercent: item.differentPixelPercent,
      meanAbsoluteChannelError: item.meanAbsoluteChannelError, maxChannelError: item.maxChannelError,
      maxStraightRgbChannelError: item.maxStraightRgbChannelError, maxAlphaChannelError: item.maxAlphaChannelError,
      exactDifferentPixelPercent: item.exactDifferentPixelPercent, alphaDifferentPixelPercent: item.alphaDifferentPixelPercent,
      differenceBounds: item.differenceBounds }));
  }
  const vectorGate = report.summary.vectorRegressionGate;
  assert.ok(vectorGate.differentPixelPercent <= maxDiffPixelPercent,
    'Vector pixel-diff percentage ' + vectorGate.differentPixelPercent + '% exceeds ' + maxDiffPixelPercent + '%; see ' + reportPath);
  assert.ok(vectorGate.meanAbsoluteChannelError <= maxMeanChannelError,
    'Vector mean channel error ' + vectorGate.meanAbsoluteChannelError + ' exceeds ' + maxMeanChannelError + '; see ' + reportPath);
  assert.ok(vectorGate.maxChannelError <= report.thresholds.vector.maxChannelError,
    'Vector maximum channel error ' + vectorGate.maxChannelError + ' exceeds ' + report.thresholds.vector.maxChannelError + '; see ' + reportPath);
  const imageGate = report.summary.imageRegressionGate;
  assert.ok(imageGate.differentPixelPercent <= maxImageDiffPixelPercent,
    'Imported PNG tolerant pixel-diff percentage ' + imageGate.differentPixelPercent + '% exceeds ' + maxImageDiffPixelPercent + '%; see ' + reportPath);
  assert.ok(imageGate.meanAbsoluteChannelError <= maxImageMeanChannelError,
    'Imported PNG mean channel error ' + imageGate.meanAbsoluteChannelError + ' exceeds ' + maxImageMeanChannelError + '; see ' + reportPath);
  assert.ok(imageGate.maxChannelError <= maxImageChannelError,
    'Imported PNG maximum channel error ' + imageGate.maxChannelError + ' exceeds ' + maxImageChannelError + '; see ' + reportPath);
  assert.ok(imageGate.exactDifferentPixelPercent <= maxImageExactDiffPixelPercent,
    'Imported PNG exact pixel-diff percentage ' + imageGate.exactDifferentPixelPercent + '% exceeds ' + maxImageExactDiffPixelPercent + '%; see ' + reportPath);
  assert.equal(imageGate.alphaDifferentPixelPercent, 0,
    'Imported PNG alpha channel must have no tolerant differences across browser and Node renderers; see ' + reportPath);
  assert.equal(imageGate.exactAlphaDifferentPixelPercent, 0,
    'Imported PNG alpha channel must be byte-for-byte identical across browser and Node renderers; see ' + reportPath);
  const characterGate = report.summary.characterRegressionGate;
  assert.ok(characterGate.differentPixelPercent <= maxCharacterDiffPixelPercent,
    'Character pixel-diff percentage ' + characterGate.differentPixelPercent + '% exceeds ' + maxCharacterDiffPixelPercent + '%; see ' + reportPath);
  assert.ok(characterGate.meanAbsoluteChannelError <= maxCharacterMeanChannelError,
    'Character mean channel error ' + characterGate.meanAbsoluteChannelError + ' exceeds ' + maxCharacterMeanChannelError + '; see ' + reportPath);
  assert.ok(characterGate.maxChannelError <= maxCharacterChannelError,
    'Character maximum channel error ' + characterGate.maxChannelError + ' exceeds ' + maxCharacterChannelError + '; see ' + reportPath);
  const highResolutionGate = report.summary.highResolutionCharacterRegressionGate;
  assert.ok(highResolutionGate.differentPixelPercent <= maxCharacterDiffPixelPercent,
    '1920×1080 character pixel-diff percentage ' + highResolutionGate.differentPixelPercent + '% exceeds ' + maxCharacterDiffPixelPercent + '%; see ' + reportPath);
  assert.ok(highResolutionGate.meanAbsoluteChannelError <= maxCharacterMeanChannelError,
    '1920×1080 character mean channel error ' + highResolutionGate.meanAbsoluteChannelError + ' exceeds ' + maxCharacterMeanChannelError + '; see ' + reportPath);
  assert.ok(highResolutionGate.maxChannelError <= maxCharacterChannelError,
    '1920×1080 character maximum channel error ' + highResolutionGate.maxChannelError + ' exceeds ' + maxCharacterChannelError + '; see ' + reportPath);
  const highResolutionMeshGate = report.summary.highResolutionMeshRegressionGate;
  assert.ok(highResolutionMeshGate.differentPixelPercent <= maxMeshDiffPixelPercent,
    '1920×1080 weighted-mesh pixel-diff percentage ' + highResolutionMeshGate.differentPixelPercent + '% exceeds ' + maxMeshDiffPixelPercent + '%; see ' + reportPath);
  assert.ok(highResolutionMeshGate.meanAbsoluteChannelError <= maxMeshMeanChannelError,
    '1920×1080 weighted-mesh mean channel error ' + highResolutionMeshGate.meanAbsoluteChannelError + ' exceeds ' + maxMeshMeanChannelError + '; see ' + reportPath);
  assert.ok(highResolutionMeshGate.maxChannelError <= maxMeshChannelError,
    '1920×1080 weighted-mesh maximum channel error ' + highResolutionMeshGate.maxChannelError + ' exceeds ' + maxMeshChannelError + '; see ' + reportPath);
  const meshGate = report.summary.meshRegressionGate;
  assert.ok(meshGate.differentPixelPercent <= maxMeshDiffPixelPercent,
    'Mesh pixel-diff percentage ' + meshGate.differentPixelPercent + '% exceeds ' + maxMeshDiffPixelPercent + '%; see ' + reportPath);
  assert.ok(meshGate.meanAbsoluteChannelError <= maxMeshMeanChannelError,
    'Mesh mean channel error ' + meshGate.meanAbsoluteChannelError + ' exceeds ' + maxMeshMeanChannelError + '; see ' + reportPath);
  assert.ok(meshGate.maxChannelError <= maxMeshChannelError,
    'Mesh maximum channel error ' + meshGate.maxChannelError + ' exceeds ' + maxMeshChannelError + '; see ' + reportPath);
  const layeredAnimationGate=report.summary.layeredAnimationRegressionGate;
  assert.ok(layeredAnimationGate.differentPixelPercent<=maxCharacterDiffPixelPercent,'Layered-animation pixel-diff percentage '+layeredAnimationGate.differentPixelPercent+'% exceeds '+maxCharacterDiffPixelPercent+'%; see '+reportPath);
  assert.ok(layeredAnimationGate.meanAbsoluteChannelError<=maxCharacterMeanChannelError,'Layered-animation mean channel error '+layeredAnimationGate.meanAbsoluteChannelError+' exceeds '+maxCharacterMeanChannelError+'; see '+reportPath);
  assert.ok(layeredAnimationGate.maxChannelError<=maxCharacterChannelError,'Layered-animation maximum channel error '+layeredAnimationGate.maxChannelError+' exceeds '+maxCharacterChannelError+'; see '+reportPath);
  console.log('PASS: browser Canvas and Node headless renderers compared pixel-by-pixel; report: ' + reportPath);
} finally {
  if (socket?.readyState === WebSocket.OPEN) socket.close();
  await Promise.all([stopChild(browser), stopChild(vite)]);
  await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

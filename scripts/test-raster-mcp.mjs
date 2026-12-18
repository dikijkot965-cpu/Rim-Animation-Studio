import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('MCP raster cel lifecycle, pixel edit, readback and pixel diff', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rim-raster-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = {
    format: 'rimanim', schemaVersion: 1, id: 'raster-mcp-project', name: 'Raster MCP',
    createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:00:00.000Z',
    settings: { width: 16, height: 16, fps: 24 }, characters: [],
    scenes: [{
      id: 'scene-1', name: 'Scene', durationFrames: 3, background: '#000000',
      layers: [{ id: 'layer-1', name: 'Ink', visible: true, locked: false, opacity: 1, objects: [] }],
      characters: []
    }]
  };
  const script = resolve('services/mcp-server/server.mjs');
  const invoke = (id, name, args = {}) => {
    const child = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      encoding: 'utf8', timeout: 15000,
      env: { ...process.env, RIM_PROJECT_DIR: root, RIM_MCP_TRANSPORT: 'stdio' }
    });
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim());
    assert.equal(response.result?.isError, false, response.result?.content?.[0]?.text ?? 'MCP call failed');
    const textBlock = response.result.content.find(item => item.type === 'text');
    const value = textBlock ? JSON.parse(textBlock.text) : {};
    value._hasImage = response.result.content.some(item => item.type === 'image');
    return value;
  };
  const reject = (id, name, args) => {
    const child = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      encoding: 'utf8', timeout: 15000,
      env: { ...process.env, RIM_PROJECT_DIR: root, RIM_MCP_TRANSPORT: 'stdio' }
    });
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim());
    assert.equal(response.result?.isError, true, 'MCP mutation should reject invalid/stale raster operation');
    return response.result.content?.[0]?.text ?? '';
  };

  const created = invoke(1, 'studio_write_project', { name: 'raster-test.rimanim', content: JSON.stringify(project) });
  assert.ok(created.sha256);
  const initial = invoke(2, 'studio_read_project', { name: 'raster-test.rimanim' });
  let sha = initial.sha256;

  const cel = invoke(3, 'studio_create_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1',
    expectedSha256: sha, frame: 2, width: 16, height: 16
  });
  assert.equal(cel.cel.frame, 2);
  assert.equal(cel.cel.rgbaBytes, 1024);
  sha = cel.sha256;

  const brush = invoke(4, 'studio_brush_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: cel.cel.id,
    expectedSha256: sha, points: [{ x: 4, y: 4 }, { x: 8, y: 8 }], size: 3, color: [255, 0, 0, 255]
  });
  sha = brush.sha256;
  const batch = invoke(44, 'studio_batch_raster_strokes', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: cel.cel.id,
    expectedSha256: sha,
    strokes: [
      { points: [{ x: 10, y: 3 }, { x: 12, y: 3 }], size: 2, color: [0, 255, 0, 255] },
      { points: [{ x: 3, y: 10 }, { x: 5, y: 10 }], size: 2, color: [255, 255, 0, 255], mode: 'paint' }
    ]
  });
  sha = batch.sha256;
  const duplicate = invoke(45, 'studio_duplicate_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1',
    sourceFrame: 2, targetFrame: 3, expectedSha256: sha
  });
  assert.equal(duplicate.cel.frame, 3);
  sha = duplicate.sha256;
  reject(40, 'studio_patch_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: cel.cel.id,
    expectedSha256: cel.sha256, x: 0, y: 0, width: 1, height: 1, data: 'AP8A/w=='
  });

  const patched = invoke(41, 'studio_patch_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: cel.cel.id,
    expectedSha256: sha, x: 0, y: 0, width: 1, height: 1, data: 'AP8A/w=='
  });
  sha = patched.sha256;
  const filled = invoke(42, 'studio_fill_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: cel.cel.id,
    expectedSha256: sha, x: 15, y: 15, color: [0, 0, 255, 255]
  });
  sha = filled.sha256;

  const stored = invoke(5, 'studio_read_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: cel.cel.id
  });
  assert.equal(stored.format, 'rgba8');
  assert.equal(Buffer.from(stored.data, 'base64').length, 16 * 16 * 4);
  assert.ok(Buffer.from(stored.data, 'base64').some((value, index) => index % 4 === 0 && value === 255));

  const frame = invoke(6, 'studio_render_frame_readback', { name: 'raster-test.rimanim', sceneId: 'scene-1', frame: 2, includeRgba: true });
  assert.equal(frame.width, 16);
  assert.equal(frame.height, 16);
  assert.equal(frame._hasImage, true, 'frame readback is returned as native MCP image content');
  assert.ok(frame.rgbaSha256);
  const exact = invoke(7, 'studio_pixel_diff', {
    width: 16, height: 16, expectedRgba: frame.rgbaBase64, actualRgba: frame.rgbaBase64
  });
  assert.equal(exact.exact, true);
  assert.equal(exact.mismatchPixels, 0);

  const locked = invoke(9, 'studio_update_layer', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1',
    expectedSha256: sha, patch: { locked: true }
  });
  reject(10, 'studio_brush_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: cel.cel.id,
    expectedSha256: locked.sha256, points: [{ x: 1, y: 1 }], size: 1, color: [255, 255, 255, 255]
  });
  const unlocked = invoke(11, 'studio_update_layer', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1',
    expectedSha256: locked.sha256, patch: { locked: false }
  });
  const deleted = invoke(8, 'studio_delete_raster_cel', {
    name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1',
    celId: cel.cel.id, expectedSha256: unlocked.sha256
  });
  assert.equal(deleted.deletedCelId, cel.cel.id);
  const deletedCopy = invoke(12, 'studio_delete_raster_cel', { name: 'raster-test.rimanim', sceneId: 'scene-1', layerId: 'layer-1', celId: duplicate.cel.id, expectedSha256: deleted.sha256 });
  assert.equal(deletedCopy.deletedCelId, duplicate.cel.id);
  const finalProject = JSON.parse(await readFile(join(root, 'raster-test.rimanim'), 'utf8'));
  assert.equal(finalProject.scenes[0].layers[0].rasterCels.length, 0);
});

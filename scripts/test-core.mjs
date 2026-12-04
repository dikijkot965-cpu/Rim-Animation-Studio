import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(tmpdir(), 'rim-animation-core-'));
try {
  const compile = spawnSync('tsc', [join(root, 'src/core/types.ts'), join(root, 'src/animation/interpolate.ts'), '--target', 'ES2022', '--module', 'commonjs', '--outDir', out, '--strict', '--skipLibCheck'], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  const { createProject } = await import(`file://${join(out, 'core/types.js')}`);
  const { interpolateKeyframes, interpolateObjectKeyframes } = await import(`file://${join(out, 'animation/interpolate.js')}`);
  const project = createProject('Core smoke test');
  assert.equal(project.format, 'rimanim');
  assert.deepEqual(project.settings, { width: 1920, height: 1080, fps: 24 });
  assert.equal(project.scenes.length, 1);
  const keys = [
    { id: 'a', frame: 1, x: 0, y: 10, rotation: 0, scaleX: 1, scaleY: 1 },
    { id: 'b', frame: 11, x: 100, y: 30, rotation: 90, scaleX: 2, scaleY: 2 }
  ];
  assert.deepEqual(interpolateKeyframes(keys, 1), { x: 0, y: 10, rotation: 0, scaleX: 1, scaleY: 1 });
  assert.deepEqual(interpolateKeyframes(keys, 6), { x: 50, y: 20, rotation: 45, scaleX: 1.5, scaleY: 1.5 });
  assert.deepEqual(interpolateKeyframes(keys, 20), { x: 100, y: 30, rotation: 90, scaleX: 2, scaleY: 2 });
  assert.equal(interpolateKeyframes([], 3), null);
  const objectKeys = [
    { id: 'o1', frame: 1, x: 10, y: 20, rotation: 350, scaleX: 1, scaleY: 1, opacity: 1 },
    { id: 'o2', frame: 11, x: 110, y: 70, rotation: 10, scaleX: 2, scaleY: 0.5, opacity: 0.5 }
  ];
  assert.deepEqual(interpolateObjectKeyframes(objectKeys, 1, {x:0,y:0,rotation:0,scaleX:1,scaleY:1,opacity:1}), {x:10,y:20,rotation:350,scaleX:1,scaleY:1,opacity:1});
  const middle = interpolateObjectKeyframes(objectKeys, 6, {x:0,y:0,rotation:0,scaleX:1,scaleY:1,opacity:1});
  assert.equal(middle.x, 60); assert.equal(middle.y, 45); assert.equal(middle.rotation, 360); assert.equal(middle.scaleX, 1.5); assert.equal(middle.scaleY, 0.75); assert.equal(middle.opacity, 0.75);
  console.log('PASS: project factory and keyframe interpolation');
} finally { rmSync(out, { recursive: true, force: true }); }

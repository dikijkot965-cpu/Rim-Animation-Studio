import assert from 'node:assert/strict';
import { createStarterCharacterProject } from '../src/core/starterProjects.ts';
import { projectSchema } from '../src/core/projectSchema.mjs';
import { renderSceneFramePng } from '../services/mcp-server/headlessRenderer.mjs';

const project = createStarterCharacterProject();
const parsed = projectSchema.safeParse(project);
assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
assert.equal(project.settings.width, 640);
assert.equal(project.settings.height, 360);
assert.equal(project.characters.length, 1);
assert.equal(project.characters[0].skeleton.bones.length, 16);
assert.equal(project.scenes[0].characters.length, 1);
assert.equal(project.scenes[0].characters[0].keyframes.length, 3);
assert.equal(project.scenes[0].characters[0].poseKeyframes.length, 3);
assert.equal(project.scenes[0].characters[0].secondaryMotion.length, 1);

for (const frame of [1, 24, 48]) {
  const result = renderSceneFramePng(project, project.scenes[0], frame);
  assert.equal(result.width, 640);
  assert.equal(result.height, 360);
  assert.ok(result.objectCount > 0, 'starter character must render at frame ' + frame);
  assert.ok(result.png.length > 100, 'starter frame must produce a non-empty PNG');
}

process.stdout.write('Starter project validation and 3-frame headless render: PASS\n');

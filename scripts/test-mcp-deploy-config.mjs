import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

test('MCP and Render Worker production images package every direct headless renderer dependency', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const rendererFiles = ['services/mcp-server/headlessRenderer.mjs', 'services/mcp-server/headlessCharacterRenderer.mjs'];
  for (const dockerfilePath of ['services/mcp-server/Dockerfile', 'services/render-worker/Dockerfile', 'services/render-worker/Dockerfile.distributed']) {
    const dockerfile = await readFile(new URL('../' + dockerfilePath, import.meta.url), 'utf8');
    const copied = new Set([...dockerfile.matchAll(/^COPY --chown=node:node ([^ ]+) /gm)].map(match => match[1]));
    for (const rendererPath of rendererFiles) {
      assert.ok(copied.has(rendererPath), dockerfilePath + ' must package ' + rendererPath);
      const source = await readFile(new URL('../' + rendererPath, import.meta.url), 'utf8');
      for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
        if (!match[1].startsWith('.')) continue;
        const dependency = relative(root, resolve(dirname(resolve(root, rendererPath)), match[1]));
        assert.ok(copied.has(dependency), dockerfilePath + ' omits headless renderer dependency ' + dependency);
      }
    }
  }
  const mcpDockerfile = await readFile(new URL('../services/mcp-server/Dockerfile', import.meta.url), 'utf8');
  assert.match(mcpDockerfile, /src\/audio\/audioEffects\.mjs/);
  assert.match(mcpDockerfile, /src\/audio\/audioDspNode\.mjs/);
  assert.match(mcpDockerfile, /src\/audio\/audioExportNode\.mjs/);
});

test('Render Worker production image includes the headless renderer rig constraint dependency', async () => {
  const dockerfile = await readFile(new URL('../services/render-worker/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /\/app\/src\/animation/);
  assert.match(dockerfile, /src\/animation\/constraints\.mjs/);
  assert.match(dockerfile, /services\/mcp-server\/headlessRenderer\.mjs/);
});

test('MCP Compose supports least-privilege credentials without requiring admin', async () => {
  const compose = await readFile(new URL('../compose.mcp.yml', import.meta.url), 'utf8');
  assert.match(compose, /RIM_MCP_TOKEN:\s*\$\{RIM_MCP_TOKEN:-\}/);
  assert.match(compose, /RIM_MCP_READ_TOKEN:\s*\$\{RIM_MCP_READ_TOKEN:-\}/);
  assert.match(compose, /RIM_MCP_WRITE_TOKEN:\s*\$\{RIM_MCP_WRITE_TOKEN:-\}/);
  assert.doesNotMatch(compose, /RIM_MCP_TOKEN:\s*\$\{RIM_MCP_TOKEN:\?/);
});

test('MCP environment example provides distinct read/write secrets and makes admin optional', async () => {
  const example = await readFile(new URL('../.env.mcp.example', import.meta.url), 'utf8');
  assert.match(example, /^RIM_MCP_READ_TOKEN=.+$/m);
  assert.match(example, /^RIM_MCP_WRITE_TOKEN=.+$/m);
  assert.match(example, /^# RIM_MCP_TOKEN=.+$/m);
  assert.doesNotMatch(example, /^RIM_MCP_TOKEN=.+$/m);
  assert.match(example, /^RIM_MCP_ALLOWED_ORIGINS=https:\/\//m);
});


test('MCP verification stays green when optional Supabase deployment credentials are absent', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.match(workflow, /verify-mcp:/);
  assert.match(workflow, /deploy-mcp:\s*\n\s+needs:\s+verify-mcp/);
  assert.match(workflow, /if: env\.SUPABASE_ACCESS_TOKEN != ''/);
  assert.match(workflow, /if: env\.SUPABASE_ACCESS_TOKEN == ''/);
  assert.match(workflow, /automatic deployment was \*\*skipped\*\*/i);
});


test('remote MCP deployment syncs the rig constraint module used by the headless renderer', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.match(workflow, /cp src\/animation\/constraints\.mjs supabase\/functions\/studio-mcp\/_shared\/src\/animation\/constraints\.mjs/);
});

test('MCP production image includes the newly imported scene-composition and audio-ducking modules', async () => {
  const dockerfile = await readFile(new URL('../services/mcp-server/Dockerfile', import.meta.url), 'utf8');
  assert.ok(dockerfile.includes('COPY --chown=node:node src/animation/sceneComposition.mjs ./src/animation/sceneComposition.mjs'));
  assert.ok(dockerfile.includes('COPY --chown=node:node src/audio/audioDucking.mjs ./src/audio/audioDucking.mjs'));
});

test('remote deployment synchronizes byte-identical scene composition and audio ducking modules', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.ok(workflow.includes('cp src/animation/sceneComposition.mjs supabase/functions/studio-mcp/_shared/src/animation/sceneComposition.mjs'));
  assert.ok(workflow.includes('cp src/audio/audioDucking.mjs supabase/functions/studio-mcp/_shared/src/audio/audioDucking.mjs'));
  for (const [source, shared] of [
    ['src/animation/sceneComposition.mjs', 'supabase/functions/studio-mcp/_shared/src/animation/sceneComposition.mjs'],
    ['src/audio/audioDucking.mjs', 'supabase/functions/studio-mcp/_shared/src/audio/audioDucking.mjs'],
  ]) {
    assert.equal(
      await readFile(new URL('../' + source, import.meta.url), 'utf8'),
      await readFile(new URL('../' + shared, import.meta.url), 'utf8'),
      source + ' must match its remote shared bundle',
    );
  }
});


test('MCP production image packages the complete transitive scene-review dependency graph', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dockerfile = await readFile(new URL('../services/mcp-server/Dockerfile', import.meta.url), 'utf8');
  const copied = new Set([...dockerfile.matchAll(/^COPY --chown=node:node ([^ ]+) /gm)].map(match => match[1]));
  const pending = ['src/quality/sceneReviewPack.mjs'];
  const visited = new Set();
  while (pending.length) {
    const sourcePath = pending.pop();
    if (visited.has(sourcePath)) continue;
    visited.add(sourcePath);
    assert.ok(copied.has(sourcePath), 'MCP Docker image omits scene-review module ' + sourcePath);
    const source = await readFile(new URL('../' + sourcePath, import.meta.url), 'utf8');
    for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      if (!match[1].startsWith('.')) continue;
      const dependency = relative(root, resolve(dirname(resolve(root, sourcePath)), match[1])).replaceAll(String.fromCharCode(92), '/');
      pending.push(dependency);
    }
  }
  assert.ok(visited.has('src/quality/rigStability.mjs'));
  assert.ok(visited.has('src/animation/rigReadback.mjs'));
  assert.ok(visited.has('src/animation/constraints.mjs'));
});


test('render worker images include the shared rig readback imported by proportion-aware renderers', async () => {
  for (const dockerfilePath of ['services/mcp-server/Dockerfile', 'services/render-worker/Dockerfile', 'services/render-worker/Dockerfile.distributed']) {
    const dockerfile = await readFile(new URL('../' + dockerfilePath, import.meta.url), 'utf8');
    assert.ok(dockerfile.includes('src/animation/rigReadback.mjs'), dockerfilePath + ' must package proportion-aware rig readback');
  }
});


test('remote MCP deployment synchronizes the proportion-aware rig readback export used by the headless renderer', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.ok(workflow.includes('cp src/animation/rigReadback.mjs supabase/functions/studio-mcp/_shared/src/animation/rigReadback.mjs'));
  const source = await readFile(new URL('../src/animation/rigReadback.mjs', import.meta.url), 'utf8');
  const remote = await readFile(new URL('../supabase/functions/studio-mcp/_shared/src/animation/rigReadback.mjs', import.meta.url), 'utf8');
  const renderer = await readFile(new URL('../services/mcp-server/headlessCharacterRenderer.mjs', import.meta.url), 'utf8');
  assert.equal(remote, source, 'remote rig readback must stay byte-identical to the source module');
  assert.ok(source.includes('export function getProportionAdjustedRig('));
  assert.ok(renderer.includes("import { getProportionAdjustedRig } from '../../src/animation/rigReadback.mjs';"));
});


test('MCP production image packages the character preset module imported by the server', async () => {
  const dockerfile = await readFile(new URL('../services/mcp-server/Dockerfile', import.meta.url), 'utf8');
  assert.ok(dockerfile.includes('COPY --chown=node:node src/animation/characterPresets.mjs ./src/animation/characterPresets.mjs'));
  const server = await readFile(new URL('../services/mcp-server/server.mjs', import.meta.url), 'utf8');
  assert.ok(server.includes("from '../../src/animation/characterPresets.mjs'"));
});


test('MCP production image packages the complete transitive server dependency graph', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dockerfile = await readFile(new URL('../services/mcp-server/Dockerfile', import.meta.url), 'utf8');
  const copied = new Set([...dockerfile.matchAll(/^COPY --chown=node:node ([^ ]+) /gm)].map(match => match[1]));
  const pending = ['services/mcp-server/server.mjs'];
  const visited = new Set();
  while (pending.length) {
    const sourcePath = pending.pop();
    if (visited.has(sourcePath)) continue;
    visited.add(sourcePath);
    assert.ok(copied.has(sourcePath), 'MCP Docker image omits server dependency ' + sourcePath);
    const source = await readFile(new URL('../' + sourcePath, import.meta.url), 'utf8');
    for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      if (!match[1].startsWith('.')) continue;
      const dependency = relative(root, resolve(dirname(resolve(root, sourcePath)), match[1])).replaceAll('\\\\', '/');
      pending.push(dependency);
    }
  }
  assert.ok(visited.has('src/animation/characterPresets.mjs'));
});

test('remote deployment provisions server-side Piper only from explicit repository secrets', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.match(workflow, /STUDIO_RENDER_WORKER_URL:\s*\$\{\{ secrets\.STUDIO_RENDER_WORKER_URL \}\}/);
  assert.match(workflow, /STUDIO_RENDER_WORKER_TOKEN:\s*\$\{\{ secrets\.STUDIO_RENDER_WORKER_TOKEN \}\}/);
  assert.match(workflow, /RIM_STUDIO_SUPABASE_URL:\s*\$\{\{ secrets\.RIM_STUDIO_SUPABASE_URL \}\}/);
  assert.match(workflow, /RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY:\s*\$\{\{ secrets\.RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY \}\}/);
  assert.match(workflow, /RIM_STUDIO_WORKER_CONFIGURED=true/);
  assert.match(workflow, /RIM_STUDIO_WORKER_CONFIGURED=false/);
  assert.match(workflow, /RIM_STUDIO_EXTERNAL_WORKER_CONFIGURED:\s*\$\{\{ vars\.RIM_STUDIO_EXTERNAL_WORKER_CONFIGURED \}\}/);
  assert.match(workflow, /RIM_STUDIO_EXTERNAL_WORKER_CONFIGURED.*RIM_STUDIO_WORKER_CONFIGURED=true/s);
  assert.match(workflow, /supabase@2 secrets set .*STUDIO_RENDER_WORKER_URL=.*STUDIO_RENDER_WORKER_TOKEN=/);
});


test('remote deployment synchronizes explicit scene review marker analysis', async () => {
  const workflow = await readFile(new URL('../.github/workflows/studio-mcp-verify.yml', import.meta.url), 'utf8');
  assert.ok(workflow.includes('cp src/quality/continuityAnalyzer.mjs supabase/functions/studio-mcp/continuityAnalyzer.mjs'));
  assert.ok(workflow.includes('cp src/quality/animationGraph.mjs supabase/functions/studio-mcp/animationGraph.mjs'));
  assert.ok(workflow.includes('cp src/quality/sceneReviewPack.mjs supabase/functions/studio-mcp/sceneReviewPack.mjs'));
  assert.ok(workflow.includes('cp src/quality/rigStability.mjs supabase/functions/studio-mcp/_shared/src/quality/rigStability.mjs'));
  const source = await readFile(new URL('../src/quality/sceneReviewPack.mjs', import.meta.url), 'utf8');
  const remote = await readFile(new URL('../supabase/functions/studio-mcp/sceneReviewPack.mjs', import.meta.url), 'utf8');
  assert.equal(remote, source, 'remote review pack must stay byte-identical to local analysis');
});

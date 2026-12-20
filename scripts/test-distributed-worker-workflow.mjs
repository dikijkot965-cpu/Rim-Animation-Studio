import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workflow = await readFile(new URL('../.github/workflows/studio-render-worker.yml', import.meta.url), 'utf8');
const dockerfile = await readFile(new URL('../services/render-worker/Dockerfile.distributed', import.meta.url), 'utf8');

test('free distributed worker is scheduled on the public repository cadence and keeps manual dispatch', () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /schedule:\s*\n\s*- cron: ['"]\*\/5 \* \* \* \*['"]/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
});

test('scheduled worker has bounded runtime and exits shortly after the queue becomes idle', () => {
  assert.match(workflow, /timeout-minutes:\s*60/);
  assert.match(workflow, /RIM_DISTRIBUTED_MAX_RUNTIME_MS:\s*["']3300000["']/);
  assert.match(workflow, /RIM_DISTRIBUTED_IDLE_TIMEOUT_MS:\s*["']90000["']/);
});

test('worker credentials remain server-side and missing secrets skip scheduled runs cleanly', () => {
  assert.match(workflow, /SUPABASE_SERVICE_ROLE_KEY:\s*\$\{\{\s*secrets\.RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY\s*\}\}/);
  assert.match(workflow, /if \[\[ -z \"\$SUPABASE_URL\" \|\| -z \"\$SUPABASE_SERVICE_ROLE_KEY\" \]\]; then[\s\S]*?echo \"skip=true\" >> \"\$GITHUB_OUTPUT\"[\s\S]*?exit 0/);
  assert.match(workflow, /echo ["']skip=true["'] >> ["']\$GITHUB_OUTPUT["']/);
  assert.match(workflow, /steps\.credentials\.outputs\.skip != ['"]true['"]/);
  assert.doesNotMatch(workflow, /service_role_[A-Za-z0-9_-]{20,}/i);
});

test('distributed worker image includes the headless project renderer and its runtime schema dependency', () => {
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.match(dockerfile, /src\/core\/projectSchema\.mjs/);
  assert.match(dockerfile, /services\/mcp-server\/headlessRenderer\.mjs/);
  assert.match(dockerfile, /services\/mcp-server\/headlessCharacterRenderer\.mjs/);
});

const TASK_STAGES = new Set([
  'analysis', 'planning', 'character_assets', 'scene_layout', 'animation',
  'quality_control', 'repair', 'render', 'delivery',
]);
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.rimanim$/;

function validateTaskId(value) {
  if (typeof value !== 'string' || !TASK_ID.test(value)) throw new TypeError('Invalid task ID');
  return value;
}
function validateProjectName(value) {
  if (typeof value !== 'string' || !PROJECT_NAME.test(value) || value.includes('..')) throw new TypeError('Invalid project filename');
  return value;
}
function validateRevision(value) {
  if (!Number.isInteger(value) || value < 1) throw new TypeError('expectedRevision must be a positive integer');
}
function boundedJson(value, maxBytes, label = 'Task payload') {
  const encoded = JSON.stringify(value ?? null);
  if (new TextEncoder().encode(encoded).byteLength > maxBytes) throw new TypeError(label + ' exceeds the ' + (maxBytes / 1024) + ' KiB limit');
  return encoded;
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }

async function readTask(client, ownerId, taskId) {
  validateTaskId(taskId);
  const { data, error } = await client.from('rim_studio_mcp_tasks').select('*')
    .eq('id', taskId).eq('owner_id', ownerId).maybeSingle();
  if (error) throw new Error('Task lookup failed');
  if (!data) throw new Error('Task not found for this account');
  return data;
}
async function commitTask(client, ownerId, task, expectedRevision) {
  const next = {
    status: task.status,
    revision: task.revision + 1,
    stages: task.stages,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await client.from('rim_studio_mcp_tasks').update(next)
    .eq('id', task.id).eq('owner_id', ownerId).eq('revision', expectedRevision)
    .select('*').maybeSingle();
  if (error) throw new Error('Task update failed');
  if (!data) throw new Error('Task revision conflict; read the latest task state');
  return data;
}

export async function createRemoteTask(client, ownerId, { projectName, stages, taskId } = {}) {
  validateProjectName(projectName);
  if (!Array.isArray(stages) || stages.length < 1 || stages.length > 9
    || stages.some(stage => !TASK_STAGES.has(stage)) || new Set(stages).size !== stages.length) {
    throw new TypeError('Task stages must be 1..9 unique supported stages');
  }
  const id = taskId === undefined ? crypto.randomUUID() : validateTaskId(taskId);
  const now = new Date().toISOString();
  const row = {
    id, owner_id: ownerId, project_name: projectName, status: 'queued', revision: 1,
    metadata: {}, created_at: now, updated_at: now,
    stages: stages.map((name, order) => ({ name, order, status: 'pending', attempts: 0 })),
  };
  const { data, error } = await client.from('rim_studio_mcp_tasks').insert(row).select('*').single();
  if (error || !data) throw new Error('Could not create production task');
  return data;
}

export async function getRemoteTask(client, ownerId, taskId) {
  return readTask(client, ownerId, taskId);
}

export async function startRemoteTaskStage(client, ownerId, taskId, stageName, expectedRevision) {
  validateRevision(expectedRevision);
  const task = await readTask(client, ownerId, taskId);
  if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
  if (task.status === 'cancelled' || task.status === 'completed') throw new Error('Task is terminal');
  const stage = task.stages.find(item => item.name === stageName);
  if (!stage) throw new Error('Stage does not belong to this task');
  const next = task.stages.find(item => item.status !== 'succeeded');
  if (!next || next.name !== stageName) throw new Error('Stages must execute in declared order');
  if (!['pending', 'failed'].includes(stage.status)) throw new Error('Stage cannot be started');
  stage.status = 'running';
  stage.attempts += 1;
  stage.started_at = new Date().toISOString();
  delete stage.error;
  task.status = 'running';
  return commitTask(client, ownerId, task, expectedRevision);
}

export async function completeRemoteTaskStage(client, ownerId, taskId, stageName, expectedRevision, result) {
  validateRevision(expectedRevision);
  boundedJson(result, 16 * 1024, 'Task result');
  const task = await readTask(client, ownerId, taskId);
  if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
  if (task.status === 'cancelled' || task.status === 'completed') throw new Error('Task is terminal');
  const stage = task.stages.find(item => item.name === stageName);
  if (!stage || stage.status !== 'running') throw new Error('Only the running stage can be completed');
  stage.status = 'succeeded';
  stage.completed_at = new Date().toISOString();
  stage.result = result ?? null;
  task.status = task.stages.every(item => item.status === 'succeeded') ? 'completed' : 'queued';
  return commitTask(client, ownerId, task, expectedRevision);
}

export async function failRemoteTaskStage(client, ownerId, taskId, stageName, expectedRevision, errorMessage) {
  validateRevision(expectedRevision);
  if (typeof errorMessage !== 'string' || !errorMessage.trim() || errorMessage.length > 2000) throw new TypeError('Task error must contain 1..2000 characters');
  const task = await readTask(client, ownerId, taskId);
  if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
  if (task.status === 'cancelled' || task.status === 'completed') throw new Error('Task is terminal');
  const stage = task.stages.find(item => item.name === stageName);
  if (!stage || stage.status !== 'running') throw new Error('Only the running stage can fail');
  stage.status = 'failed';
  stage.error = errorMessage.slice(0, 2000);
  stage.failed_at = new Date().toISOString();
  task.status = 'paused';
  return commitTask(client, ownerId, task, expectedRevision);
}

export async function cancelRemoteTask(client, ownerId, taskId, expectedRevision) {
  validateRevision(expectedRevision);
  const task = await readTask(client, ownerId, taskId);
  if (task.revision !== expectedRevision) throw new Error('Task revision conflict; read the latest task state');
  if (task.status === 'completed' || task.status === 'cancelled') throw new Error('Task is terminal');
  task.status = 'cancelled';
  return commitTask(client, ownerId, task, expectedRevision);
}

export const REMOTE_TASK_STAGES = Object.freeze([...TASK_STAGES]);

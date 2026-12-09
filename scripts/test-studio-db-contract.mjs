import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('Studio revision ownership is enforced by a composite foreign key', async () => {
  const sql = await read('supabase/migrations/20261208141507_studio_queue_revision_integrity.sql');
  assert.match(sql, /unique\s*\(owner_id,\s*name,\s*id\)/i);
  assert.match(sql, /foreign key\s*\(owner_id,\s*name,\s*revision_id\)/i);
  assert.match(sql, /references\s+public\.rim_project_revisions\s*\(owner_id,\s*name,\s*id\)/i);
});

test('render queue SQL bounds payloads and preserves terminal timestamp invariants', async () => {
  const sql = await read('supabase/migrations/20261208141507_studio_queue_revision_integrity.sql');
  assert.match(sql, /octet_length\(payload::text\)\s*<=\s*65536/i);
  assert.match(sql, /octet_length\(result::text\)\s*<=\s*16384/i);
  assert.match(sql, /status in \('succeeded','failed','cancelled'\) and completed_at is not null/i);
  assert.match(sql, /status in \('queued','leased','running'\) and completed_at is null/i);
  assert.match(sql, /progress = case when attempts < max_attempts then 0 else progress end/i);
  assert.match(sql, /completed_at = case when attempts < max_attempts then null else now\(\) end/i);
});

test('filename correction uses an explicit literal dot and hardened invoker RPC', async () => {
  const sql = await read('supabase/migrations/20261208141532_studio_filename_regex_correction.sql');
  assert.match(sql, /\[\.\]rimanim\$/);
  assert.match(sql, /security invoker/i);
  assert.match(sql, /p_storage_path is distinct from v_user::text/i);
});

test('queue identifiers reject dot-only path segments and malformed idempotency keys', async () => {
  const sql = await read('supabase/migrations/20261208142230_studio_queue_segment_validation.sql');
  assert.ok(sql.includes("project_id <> '.'"));
  assert.ok(sql.includes("scene_id <> '.'"));
  assert.ok(sql.includes("idempotency_key ~ '^[A-Za-z0-9._:-]{1,200}$'"));
});

test('deployed render API requires verified user identity and scopes all jobs', async () => {
  const source = await read('supabase/functions/studio-render/index.ts');
  assert.match(source, /auth\.getUser\(\)/);
  assert.match(source, /ownerId: user\.id/);
  assert.match(source, /value !== "\."/);
  assert.match(source, /payload->>ownerId/);
  assert.match(source, /render_paths_must_be_inside_user_project_namespace/);
  assert.match(source, /user\.id \+ ":" \+ idempotencyKey/);
  assert.match(source, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(source, /payload\.projectId !== row\.project_id \|\| payload\.sceneId !== row\.scene_id/);
});


test('terminal render cleanup tracking is additive and indexed for bounded recovery scans', async () => {
  const sql = await read('supabase/migrations/20261209070535_render_source_cleanup_tracking.sql');
  assert.match(sql, /add column if not exists source_frames_cleaned_at timestamptz/i);
  assert.match(sql, /where status in \('succeeded','failed','cancelled'\)\s+and source_frames_cleaned_at is null/i);
  assert.match(sql, /create index if not exists rim_render_jobs_source_cleanup_idx/i);
});


test('render artifact deletion policy is restricted to the authenticated owner namespace', async () => {
  const sql = await read('supabase/migrations/20261209070945_render_artifacts_owner_delete_policy.sql');
  assert.match(sql, /on storage\.objects\s+for delete\s+to authenticated/i);
  assert.match(sql, /bucket_id = 'rim-render-artifacts'/i);
  assert.match(sql, /storage\.foldername\(name\)\)\[1\] = \(auth\.uid\(\)\)::text/i);
});


test('render artifact bucket accepts only the PNG source frames and MP4 outputs used by the pipeline', async () => {
  const sql = await read('supabase/migrations/20261209100000_render_bucket_mime_restrictions.sql');
  assert.match(sql, /allowed_mime_types\s*=\s*array\['image\/png',\s*'video\/mp4'\]/i);
  assert.match(sql, /where id = 'rim-render-artifacts'/i);
  assert.match(sql, /if not exists\s*\(select 1 from storage\.buckets where id = 'rim-render-artifacts'\)/i);
});

test('Supabase migration filenames use unique canonical 14-digit versions', async () => {
  const files = (await readdir(new URL('../supabase/migrations/', import.meta.url)))
    .filter(name => name.endsWith('.sql'));
  const versions = files.map(name => {
    assert.match(name, /^\d{14}_[a-z0-9_]+\.sql$/);
    return name.slice(0, 14);
  });
  assert.equal(new Set(versions).size, versions.length, 'migration version prefixes must be unique');
});

test('server-side project snapshot migration widens the render payload bound without changing result bounds', async () => {
  const sql = await read('supabase/migrations/20261210000500_render_project_snapshot_payload_limit.sql');
  assert.match(sql, /drop constraint if exists rim_render_jobs_payload_object_check/i);
  assert.match(sql, /octet_length\(payload::text\)\s*<=\s*12582912/i);
  assert.match(sql, /jsonb_typeof\(payload\) = 'object'/i);
  assert.doesNotMatch(sql, /drop constraint if exists rim_render_jobs_result_object_check/i);
});

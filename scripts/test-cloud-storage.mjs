import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createBackupManifest, verifyBackupManifest } from '../src/storage/backupManifest.mjs';
import { createCloudProjectSync } from '../src/storage/cloudProjectSync.mjs';
globalThis.crypto ??= webcrypto;

test('backup manifest verifies project and every asset by SHA-256', async () => {
  const projectBytes = new TextEncoder().encode('project-v1');
  const assets = [{ path: 'assets/cat.png', bytes: new Uint8Array([1,2,3]) }];
  const manifest = await createBackupManifest({ projectName: 'film.rimanim', projectBytes, assets, createdAt: '2026-12-07T00:00:00.000Z' });
  assert.equal((await verifyBackupManifest(manifest, { projectBytes, assets })).valid, true);
  assert.equal((await verifyBackupManifest(manifest, { projectBytes, assets: [{ path: 'assets/cat.png', bytes: new Uint8Array([9]) }] })).valid, false);
});
test('backup manifest rejects traversal and duplicate paths', async () => {
  const bytes = new Uint8Array([1]);
  await assert.rejects(createBackupManifest({ projectName: 'a.rimanim', projectBytes: bytes, assets: [{ path: '../secret', bytes }] }), /normalized/);
  await assert.rejects(createBackupManifest({ projectName: 'a.rimanim', projectBytes: bytes, assets: [{ path: 'folder\\\\asset.png', bytes }] }), /normalized/);
  await assert.rejects(createBackupManifest({ projectName: 'a.rimanim', projectBytes: bytes, assets: [{ path: 'a.png', bytes }, { path: 'a.png', bytes }] }), /unique/);
});
test('cloud sync is revision-aware and rejects silent last-write-wins', async () => {
  let remote = null;
  const transport = {
    async getRevision() { return remote ? { revision: remote.revision } : null; },
    async putProject(input) { if ((remote?.revision ?? null) !== input.expectedRevision) throw new Error('revision conflict'); remote = { bytes: input.bytes, revision: 'rev-1', sha256: input.sha256 }; return { revision: remote.revision, sha256: remote.sha256 }; },
    async getProject() { return remote; },
  };
  const sync = createCloudProjectSync({ transport });
  const bytes = new TextEncoder().encode('hello cloud');
  assert.equal((await sync.push('film.rimanim', bytes, null)).status, 'synced');
  assert.equal((await sync.push('film.rimanim', new Uint8Array([2]), null)).status, 'conflict');
  assert.equal((await sync.pull('film.rimanim')).status, 'downloaded');
  await assert.rejects(sync.push('../film.rimanim', bytes), /Invalid/);
});

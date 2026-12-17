import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAssetRecord, verifyAssetRecord, publicAssetMetadata, MAX_ASSET_BYTES } from '../src/core/assetPipeline.mjs';

test('asset records are bounded, content-addressed and readable without exposing binary metadata', () => {
  const data = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00]);
  const asset = buildAssetRecord({ name: 'Character ref', category: 'character-reference', mimeType: 'image/png', dataBase64: data.toString('base64'), tags: ['turnaround'] }, 'asset-1');
  assert.equal(asset.bytes, data.length);
  assert.equal(verifyAssetRecord(asset).sha256, asset.sha256);
  assert.equal(publicAssetMetadata(asset).dataBase64, undefined);
  assert.equal(publicAssetMetadata(asset).sha256, asset.sha256);
});
test('asset records reject corrupt, oversized, unsupported and duplicate-tag payloads', () => {
  assert.throws(() => buildAssetRecord({ name: 'x', category: 'other', mimeType: 'image/png', dataBase64: '!!!!' }, 'a'));
  assert.throws(() => buildAssetRecord({ name: 'x', category: 'other', mimeType: 'image/svg+xml', dataBase64: Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).toString('base64') }, 'a'));
  assert.throws(() => buildAssetRecord({ name: 'x', category: 'other', mimeType: 'image/png', dataBase64: Buffer.alloc(MAX_ASSET_BYTES + 1).toString('base64') }, 'a'));
  assert.throws(() => buildAssetRecord({ name: 'x', category: 'other', mimeType: 'image/png', dataBase64: Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).toString('base64'), tags: ['same','same'] }, 'a'));
  const asset = buildAssetRecord({ name: 'x', category: 'other', mimeType: 'image/png', dataBase64: Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).toString('base64') }, 'a');
  assert.throws(() => verifyAssetRecord({ ...asset, dataBase64: Buffer.from('tampered').toString('base64') }), /SHA-256/);
});

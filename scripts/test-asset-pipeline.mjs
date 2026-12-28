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

test('asset pipeline works when the runtime does not expose a global Buffer', () => {
  const NodeBuffer = globalThis.Buffer;
  const wav = NodeBuffer.alloc(44 + 100 * 1024);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(22050, 24);
  wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(wav.length - 44, 40);
  const dataBase64 = wav.toString('base64');

  try {
    globalThis.Buffer = undefined;
    const asset = buildAssetRecord({
      name: 'Edge WAV voiceover',
      category: 'audio',
      mimeType: 'audio/wav',
      dataBase64,
      tags: ['voiceover'],
    }, 'edge-wav-asset');
    assert.equal(asset.bytes, wav.length);
    assert.equal(asset.mimeType, 'audio/wav');
    assert.equal(verifyAssetRecord(asset).sha256, asset.sha256);
  } finally {
    globalThis.Buffer = NodeBuffer;
  }
});


test('asset pipeline works when the runtime does not expose a global Buffer', () => {
  const NodeBuffer = globalThis.Buffer;
  const wav = NodeBuffer.alloc(44 + 100 * 1024);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(22050, 24);
  wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(wav.length - 44, 40);
  const dataBase64 = wav.toString('base64');

  try {
    globalThis.Buffer = undefined;
    const asset = buildAssetRecord({
      name: 'Edge WAV voiceover',
      category: 'audio',
      mimeType: 'audio/wav',
      dataBase64,
      tags: ['voiceover'],
    }, 'edge-wav-asset');
    assert.equal(asset.bytes, wav.length);
    assert.equal(asset.mimeType, 'audio/wav');
    assert.equal(verifyAssetRecord(asset).sha256, asset.sha256);
  } finally {
    globalThis.Buffer = NodeBuffer;
  }
});

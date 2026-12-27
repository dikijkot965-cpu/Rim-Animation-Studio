import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePcm16WavBase64, parsePcm16WavBytes } from '../src/audio/pcmWav.mjs';
function chunk(id, body) { const h=Buffer.alloc(8);h.write(id,0,4,'ascii');h.writeUInt32LE(body.length,4);return Buffer.concat([h,body,body.length%2?Buffer.from([0]):Buffer.alloc(0)]); }
function fmt({channels=1,sampleRate=22050,bits=16,byteRate,blockAlign}={}) { const b=Buffer.alloc(16);b.writeUInt16LE(1,0);b.writeUInt16LE(channels,2);b.writeUInt32LE(sampleRate,4);b.writeUInt32LE(byteRate??sampleRate*channels*2,8);b.writeUInt16LE(blockAlign??channels*2,12);b.writeUInt16LE(bits,14);return chunk('fmt ',b); }
function wav(chunks) { const body=Buffer.concat([Buffer.from('WAVE'),...chunks]),h=Buffer.alloc(8);h.write('RIFF');h.writeUInt32LE(body.length,4);return Buffer.concat([h,body]).toString('base64'); }
const data=()=>chunk('data',Buffer.from([0,0,1,0]));
test('parses PCM16 WAV with odd-sized ancillary chunks and RIFF padding',()=>{const r=parsePcm16WavBase64(wav([chunk('JUNK',Buffer.from([1,2,3])),fmt(),data()]));assert.equal(r.channels,1);assert.equal(r.sampleRate,22050);assert.equal(r.dataBytes,4);assert.equal(r.durationSeconds,4/44100);assert.equal(r.view.getInt16(r.dataOffset+2,true),1);});
test('rejects non-canonical base64 and mismatched RIFF lengths',()=>{const valid=wav([fmt(),data()]);assert.throws(()=>parsePcm16WavBase64(valid+'!'),/canonical base64/);const padded=wav([chunk('JUNK',Buffer.from([1])),fmt(),data()]);assert.ok(padded.endsWith('='));assert.throws(()=>parsePcm16WavBase64(padded.replace(/=+$/,'')),/canonical base64/);const b=Buffer.from(valid,'base64');b.writeUInt32LE(b.readUInt32LE(4)-1,4);assert.throws(()=>parsePcm16WavBase64(b.toString('base64')),/RIFF length/);});
test('rejects duplicate format and data chunks',()=>{assert.throws(()=>parsePcm16WavBase64(wav([fmt(),fmt(),data()])),/duplicate format/);assert.throws(()=>parsePcm16WavBase64(wav([fmt(),data(),data()])),/duplicate data/);});
test('rejects inconsistent PCM metadata and misaligned sample data',()=>{assert.throws(()=>parsePcm16WavBase64(wav([fmt({byteRate:1}),data()])),/consistent block alignment/);assert.throws(()=>parsePcm16WavBase64(wav([fmt({channels:2}),chunk('data',Buffer.from([0,0,1,0,2,0]))])),/consistent block alignment/);});
test('rejects truncated chunks and missing odd-byte RIFF padding',()=>{const body=Buffer.concat([Buffer.from('WAVE'),fmt(),Buffer.from('JUNK'),Buffer.from([1,0,0,0]),Buffer.from([7])]),h=Buffer.alloc(8);h.write('RIFF');h.writeUInt32LE(body.length,4);assert.throws(()=>parsePcm16WavBase64(Buffer.concat([h,body]).toString('base64')),/padding/);});

test('accepts stereo PCM16 bytes for normalized external-audio imports', () => {
  const stereo = parsePcm16WavBase64(wav([fmt({ channels: 2 }), chunk('data', Buffer.from([0,0,1,0]))]));
  assert.equal(stereo.channels, 2);
  assert.equal(stereo.blockAlign, 4);
  assert.equal(stereo.durationSeconds, 1 / 22050);
});

test('byte parser accepts the same RIFF metadata without a base64 round trip', () => {
  const bytes = Buffer.from(wav([fmt({ channels: 2 }), chunk('data', Buffer.from([0,0,1,0]))]), 'base64');
  const result = parsePcm16WavBytes(new Uint8Array(bytes));
  assert.equal(result.channels, 2);
  assert.equal(result.durationSeconds, 1 / 22050);
});

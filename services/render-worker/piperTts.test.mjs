import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePiperRequest, PIPER_VOICES, MAX_PIPER_TEXT_CHARS, createPiperSynthesizer } from './piperTts.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Piper request validation accepts only bounded Russian profiles and plain text', () => {
  for (const voiceId of PIPER_VOICES) {
    assert.deepEqual(validatePiperRequest({ text: '  Проверка озвучки.  ', voiceId }), { text: 'Проверка озвучки.', voiceId });
  }
  assert.equal(validatePiperRequest({ text: 'Привет' }).voiceId, 'ru_RU-ruslan-medium');
  assert.throws(() => validatePiperRequest(null), /JSON object/);
  assert.throws(() => validatePiperRequest({ text: '   ' }), /1–1200/);
  assert.throws(() => validatePiperRequest({ text: 'x'.repeat(MAX_PIPER_TEXT_CHARS + 1) }), /1–1200/);
  assert.throws(() => validatePiperRequest({ text: 'ok', voiceId: '../../etc/passwd' }), /voice profile/);
  assert.throws(() => validatePiperRequest({ text: 'hello\u0000world' }), /control characters/);
});


function makePcmWav() {
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0, 'ascii'); wav.writeUInt32LE(38, 4); wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(22050, 24); wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(2, 40); wav.writeInt16LE(0, 44);
  return wav;
}

test('Piper synthesizer runs without a shell, validates its WAV and cleans temporary output', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rim-piper-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const synthesize = createPiperSynthesizer({
    cacheDir: join(root, 'cache'),
    executable: '/opt/piper/bin/piper',
    timeoutMs: 2000,
    spawnProcess: (executable, args, options) => {
      calls.push({ executable, args, options });
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit('close', null, 'SIGKILL');
      const outputPath = args[args.indexOf('--output_file') + 1];
      child.stdin.on('finish', async () => {
        await writeFile(outputPath, makePcmWav());
        child.emit('close', 0, null);
      });
      return child;
    },
  });
  const result = await synthesize({ text: 'Тест серверной озвучки', voiceId: 'ru_RU-irina-medium' });
  assert.equal(result.voiceId, 'ru_RU-irina-medium');
  assert.equal(result.durationSeconds, 1 / 22050);
  assert.equal(result.sampleRate, 22050);
  assert.equal(result.channels, 1);
  assert.deepEqual(result.wav, makePcmWav());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executable, '/opt/piper/bin/piper');
  assert.equal(calls[0].args[1], 'ru_RU-irina-medium');
  assert.equal(calls[0].options.shell, undefined);
  assert.equal(calls[0].options.stdio[0], 'pipe');
});


test('Piper timeout waits for process termination before rejecting', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rim-piper-timeout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const synthesize = createPiperSynthesizer({
    cacheDir: join(root, 'cache'),
    timeoutMs: 10,
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { child.emit('close', null, 'SIGKILL'); return true; };
      return child;
    },
  });
  await assert.rejects(synthesize({ text: 'Тест тайм-аута' }), /exceeded its time limit/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePiperRequest, PIPER_VOICES, MAX_PIPER_TEXT_CHARS } from './piperTts.mjs';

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

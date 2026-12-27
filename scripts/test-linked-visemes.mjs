import test from 'node:test';
import assert from 'node:assert/strict';
import { shiftLinkedVisemes, cloneLinkedVisemes, splitLinkedVisemes, removeLinkedVisemes, trimLinkedVisemes } from '../src/audio/linkedVisemes.mjs';

const keys = [
  { id: 'a', frame: 10, viseme: 'rest', audioClipId: 'clip-a' },
  { id: 'b', frame: 12, viseme: 'open', audioClipId: 'clip-a' },
  { id: 'c', frame: 18, viseme: 'rest', audioClipId: 'clip-a' },
  { id: 'manual', frame: 13, viseme: 'wide' },
];

test('moving an audio clip moves only its linked mouth keys', () => {
  const moved = shiftLinkedVisemes(keys, 'clip-a', 7);
  assert.deepEqual(moved.filter(key => key.audioClipId === 'clip-a').map(key => key.frame), [17, 19, 25]);
  assert.equal(moved.find(key => key.id === 'manual').frame, 13);
});

test('duplicating an audio clip creates independent linked keyframes', () => {
  const copied = cloneLinkedVisemes(keys, 'clip-a', 'clip-b', 20, (() => { let n = 0; return () => 'copy-' + ++n; })());
  assert.equal(copied.filter(key => key.audioClipId === 'clip-b').length, 3);
  assert.deepEqual(copied.filter(key => key.audioClipId === 'clip-b').map(key => key.frame), [30, 32, 38]);
  assert.equal(keys.length, 4, 'source keys are immutable');
});

test('splitting a clip transfers later keys and carries the active mouth shape to the cut', () => {
  const split = splitLinkedVisemes(keys, 'clip-a', 'clip-right', 15, () => 'carry');
  assert.equal(split.find(key => key.id === 'c').audioClipId, 'clip-right');
  assert.ok(split.some(key => key.id === 'carry' && key.frame === 15 && key.viseme === 'open' && key.audioClipId === 'clip-right'));
  assert.equal(split.find(key => key.id === 'b').audioClipId, 'clip-a');
});

test('deleting an audio clip removes only its generated mouth keys', () => {
  const remaining = removeLinkedVisemes(keys, 'clip-a');
  assert.deepEqual(remaining.map(key => key.id), ['manual']);
});

test('shortening an audio clip removes out-of-range keys and adds a terminal rest', () => {
  const trimmed = trimLinkedVisemes(keys, 'clip-a', 10, 14, () => 'trim-rest');
  assert.ok(!trimmed.some(key => key.id === 'c'));
  assert.ok(trimmed.some(key => key.id === 'trim-rest' && key.frame === 15 && key.viseme === 'rest'));
  assert.ok(trimmed.some(key => key.id === 'manual'));
});

test('trimming the source head carries the active viseme to the new clip start', () => {
  const trimmed = trimLinkedVisemes(keys, 'clip-a', 14, 20, () => 'head-carry');
  assert.ok(!trimmed.some(key => key.id === 'a' || key.id === 'b'));
  assert.ok(trimmed.some(key => key.id === 'head-carry' && key.frame === 14 && key.viseme === 'open'));
});

test('manual keyframes win when a moved voiceover would collide with them', () => {
  const withManual = [...keys, { id: 'manual-collision', frame: 19, viseme: 'wide' }];
  const moved = shiftLinkedVisemes(withManual, 'clip-a', 7);
  assert.ok(!moved.some(key => key.id === 'b'));
  assert.equal(moved.find(key => key.id === 'manual-collision').viseme, 'wide');
  assert.equal(new Set(moved.map(key => key.frame)).size, moved.length);
});

test('duplicating directly after the source transfers its terminal rest boundary to the copy', () => {
  const copied = cloneLinkedVisemes(keys, 'clip-a', 'clip-b', 8, (() => { let n = 0; return () => 'adjacent-' + ++n; })());
  assert.ok(!copied.some(key => key.id === 'c'));
  assert.ok(copied.some(key => key.audioClipId === 'clip-b' && key.frame === 18 && key.viseme === 'rest'));
  assert.equal(new Set(copied.map(key => key.frame)).size, copied.length);
});

test('split and trim do not create duplicate frames over manual mouth keys', () => {
  const withManual = [...keys, { id: 'manual-cut', frame: 15, viseme: 'wide' }];
  const split = splitLinkedVisemes(withManual, 'clip-a', 'clip-right', 15, () => 'unused-carry');
  assert.ok(!split.some(key => key.id === 'unused-carry'));
  const trimmed = trimLinkedVisemes(withManual, 'clip-a', 14, 14, () => 'generated-carry');
  assert.ok(!trimmed.some(key => key.frame === 15 && key.viseme === 'rest'));
  assert.equal(new Set(trimmed.map(key => key.frame)).size, trimmed.length);
});

test('source trimming preserves manual keys when shifted generated keys collide', () => {
  const withManual = [...keys, { id: 'manual-at-12', frame: 12, viseme: 'wide' }];
  const trimmed = trimLinkedVisemes(withManual, 'clip-a', 10, 20, () => 'unused');
  assert.ok(!trimmed.some(key => key.id === 'b'));
  assert.equal(trimmed.find(key => key.id === 'manual-at-12').viseme, 'wide');
  assert.equal(new Set(trimmed.map(key => key.frame)).size, trimmed.length);
});

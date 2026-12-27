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


test('adding generated voiceover visemes preserves manual keys and gives them frame priority', async () => {
  const { mergeGeneratedVisemes } = await import('../src/audio/linkedVisemes.mjs');
  const existing = [
    { id: 'manual-start', frame: 10, viseme: 'wide' },
    { id: 'other-clip', frame: 14, viseme: 'open', audioClipId: 'clip-old' },
    { id: 'manual-end', frame: 20, viseme: 'closed' },
  ];
  const generated = [
    { id: 'new-10', frame: 10, viseme: 'round', audioClipId: 'clip-new' },
    { id: 'new-12', frame: 12, viseme: 'open', audioClipId: 'clip-new' },
    { id: 'new-14', frame: 14, viseme: 'teeth', audioClipId: 'clip-new' },
    { id: 'new-16', frame: 16, viseme: 'fv', audioClipId: 'clip-new' },
    { id: 'new-20', frame: 20, viseme: 'rest', audioClipId: 'clip-new' },
  ];
  const result = mergeGeneratedVisemes(existing, generated);
  assert.deepEqual(result.added.map(key => key.frame), [12, 16]);
  assert.equal(result.keys.find(key => key.id === 'manual-start').viseme, 'wide');
  assert.equal(result.keys.find(key => key.id === 'other-clip').viseme, 'open');
  assert.equal(result.keys.find(key => key.id === 'manual-end').viseme, 'closed');
  assert.equal(new Set(result.keys.map(key => key.frame)).size, result.keys.length);
  assert.equal(existing.length, 3, 'source keys remain immutable');
});

test('generated voiceover keys are sampled across the full interval when the key budget is tight', async () => {
  const { mergeGeneratedVisemes } = await import('../src/audio/linkedVisemes.mjs');
  const existing = Array.from({ length: 996 }, (_, index) => ({
    id: 'existing-' + index, frame: index + 1, viseme: 'rest',
  }));
  const generated = Array.from({ length: 12 }, (_, index) => ({
    id: 'generated-' + index, frame: 1000 + index * 3,
    viseme: index === 11 ? 'rest' : (index % 2 ? 'wide' : 'open'),
    audioClipId: 'new-clip',
  }));
  const result = mergeGeneratedVisemes(existing, generated);
  assert.equal(result.added.length, 4);
  assert.equal(result.keys.length, 1000);
  assert.equal(result.added[0].frame, 1000);
  assert.equal(result.added.at(-1).frame, 1033);
  assert.equal(result.added.at(-1).viseme, 'rest');
});

test('generated voiceover keys are not added when fewer than two project slots remain', async () => {
  const { mergeGeneratedVisemes } = await import('../src/audio/linkedVisemes.mjs');
  const existing = Array.from({ length: 999 }, (_, index) => ({
    id: 'existing-' + index, frame: index + 1, viseme: 'rest',
  }));
  const generated = [
    { id: 'new-a', frame: 1001, viseme: 'open', audioClipId: 'new-clip' },
    { id: 'new-b', frame: 1002, viseme: 'rest', audioClipId: 'new-clip' },
  ];
  const result = mergeGeneratedVisemes(existing, generated);
  assert.equal(result.added.length, 0);
  assert.equal(result.keys.length, 999);
});

test('generated voiceover merge rejects repeated IDs even when frames differ', async () => {
  const { mergeGeneratedVisemes } = await import('../src/audio/linkedVisemes.mjs');
  const generated = [
    { id: 'duplicate-id', frame: 30, viseme: 'open', audioClipId: 'clip-new' },
    { id: 'duplicate-id', frame: 31, viseme: 'wide', audioClipId: 'clip-new' },
    { id: 'unique-id', frame: 32, viseme: 'rest', audioClipId: 'clip-new' },
  ];
  const result = mergeGeneratedVisemes([], generated);
  assert.deepEqual(result.added.map(key => key.id), ['duplicate-id', 'unique-id']);
  assert.equal(result.collisionCount, 1);
  assert.equal(new Set(result.keys.map(key => key.id)).size, result.keys.length);
});

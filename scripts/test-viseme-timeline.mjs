import test from "node:test";
import assert from "node:assert/strict";
import { createVisemeKeyframes, phonemeToViseme } from "../src/audio/visemeTimeline.mjs";

test("phoneme classes cover bilabial, labiodental, vowel and tongue shapes", () => {
  assert.equal(phonemeToViseme("p"), "closed");
  assert.equal(phonemeToViseme("f"), "fv");
  assert.equal(phonemeToViseme("a"), "open");
  assert.equal(phonemeToViseme("i"), "wide");
  assert.equal(phonemeToViseme("u"), "round");
  assert.equal(phonemeToViseme("t"), "teeth");
  assert.equal(phonemeToViseme("l"), "tongue");
});

test("phoneme IDs become stable one-based frame events with a final rest pose", () => {
  const keys = createVisemeKeyframes({
    phonemeIds: [1, 2, 3, 4], phonemeIdMap: { p: [1], a: [2], i: [3], f: [4] },
    durationSeconds: 1, fps: 24,
  });
  assert.deepEqual(keys.map(key => key.viseme), ["closed", "open", "wide", "fv", "rest"]);
  assert.equal(keys[0].frame, 1);
  assert.equal(keys.at(-1).frame, 25);
  assert.ok(keys.every((key, index) => index === 0 || key.frame > keys[index - 1].frame));
});

test("repeated visemes collapse and unknown phonemes do not create fake mouth motion", () => {
  const keys = createVisemeKeyframes({
    phonemeIds: [1, 1, 9, 2], phonemeIdMap: { m: [1], a: [2] }, durationSeconds: 0.8, fps: 24,
  });
  assert.deepEqual(keys.map(key => key.viseme), ["closed", "open", "rest"]);
});

test("viseme mapping rejects invalid frame rate and duration", () => {
  assert.throws(() => createVisemeKeyframes({ phonemeIds: [1], phonemeIdMap: { a: [1] }, durationSeconds: 1, fps: 0 }), /Invalid viseme/);
});

test("viseme generation remains inside the project 1,000-keyframe budget", () => {
  const phonemeIds = Array.from({ length: 1400 }, (_, index) => index % 2 ? 1 : 2);
  const keys = createVisemeKeyframes({
    phonemeIds, phonemeIdMap: { p: [1], a: [2] }, durationSeconds: 100, fps: 24,
  });
  assert.ok(keys.length <= 1000);
  assert.equal(keys.at(-1).viseme, "rest");
});

test("keyframe budget samples the full phoneme interval instead of truncating late speech", () => {
  const phonemeIds = Array.from({ length: 1400 }, (_, index) => index % 2 ? 2 : 1);
  const keys = createVisemeKeyframes({
    phonemeIds, phonemeIdMap: { p: [1], a: [2] }, durationSeconds: 100, fps: 24,
  });
  assert.equal(keys.length, 1000);
  assert.equal(keys.at(-2).viseme, "open", "the final phoneme must survive budget reduction");
  assert.equal(keys.at(-1).viseme, "rest");
  assert.ok(keys.at(-2).frame < keys.at(-1).frame);
});

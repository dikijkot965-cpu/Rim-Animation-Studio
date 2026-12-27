import test from "node:test";
import assert from "node:assert/strict";
import { evaluateAudioAutomation, scheduleAudioAutomation } from "../src/audio/audioAutomation.mjs";
import { buildVoiceDuckingAutomation } from "../src/audio/audioDucking.mjs";

test("empty automation preserves the static mixer value", () => {
  assert.equal(evaluateAudioAutomation(undefined, 20, 0.75), 0.75);
  assert.equal(evaluateAudioAutomation([], 20, -0.25), -0.25);
});

test("automation holds endpoints and interpolates linearly in frame space", () => {
  const keys = [{ frame: 41, value: 1 }, { frame: 1, value: 0 }, { frame: 81, value: 2 }];
  assert.equal(evaluateAudioAutomation(keys, 1, 0.5), 0);
  assert.equal(evaluateAudioAutomation(keys, 21, 0.5), 0.5);
  assert.equal(evaluateAudioAutomation(keys, 61, 0.5), 1.5);
  assert.equal(evaluateAudioAutomation(keys, 120, 0.5), 2);
});

test("live scheduling starts at the playhead and schedules only in-clip keys", () => {
  const calls = [];
  const parameter = {
    setValueAtTime(value, time) { calls.push(["set", value, time]); },
    linearRampToValueAtTime(value, time) { calls.push(["ramp", value, time]); },
  };
  const keys = [{ frame: 1, value: 0.2 }, { frame: 25, value: 1 }, { frame: 49, value: 0.4 }, { frame: 90, value: 1.8 }];
  const initial = scheduleAudioAutomation(parameter, keys, 0.8, 10, 70, 20, 5, 24, 0, 1, 0, 2);
  assert.ok(Math.abs(initial - (0.2 + 0.8 * (19 / 24))) < 1e-12);
  assert.deepEqual(calls, [["set", 0.2 + 0.8 * (19 / 24), 5], ["ramp", 1, 5 + 5 / 24], ["ramp", 0.4, 5 + 29 / 24]]);
});

test("pan automation applies clip offset and clamps the final pan", () => {
  const calls = [];
  const parameter = {
    setValueAtTime(value, time) { calls.push(["set", value, time]); },
    linearRampToValueAtTime(value, time) { calls.push(["ramp", value, time]); },
  };
  scheduleAudioAutomation(parameter, [{ frame: 1, value: 0.75 }, { frame: 20, value: -0.75 }], 0, 1, 30, 1, 2, 30, 0.5, 1, -1, 1);
  assert.deepEqual(calls, [["set", 1, 2], ["ramp", -0.25, 2 + 19 / 30]]);
});

test("automation at clip start is applied immediately and keys after clip end are ignored", () => {
  const calls = [];
  const parameter = {
    setValueAtTime(value, time) { calls.push(["set", value, time]); },
    linearRampToValueAtTime(value, time) { calls.push(["ramp", value, time]); },
  };
  scheduleAudioAutomation(parameter, [{ frame: 10, value: 0.4 }, { frame: 20, value: 0.8 }, { frame: 30, value: 1.2 }], 1, 10, 25, 10, 0, 25);
  assert.deepEqual(calls, [["set", 0.4, 0], ["ramp", 0.8, 10 / 25]]);
});

test("dialogue ducking unions overlapping voice clips and restores the music bus gain", () => {
  const scene = {
    durationFrames: 100,
    audioTracks: [
      { id: "voice", gain: 1, muted: false },
      { id: "music", gain: 0.8, muted: false },
    ],
    audioClips: [
      { id: "v1", trackId: "voice", startFrame: 10, durationFrames: 20 },
      { id: "v2", trackId: "voice", startFrame: 25, durationFrames: 20 },
      { id: "muted", trackId: "voice", startFrame: 60, durationFrames: 10, muted: true },
    ],
  };
  const result = buildVoiceDuckingAutomation({ scene, voiceTrackId: "voice", targetTrackId: "music", duckDb: -12, attackFrames: 3, releaseFrames: 5 });
  assert.equal(result.voiceClipCount, 2);
  assert.equal(result.mergedSpeechRegions, 1);
  assert.equal(result.baseGain, 0.8);
  assert.ok(Math.abs(result.duckGain - 0.8 * 10 ** (-12 / 20)) < 1e-6);
  assert.deepEqual(result.points.map(point => point.frame), [10, 13, 40, 45]);
  assert.equal(result.points[0].value, 0.8);
  assert.equal(result.points[1].value, Number((0.8 * 10 ** (-12 / 20)).toFixed(6)));
  assert.equal(result.points.at(-1).value, 0.8);
});

test("dialogue ducking rejects accidental automation replacement and invalid track topology", () => {
  const scene = {
    durationFrames: 50,
    audioTracks: [
      { id: "voice", gain: 1, muted: false },
      { id: "music", gain: 0.7, muted: false, gainAutomation: [{ frame: 1, value: 0.7 }] },
    ],
    audioClips: [{ id: "v1", trackId: "voice", startFrame: 5, durationFrames: 15 }],
  };
  assert.throws(() => buildVoiceDuckingAutomation({ scene, voiceTrackId: "voice", targetTrackId: "music" }), /replaceExisting=true/);
  const replaced = buildVoiceDuckingAutomation({ scene, voiceTrackId: "voice", targetTrackId: "music", replaceExisting: true });
  assert.equal(replaced.replacedExistingAutomation, true);
  assert.throws(() => buildVoiceDuckingAutomation({ scene, voiceTrackId: "voice", targetTrackId: "voice" }), /different/);
  assert.throws(() => buildVoiceDuckingAutomation({ scene, voiceTrackId: "missing", targetTrackId: "music" }), /does not exist/);
  assert.throws(() => buildVoiceDuckingAutomation({ scene, voiceTrackId: "voice", targetTrackId: "music", duckDb: -60, replaceExisting: true }), /between -36 and -3/);
});

test("dialogue ducking rejects tracks excluded by mixer solo routing and handles empty legacy timelines", () => {
  const scene = {
    durationFrames: 40,
    audioTracks: [
      { id: "voice", gain: 1, muted: false, solo: true },
      { id: "music", gain: 1, muted: false, solo: false },
    ],
    audioClips: [{ id: "voice-1", trackId: "voice", startFrame: 5, durationFrames: 20 }],
  };
  assert.throws(() => buildVoiceDuckingAutomation({ scene, voiceTrackId: "voice", targetTrackId: "music" }), /not audible/);
  scene.audioTracks[1].solo = true;
  const legacyScene = { durationFrames: 40, audioTracks: scene.audioTracks, audioClips: undefined };
  assert.throws(() => buildVoiceDuckingAutomation({ scene: legacyScene, voiceTrackId: "voice", targetTrackId: "music" }), /no audible clips/);
});


test("dialogue ducking keeps the final scene frame inside the speech interval", () => {
  const scene = {
    durationFrames: 100,
    audioTracks: [
      { id: "voice", gain: 1, muted: false },
      { id: "music", gain: 0.6, muted: false },
    ],
    audioClips: [{ id: "last-frame", trackId: "voice", startFrame: 99, durationFrames: 4 }],
  };
  const result = buildVoiceDuckingAutomation({
    scene, voiceTrackId: "voice", targetTrackId: "music", attackFrames: 1, releaseFrames: 1,
  });
  assert.equal(result.voiceClipCount, 1);
  assert.ok(result.points.some(point => point.frame === 100 && point.value < 0.6));
});

test("dialogue ducking rejects unsafe integer clip ranges before frame arithmetic", () => {
  const scene = {
    durationFrames: 100,
    audioTracks: [
      { id: "voice", gain: 1, muted: false },
      { id: "music", gain: 1, muted: false },
    ],
    audioClips: [{ id: "unsafe", trackId: "voice", startFrame: Number.MAX_SAFE_INTEGER, durationFrames: 2 }],
  };
  assert.throws(
    () => buildVoiceDuckingAutomation({ scene, voiceTrackId: "voice", targetTrackId: "music" }),
    /invalid or unsafe audio clip range/
  );
});

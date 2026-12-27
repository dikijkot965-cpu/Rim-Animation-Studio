import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { projectSchema } from "../src/core/projectSchema.mjs";
import { splitSpeechText } from "../src/audio/speechText.mjs";
import { pcmWavDurationFrames, pcmWavWaveformPeaks } from "../src/audio/wavMetadata.mjs";
import { selectAudioClipsForExport } from "../src/audio/audioRouting.mjs";

const wav = Buffer.alloc(46);
wav.write("RIFF", 0);
wav.writeUInt32LE(38, 4);
wav.write("WAVE", 8);
wav.write("fmt ", 12);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(22050, 24);
wav.writeUInt32LE(44100, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(2, 40);
const dataBase64 = wav.toString("base64");
const asset = {
  id: "voice-test", name: "voice-test.wav", category: "audio", mimeType: "audio/wav",
  extension: "wav", bytes: wav.length, sha256: "a".repeat(64), dataBase64,
  description: "Тестовая реплика", tags: ["voiceover", "ru"], createdAt: new Date().toISOString(),
};
function projectWithAssets(assets) {
  const now = new Date().toISOString();
  return {
    format: "rimanim", schemaVersion: 1, id: "project-test", name: "Voiceover test",
    createdAt: now, updatedAt: now, settings: { width: 1920, height: 1080, fps: 24 },
    characters: [], scenes: [{
      id: "scene-test", name: "Scene", durationFrames: 240, background: "#000000",
      layers: [], characters: [], assetIds: assets.map(item => item.id),
    }], assets,
  };
}
test("generated mouth keyframes may retain a backward-compatible audio clip link", () => {
  const character = {
    id: "character-linked-mouth", name: "Voice actor", description: "", palette: [], locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: "", eyes: "", clothing: "", accessories: [] },
  };
  const project = projectWithAssets([]);
  project.characters = [character];
  project.scenes[0].characters = [{
    id: "instance-linked-mouth", characterId: character.id, name: character.name, keyframes: [],
    mouthKeyframes: [{ id: "mouth-1", frame: 12, viseme: "open", audioClipId: "clip-1" }],
  }];
  assert.equal(projectSchema.safeParse(project).success, true);
});

test("Character DNA persists an optional, bounded Piper voice profile", () => {
  const character = {
    id: "character-voice", name: "Voice actor", description: "", palette: [], locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: "", eyes: "", clothing: "", accessories: [] },
    voiceProfileId: "ru_RU-irina-medium",
  };
  const project = projectWithAssets([]);
  project.characters = [character];
  assert.equal(projectSchema.safeParse(project).success, true);
  project.characters = [{ ...character, voiceProfileId: "" }];
  assert.equal(projectSchema.safeParse(project).success, false);
  project.characters = [{ ...character, voiceProfileId: "x".repeat(81) }];
  assert.equal(projectSchema.safeParse(project).success, false);
});

test("schema accepts a bounded WAV voiceover asset linked to a scene", () => {
  const result = projectSchema.safeParse(projectWithAssets([asset]));
  assert.equal(result.success, true, result.success ? "" : JSON.stringify(result.error.issues));
});
test("schema rejects an audio asset with a mismatched declared payload length", () => {
  const invalid = { ...asset, id: "voice-invalid", bytes: wav.length + 3 };
  assert.equal(projectSchema.safeParse(projectWithAssets([invalid])).success, false);
});
test("schema rejects a scene that references a missing audio asset", () => {
  const project = projectWithAssets([]);
  project.scenes[0].assetIds = ["missing-audio"];
  assert.equal(projectSchema.safeParse(project).success, false);
});

test("schema accepts a scene audio clip linked to a valid WAV asset and bounded by scene duration", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 12, durationFrames: 24, gain: 1, muted: false }];
  assert.equal(projectSchema.safeParse(project).success, true);
});
test("schema rejects audio clips that exceed scene duration", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 230, durationFrames: 24, gain: 1 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});
test("schema rejects audio clips referencing non-audio assets", () => {
  const project = projectWithAssets([asset]); project.assets[0] = { ...asset, category: "prop", mimeType: "image/png", extension: "png" };
  project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 1 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});
test("schema rejects duplicate audio clip IDs in one scene", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [1, 2].map(startFrame => ({ id: "same-id", assetId: asset.id, startFrame, durationFrames: 24, gain: 1 }));
  assert.equal(projectSchema.safeParse(project).success, false);
});

test("schema rejects a scene audio clip with a missing asset reference", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: "missing", startFrame: 1, durationFrames: 24, gain: 1 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});
test("schema rejects audio clip gain outside the supported linear range", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 2.1 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});

test("schema accepts bounded audio fade-in and fade-out envelopes", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 1, fadeInFrames: 6, fadeOutFrames: 6 }];
  assert.equal(projectSchema.safeParse(project).success, true);
});
test("schema rejects audio fades whose combined duration exceeds the clip", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 1, fadeInFrames: 16, fadeOutFrames: 9 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});
test("schema rejects negative audio fade durations", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 1, fadeInFrames: -1 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});

test("schema accepts source offsets and stereo pan inside supported bounds", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 1, sourceStartFrame: 25, pan: -0.75 }];
  assert.equal(projectSchema.safeParse(project).success, true);
});
test("schema rejects stereo pan outside the normalized range", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 1, pan: 1.01 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});
test("schema rejects source ranges beyond the supported frame limit", () => {
  const project = projectWithAssets([asset]); project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, startFrame: 1, durationFrames: 24, gain: 1, sourceStartFrame: 10800 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});

test("schema accepts named audio mixer tracks and routed clips", () => {
  const project = projectWithAssets([asset]);
  project.scenes[0].audioTracks = [{ id: "track-dialogue", name: "Диалоги", gain: 0.8, pan: -0.1, muted: false, solo: true }];
  project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, trackId: "track-dialogue", startFrame: 1, durationFrames: 24, gain: 1 }];
  assert.equal(projectSchema.safeParse(project).success, true);
});
test("schema rejects clips routed to an unknown audio track", () => {
  const project = projectWithAssets([asset]);
  project.scenes[0].audioTracks = [{ id: "track-dialogue", name: "Диалоги", gain: 1, pan: 0, muted: false, solo: false }];
  project.scenes[0].audioClips = [{ id: "clip-1", assetId: asset.id, trackId: "missing-track", startFrame: 1, durationFrames: 24, gain: 1 }];
  assert.equal(projectSchema.safeParse(project).success, false);
});
test("schema rejects duplicate audio track IDs", () => {
  const project = projectWithAssets([asset]);
  project.scenes[0].audioTracks = [1, 2].map(() => ({ id: "same-track", name: "Track", gain: 1, pan: 0, muted: false, solo: false }));
  assert.equal(projectSchema.safeParse(project).success, false);
});

test("schema accepts gain and pan automation inside the scene", () => {
  const project = projectWithAssets([asset]);
  project.scenes[0].audioTracks = [{ id: "track-1", name: "Music", gain: 1, pan: 0, muted: false, solo: false, gainAutomation: [{ frame: 1, value: 0.2 }, { frame: 48, value: 1.4 }], panAutomation: [{ frame: 1, value: -1 }, { frame: 48, value: 1 }] }];
  assert.equal(projectSchema.safeParse(project).success, true);
});
test("schema rejects duplicate automation frames and out-of-range values", () => {
  const project = projectWithAssets([asset]);
  project.scenes[0].audioTracks = [{ id: "track-1", name: "Music", gain: 1, pan: 0, muted: false, solo: false, gainAutomation: [{ frame: 1, value: 0.5 }, { frame: 1, value: 0.8 }], panAutomation: [{ frame: 1, value: 1.1 }] }];
  assert.equal(projectSchema.safeParse(project).success, false);
});
test("schema rejects automation keys beyond the scene duration", () => {
  const project = projectWithAssets([asset]);
  project.scenes[0].audioTracks = [{ id: "track-1", name: "Music", gain: 1, pan: 0, muted: false, solo: false, gainAutomation: [{ frame: project.scenes[0].durationFrames + 1, value: 0.5 }] }];
  assert.equal(projectSchema.safeParse(project).success, false);
});


test("speech segmentation preserves punctuation and assigns sentence pauses", () => {
  assert.deepEqual(splitSpeechText("Привет. Как дела? Хорошо!"), [
    { text: "Привет.", pauseMs: 260 },
    { text: "Как дела?", pauseMs: 260 },
    { text: "Хорошо!", pauseMs: 0 },
  ]);
});

test("speech segmentation treats blank lines as longer paragraph pauses", () => {
  assert.deepEqual(splitSpeechText("Первая мысль.\n\nВторая мысль."), [
    { text: "Первая мысль.", pauseMs: 420 },
    { text: "Вторая мысль.", pauseMs: 0 },
  ]);
});

test("speech segmentation does not split decimal numbers or punctuation without whitespace", () => {
  assert.deepEqual(splitSpeechText("Версия 2.5 готова. Следующий шаг."), [
    { text: "Версия 2.5 готова.", pauseMs: 260 },
    { text: "Следующий шаг.", pauseMs: 0 },
  ]);
});

test("speech segmentation normalizes Unicode and ignores empty input", () => {
  assert.deepEqual(splitSpeechText("  Е\u0308лка!  "), [{ text: "Ёлка!", pauseMs: 0 }]);
  assert.deepEqual(splitSpeechText("  \n  "), []);
});


test("speech segmentation keeps quoted punctuation and paragraph pauses", () => {
  assert.deepEqual(splitSpeechText("Он сказал: «Да!»\n\nИ ушёл."), [
    { text: "Он сказал: «Да!»", pauseMs: 420 },
    { text: "И ушёл.", pauseMs: 0 },
  ]);
});


test("PCM WAV duration uses channel count for mono and stereo assets", () => {
  const makeWav = (channels, sampleRate, frames) => {
    const dataBytes = channels * 2 * frames;
    const bytes = Buffer.alloc(44 + dataBytes);
    bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + dataBytes, 4);
    bytes.write("WAVE", 8); bytes.write("fmt ", 12);
    bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(channels, 22); bytes.writeUInt32LE(sampleRate, 24);
    bytes.writeUInt32LE(sampleRate * channels * 2, 28);
    bytes.writeUInt16LE(channels * 2, 32); bytes.writeUInt16LE(16, 34);
    bytes.write("data", 36); bytes.writeUInt32LE(dataBytes, 40);
    return bytes.toString("base64");
  };
  const mono = makeWav(1, 22050, 22050);
  const stereo = makeWav(2, 44100, 44100);
  assert.equal(pcmWavDurationFrames(mono, 24), 24);
  assert.equal(pcmWavDurationFrames(stereo, 24), 24);
});

test("PCM WAV duration rejects invalid channel layout and malformed payload length", () => {
  const bytes = Buffer.alloc(46);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(38, 4); bytes.write("WAVE", 8);
  bytes.write("fmt ", 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(3, 22); bytes.writeUInt32LE(22050, 24);
  bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(2, 40);
  assert.throws(() => pcmWavDurationFrames(bytes.toString("base64"), 24), /mono or stereo/);
});


test("PCM WAV duration scans past ancillary RIFF chunks", () => {
  const pcm = Buffer.alloc(44 + 22050 * 2);
  pcm.write("RIFF", 0); pcm.writeUInt32LE(pcm.length - 8 + 12, 4); pcm.write("WAVE", 8);
  pcm.write("fmt ", 12); pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20);
  pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(22050, 24); pcm.writeUInt32LE(44100, 28);
  pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write("data", 36);
  pcm.writeUInt32LE(22050 * 2, 40);
  const junk = Buffer.from([0x4a, 0x55, 0x4e, 0x4b, 4, 0, 0, 0, 1, 2, 3, 4]);
  const withJunk = Buffer.concat([pcm.subarray(0, 36), junk, pcm.subarray(36)]);
  withJunk.writeUInt32LE(withJunk.length - 8, 4);
  assert.equal(pcmWavDurationFrames(withJunk.toString("base64"), 24), 24);
});


test("WAV waveform reads every channel and scans past odd-sized ancillary RIFF chunks", () => {
  const frames = 8;
  const data = Buffer.alloc(frames * 2 * 2);
  for (let frame = 0; frame < frames; frame += 1) {
    data.writeInt16LE(1000, frame * 4);
    data.writeInt16LE(frame === 6 ? 24000 : 2000, frame * 4 + 2);
  }
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(2, 10); fmt.writeUInt32LE(22050, 12); fmt.writeUInt32LE(88200, 16);
  fmt.writeUInt16LE(4, 20); fmt.writeUInt16LE(16, 22);
  const junk = Buffer.from([0x4a, 0x55, 0x4e, 0x4b, 3, 0, 0, 0, 7, 8, 9, 0]);
  const dataHeader = Buffer.alloc(8); dataHeader.write("data", 0); dataHeader.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([fmt, junk, dataHeader, data]);
  const header = Buffer.alloc(12); header.write("RIFF", 0); header.writeUInt32LE(body.length + 4, 4); header.write("WAVE", 8);
  const peaks = pcmWavWaveformPeaks(Buffer.concat([header, body]).toString("base64"), 2);
  assert.equal(peaks.length, 2);
  assert.ok(Math.abs(peaks[1] - (24000 / 32768)) < 1e-6);
});

test("WAV waveform rejects invalid bucket counts and malformed RIFF chunks", () => {
  assert.throws(() => pcmWavWaveformPeaks(dataBase64, 0), /bucket count/);
  const malformed = Buffer.from("RIFF", "ascii").toString("base64");
  assert.throws(() => pcmWavWaveformPeaks(malformed), /header is incomplete/);
});

test("audio stem export excludes clips on muted tracks and accepts only known tracks", () => {
  const scene = {
    audioTracks: [
      { id: "dialogue", muted: false, solo: false },
      { id: "music", muted: true, solo: false },
    ],
    audioClips: [
      { id: "voice", trackId: "dialogue", muted: false },
      { id: "bed", trackId: "music", muted: false },
      { id: "muted-voice", trackId: "dialogue", muted: true },
    ],
  };
  assert.deepEqual(selectAudioClipsForExport(scene, "dialogue").map(clip => clip.id), ["voice"]);
  assert.deepEqual(selectAudioClipsForExport(scene, "music"), []);
  assert.deepEqual(selectAudioClipsForExport(scene, "missing"), []);
});

test("full mix respects muted and soloed buses and does not leak unassigned clips into a solo mix", () => {
  const scene = {
    audioTracks: [
      { id: "dialogue", muted: false, solo: true },
      { id: "music", muted: false, solo: false },
      { id: "fx", muted: true, solo: false },
    ],
    audioClips: [
      { id: "voice", trackId: "dialogue", muted: false },
      { id: "bed", trackId: "music", muted: false },
      { id: "effect", trackId: "fx", muted: false },
      { id: "unrouted", muted: false },
    ],
  };
  assert.deepEqual(selectAudioClipsForExport(scene).map(clip => clip.id), ["voice"]);
});

test("Piper voice runtime exposes four Russian profiles and bounds model downloads", async () => {
  const source = await readFile(new URL("../src/audio/piperRuntime.ts", import.meta.url), "utf8");
  for (const id of ["ru_RU-ruslan-medium", "ru_RU-irina-medium", "ru_RU-dmitri-medium", "ru_RU-denis-medium"]) {
    assert.ok(source.includes(id), "missing Piper voice profile " + id);
  }
  assert.ok(source.includes("72 * 1024 * 1024"), "model download limit must cover the published ONNX assets");
  assert.ok(source.includes("32 * 1024"), "config download limit must cover voice JSON");
  assert.ok(source.includes("previous?.session.release()"), "switching profiles must release the previous ONNX session");
  assert.ok(source.includes(".json?download=true"), "each voice must load its matching JSON config");
  assert.ok(source.includes("createVisemeKeyframes"), "Piper phonemes must produce estimated viseme keyframes");
  assert.ok(source.includes('visemeAlignment: "estimated"'), "the UI must distinguish estimated timing from forced alignment");
  const panel = await readFile(new URL("../src/editor/VoiceoverPanel.tsx", import.meta.url), "utf8");
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(panel.includes("fps: project.settings.fps"), "viseme timing must use the active project frame rate");
  assert.ok(panel.includes("previewVisemes"), "the voiceover preview must retain generated viseme events");
  assert.ok(app.includes("lipSyncApplied") && app.includes("mouthKeyframes:"), "adding voiceover must attach viseme keys to the selected character");
  assert.ok(app.includes("mouth-viseme-editor") && app.includes("setMouthVisemeAtFrame"), "the rig inspector must support manual viseme correction");
  assert.ok(app.includes("const selectedMouthKeyframe") && app.includes("const activeMouthViseme") && app.includes("const nearbyMouthKeyframes"), "manual viseme editor state must be derived from the selected scene character");
  assert.ok(app.includes("voiceProfileId") && app.includes("RUSSIAN_VOICE_PROFILES"), "Character DNA must expose persistent voice-profile selection");
  assert.ok(panel.includes("defaultVoiceId"), "voiceover generation must default to the selected character voice");

});

test("speech segmentation bounds phonemizer input while preserving terminal punctuation pauses", () => {
  const longSentence = "слово ".repeat(55).trim() + ".";
  const segments = splitSpeechText(longSentence, 64);
  assert.ok(segments.length > 1);
  assert.ok(segments.every(segment => segment.text.length <= 64));
  assert.equal(segments.at(-1).text.endsWith("."), true);
  assert.equal(segments.at(-1).pauseMs, 0);
  assert.ok(segments.slice(0, -1).every(segment => segment.pauseMs === 120));
});

test("speech segmentation preserves paragraph pause after splitting a long paragraph", () => {
  const input = "слово ".repeat(30).trim() + "\n\n" + "второе ".repeat(30).trim();
  const segments = splitSpeechText(input, 48);
  const paragraphBoundary = segments.findIndex(segment => segment.pauseMs === 420);
  assert.ok(paragraphBoundary >= 0);
  assert.ok(segments.slice(0, paragraphBoundary + 1).every(segment => segment.text.length <= 48));
  assert.ok(segments.slice(paragraphBoundary + 1).every(segment => segment.text.length <= 48));
  assert.equal(segments.at(-1).pauseMs, 0);
});

test("speech segmentation safely chunks a single overlong word by Unicode code point", () => {
  const input = "я".repeat(75) + "!";
  const segments = splitSpeechText(input, 32);
  assert.deepEqual(segments.map(segment => segment.text.length), [32, 32, 12]);
  assert.deepEqual(segments.map(segment => segment.pauseMs), [120, 120, 0]);
});
test("speech segmentation retains comma and clause pauses used by the local Piper runtime", () => {
  assert.deepEqual(splitSpeechText("Да, конечно; но позже: сейчас занят.", 220, true), [
    { text: "Да,", pauseMs: 150 },
    { text: "конечно;", pauseMs: 240 },
    { text: "но позже:", pauseMs: 240 },
    { text: "сейчас занят.", pauseMs: 0 },
  ]);
});
test("speech segmentation recognizes blank lines containing indentation without punctuation", () => {
  assert.deepEqual(splitSpeechText("Первая мысль\n \t\nВторая мысль"), [
    { text: "Первая мысль", pauseMs: 420 },
    { text: "Вторая мысль", pauseMs: 0 },
  ]);
});

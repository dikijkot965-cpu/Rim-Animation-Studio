import test from "node:test";
import assert from "node:assert/strict";
import { encodeAudioBufferToWav } from "../src/audio/audioImport.mjs";
import { parsePcm16WavBytes } from "../src/audio/pcmWav.mjs";

function fakeBuffer(channels = [[-1, 0, 1], [1, 0, -1]], sampleRate = 22050) {
  return { numberOfChannels: channels.length, length: channels[0].length, sampleRate, getChannelData: index => Float32Array.from(channels[index]) };
}
test("audio import encoder writes valid stereo PCM16 RIFF/WAVE", async () => {
  const blob = encodeAudioBufferToWav(fakeBuffer());
  assert.equal(blob.type, "audio/wav");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...bytes.slice(8, 12)), "WAVE");
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 22050);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getInt16(44, true), -32768);
  assert.equal(view.getInt16(46, true), 32767);
});
test("mono imports are duplicated to stereo without changing sample values", async () => {
  const blob = encodeAudioBufferToWav(fakeBuffer([[-0.5, 0.5]]));
  const view = new DataView(await blob.arrayBuffer());
  assert.equal(view.getInt16(44, true), view.getInt16(46, true));
  assert.equal(view.getInt16(48, true), view.getInt16(50, true));
});
test("audio import rejects unsupported buffer metadata and over-limit durations", () => {
  assert.throws(() => encodeAudioBufferToWav(fakeBuffer(), 48), /слишком длинный/);
  assert.throws(() => encodeAudioBufferToWav({}), /некорректный аудиобуфер/);
  assert.throws(() => encodeAudioBufferToWav(fakeBuffer([[0]], 4000)), /некорректный аудиобуфер/);
});

test("normalized stereo import passes the voiceover timeline WAV validator", async () => {
  const blob = encodeAudioBufferToWav(fakeBuffer());
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const metadata = parsePcm16WavBytes(bytes);
  assert.equal(metadata.channels, 2);
  assert.equal(metadata.sampleRate, 22050);
  assert.equal(metadata.durationSeconds, 3 / 22050);
});

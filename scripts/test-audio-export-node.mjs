import test from 'node:test';
import assert from 'node:assert/strict';
import { renderSceneAudioWavNode, slicePcmWav } from '../src/audio/audioExportNode.mjs';

function makeWav({ sampleRate = 22050, frames = 22050, channels = 1, sample = 0.5 } = {}) {
  const blockAlign = channels * 2;
  const dataBytes = frames * blockAlign;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write('RIFF', 0, 'ascii'); bytes.writeUInt32LE(36 + dataBytes, 4);
  bytes.write('WAVE', 8, 'ascii'); bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * blockAlign, 28);
  bytes.writeUInt16LE(blockAlign, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii'); bytes.writeUInt32LE(dataBytes, 40);
  const pcm = Math.round(sample * 32767);
  for (let i = 0; i < frames * channels; i += 1) bytes.writeInt16LE(pcm, 44 + i * 2);
  return bytes.toString('base64');
}

function projectFor({ clips, tracks = [], durationFrames = 24, assets } = {}) {
  return {
    settings: { fps: 24 },
    assets: assets ?? [{ id: 'wav-1', category: 'audio', mimeType: 'audio/wav', dataBase64: makeWav() }],
    scenes: [{ id: 'scene-1', durationFrames, audioClips: clips, audioTracks: tracks }],
  };
}

function sample(wav, frame, channel = 0) {
  return wav.readInt16LE(44 + frame * 4 + channel * 2) / 32768;
}

test('Node mixdown creates deterministic stereo PCM16 WAV from a mono voice clip', () => {
  const project = projectFor({ clips: [{ id: 'clip-1', assetId: 'wav-1', startFrame: 1, durationFrames: 24, gain: 1 }] });
  const wav = renderSceneAudioWavNode(project, 'scene-1');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(24), 44100);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), 44100 * 4);
  assert.ok(Math.abs(sample(wav, 100, 0) - 0.5) < 0.002);
  assert.ok(Math.abs(sample(wav, 100, 1) - 0.5) < 0.002);
});

test('fractional frame-to-sample durations use the same nearest-sample rule as FFmpeg', () => {
  const project = projectFor({
    clips: [{ id: 'clip-1', assetId: 'wav-1', startFrame: 1, durationFrames: 2, gain: 1 }],
    durationFrames: 2,
  });
  project.settings.fps = 29;
  const wav = renderSceneAudioWavNode(project, 'scene-1');
  const expectedSamples = Math.round((2 / 29) * 44100);
  assert.equal(wav.readUInt32LE(40), expectedSamples * 4,
    'stereo PCM data must contain exactly the nearest integer sample count used by the FFmpeg trim');
  assert.equal(wav.length, 44 + expectedSamples * 4);
});

test('clip pan, gain automation and fades are applied in project-frame time', () => {
  const project = projectFor({
    clips: [{ id: 'clip-1', assetId: 'wav-1', startFrame: 1, durationFrames: 24, gain: 1, pan: -1, fadeInFrames: 4, fadeOutFrames: 4 }],
    tracks: [{ id: 'voice', name: 'Voice', gain: 1, pan: 0, muted: false, solo: false, gainAutomation: [{ frame: 1, value: 0.5 }, { frame: 24, value: 1 }] }],
  });
  project.scenes[0].audioClips[0].trackId = 'voice';
  const wav = renderSceneAudioWavNode(project, 'scene-1');
  assert.ok(Math.abs(sample(wav, 10000, 0)) > 0.1);
  assert.equal(sample(wav, 10, 1), 0);
  assert.ok(Math.abs(sample(wav, 0, 0)) < 0.002, 'fade-in starts at silence');
  assert.ok(Math.abs(sample(wav, 44099, 0)) < 0.002, 'fade-out ends at silence');
});

test('mute and solo routing suppress non-target tracks without deleting clips', () => {
  const project = projectFor({
    clips: [
      { id: 'clip-a', assetId: 'wav-1', startFrame: 1, durationFrames: 24, gain: 1, trackId: 'a' },
      { id: 'clip-b', assetId: 'wav-1', startFrame: 1, durationFrames: 24, gain: 1, trackId: 'b' },
    ],
    tracks: [
      { id: 'a', name: 'A', gain: 1, pan: 0, muted: false, solo: true },
      { id: 'b', name: 'B', gain: 1, pan: 0, muted: false, solo: false },
    ],
  });
  const wav = renderSceneAudioWavNode(project, 'scene-1');
  assert.ok(Math.abs(sample(wav, 100, 0) - 0.5) < 0.002);
  project.scenes[0].audioTracks[0].muted = true;
  project.scenes[0].audioTracks[1].muted = false;
  assert.equal(renderSceneAudioWavNode(project, 'scene-1'), null,
    'a muted solo bus must continue to suppress non-solo buses, matching browser routing');
  project.scenes[0].audioTracks.forEach(track => { track.muted = true; });
  assert.equal(renderSceneAudioWavNode(project, 'scene-1'), null);
});

test('silent/muted scenes return no audio stream and invalid WAV assets fail closed', () => {
  const muted = projectFor({ clips: [{ id: 'clip-1', assetId: 'wav-1', startFrame: 1, durationFrames: 24, gain: 1, muted: true }] });
  assert.equal(renderSceneAudioWavNode(muted, 'scene-1'), null);
  const invalid = projectFor({ clips: [{ id: 'clip-1', assetId: 'wav-1', startFrame: 1, durationFrames: 24, gain: 1 }] });
  invalid.assets[0].dataBase64 = Buffer.from('not a wav file').toString('base64');
  assert.throws(() => renderSceneAudioWavNode(invalid, 'scene-1'), /RIFF\/WAVE/);
});

test('partial WAV slices preserve the exact requested sample window and rebuild RIFF lengths', () => {
  const project = projectFor({ clips: [{ id: 'clip-1', assetId: 'wav-1', startFrame: 1, durationFrames: 24, gain: 1 }] });
  const full = renderSceneAudioWavNode(project, 'scene-1');
  const sliced = slicePcmWav(full, { startSample: 4410, sampleCount: 2205 });
  assert.equal(sliced.readUInt32LE(40), 2205 * 4);
  assert.equal(sliced.length, 44 + 2205 * 4);
  assert.equal(sliced.readUInt32LE(4), sliced.length - 8);
  assert.ok(Math.abs(sample(sliced, 100, 0) - sample(full, 4510, 0)) < 0.0001);
  assert.throws(() => slicePcmWav(full, { startSample: 44099, sampleCount: 3 }), /exceeds the source mix/);
  assert.throws(() => slicePcmWav(full, { startSample: -1, sampleCount: 2 }), /non-negative/);
});

test('server audio render refuses scenes exceeding the five-minute worker quota', () => {
  const project = projectFor({ clips: [{ id: 'clip-1', assetId: 'wav-1', startFrame: 7200, durationFrames: 24, gain: 1 }], durationFrames: 7223 });
  assert.throws(() => renderSceneAudioWavNode(project, 'scene-1'), /five minutes/);
});

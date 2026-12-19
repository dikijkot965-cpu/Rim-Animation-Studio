import test from "node:test";
import assert from "node:assert/strict";
import { AUDIO_EFFECT_DEFAULTS, normalizeAudioEffects, createAudioTrackEffectChain } from "../src/audio/audioEffects.mjs";
import { projectSchema } from "../src/core/projectSchema.mjs";

function createFakeContext(sampleRate = 48000) {
  const nodes = [];
  const destinations = { connections: [] };
  const makeNode = (kind) => {
    const node = {
      kind,
      connections: [],
      connect(target) { this.connections.push(target); return target; },
    };
    nodes.push(node);
    return node;
  };
  const gainParam = () => ({ value: 0 });
  return {
    sampleRate,
    nodes,
    destination: destinations,
    createGain() { const n = makeNode("gain"); n.gain = gainParam(); return n; },
    createBiquadFilter() {
      const n = makeNode("biquad");
      n.frequency = gainParam(); n.gain = gainParam(); n.type = "lowpass";
      return n;
    },
    createDynamicsCompressor() {
      const n = makeNode("compressor");
      for (const key of ["threshold", "knee", "ratio", "attack", "release"]) n[key] = gainParam();
      return n;
    },
    createDelay(maxDelay) { const n = makeNode("delay"); n.maxDelay = maxDelay; n.delayTime = gainParam(); return n; },
    createConvolver() { const n = makeNode("convolver"); n.buffer = null; return n; },
    createBuffer(channels, length, rate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { numberOfChannels: channels, length, sampleRate: rate, getChannelData: index => data[index] };
    },
  };
}

test("effects defaults are transparent for legacy projects", () => {
  assert.deepEqual(normalizeAudioEffects(), { ...AUDIO_EFFECT_DEFAULTS });
});

test("effects clamp unsafe values", () => {
  assert.deepEqual(normalizeAudioEffects({
    lowDb: 99, midDb: -99, highDb: Infinity, midHz: 99999,
    compressorThreshold: -100, compressorRatio: 99, delayMs: -2,
    delayFeedback: 4, delayMix: 3, reverbMix: -1,
  }), {
    lowDb: 18, midDb: -18, highDb: 0, midHz: 8000,
    compressorThreshold: -48, compressorRatio: 12, delayMs: 0,
    delayFeedback: 0.75, delayMix: 1, reverbMix: 0,
  });
});

test("effects ignore invalid values and preserve valid settings", () => {
  const fx = normalizeAudioEffects({ lowDb: "bad", midHz: 2400, delayMs: 320, reverbMix: 0.35 });
  assert.equal(fx.lowDb, 0);
  assert.equal(fx.midHz, 2400);
  assert.equal(fx.delayMs, 320);
  assert.equal(fx.reverbMix, 0.35);
});

test("neutral legacy settings build only a unity-gain EQ path", () => {
  const context = createFakeContext();
  const destination = context.destination;
  const input = createAudioTrackEffectChain(context, destination);
  const filters = context.nodes.filter(node => node.kind === "biquad");
  assert.equal(filters.length, 3);
  assert.deepEqual(filters.map(node => node.type), ["lowshelf", "peaking", "highshelf"]);
  assert.deepEqual(filters.map(node => node.frequency.value), [120, 1200, 8500]);
  assert.deepEqual(filters.map(node => node.gain.value), [0, 0, 0]);
  assert.equal(context.nodes.some(node => node.kind === "compressor" || node.kind === "delay" || node.kind === "convolver"), false);
  assert.equal(input.connections[0], filters[0]);
  assert.equal(filters[2].connections[0].kind, "gain");
  assert.equal(filters[2].connections[0].gain.value, 1);
  assert.equal(filters[2].connections[0].connections[0], destination);
});

test("track rack builds bounded EQ, compressor, feedback delay and stereo reverb routes", () => {
  const context = createFakeContext();
  const destination = context.destination;
  const input = createAudioTrackEffectChain(context, destination, {
    lowDb: 4, midDb: -3, highDb: 2, midHz: 2600,
    compressorThreshold: -18, compressorRatio: 4,
    delayMs: 240, delayFeedback: 0.35, delayMix: 0.4, reverbMix: 0.25,
  });
  const filters = context.nodes.filter(node => node.kind === "biquad");
  const compressor = context.nodes.find(node => node.kind === "compressor");
  const delay = context.nodes.find(node => node.kind === "delay");
  const convolver = context.nodes.find(node => node.kind === "convolver");
  assert.deepEqual(filters.map(node => node.gain.value), [4, -3, 2]);
  assert.equal(filters[1].frequency.value, 2600);
  assert.equal(compressor.threshold.value, -18);
  assert.equal(compressor.ratio.value, 4);
  assert.equal(delay.maxDelay, 1);
  assert.equal(delay.delayTime.value, 0.24);
  assert.ok(delay.connections.some(node => node.kind === "gain"));
  assert.ok(convolver.buffer);
  assert.equal(convolver.buffer.numberOfChannels, 2);
  assert.equal(convolver.buffer.sampleRate, context.sampleRate);
  assert.ok([...convolver.buffer.getChannelData(0)].some(value => value !== 0));
  assert.ok(input.connections[0] === filters[0]);
  assert.ok(context.nodes.some(node => node.kind === "gain" && node.connections.includes(destination)));
});

test("fully wet controls never create unbounded feedback and normalized input remains finite", () => {
  const context = createFakeContext();
  createAudioTrackEffectChain(context, context.destination, {
    delayMs: 700, delayFeedback: 0.75, delayMix: 1, reverbMix: 1,
    compressorRatio: 12, compressorThreshold: -48,
  });
  const feedback = context.nodes.find(node => node.kind === "gain" && node.connections.some(target => target.kind === "delay"));
  assert.ok(feedback);
  assert.equal(feedback.gain.value, 0.75);
  for (const node of context.nodes) {
    for (const value of Object.values(node)) {
      if (value && typeof value === "object" && "value" in value) assert.ok(Number.isFinite(value.value));
    }
  }
});

test("project schema preserves partial mixer FX patches instead of stripping them", () => {
  const timestamp = "2026-12-20T00:00:00.000Z";
  const project = {
    format: "rimanim", schemaVersion: 1, id: "audio-schema-project", name: "Audio schema",
    createdAt: timestamp, updatedAt: timestamp,
    settings: { width: 640, height: 360, fps: 24 },
    characters: [],
    scenes: [{
      id: "scene-1", name: "Scene", durationFrames: 24, background: "#ffffff",
      layers: [], characters: [],
      audioTracks: [{ id: "track-1", name: "Voice", gain: 1, pan: 0, muted: false, solo: false, effects: { lowDb: 3, midHz: 2400 } }],
    }],
  };
  const parsed = projectSchema.safeParse(project);
  assert.equal(parsed.success, true, parsed.success ? "" : parsed.error.message);
  assert.deepEqual(parsed.data.scenes[0].audioTracks[0].effects, { lowDb: 3, midHz: 2400 });
  const invalid = structuredClone(project);
  invalid.scenes[0].audioTracks[0].effects.lowDb = 99;
  assert.equal(projectSchema.safeParse(invalid).success, false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { projectSchema } from "../src/core/projectSchema.mjs";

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
test("schema accepts a bounded WAV voiceover asset linked to a scene", () => {
  const result = projectSchema.safeParse(projectWithAssets([asset]));
  assert.equal(result.success, true, result.success ? "" : JSON.stringify(result.error.issues));
});
test("schema rejects an audio asset with a mismatched declared payload length", () => {
  const invalid = { ...asset, id: "voice-invalid", bytes: wav.length + 1 };
  assert.equal(projectSchema.safeParse(projectWithAssets([invalid])).success, false);
});
test("schema rejects a scene that references a missing audio asset", () => {
  const project = projectWithAssets([]);
  project.scenes[0].assetIds = ["missing-audio"];
  assert.equal(projectSchema.safeParse(project).success, false);
});

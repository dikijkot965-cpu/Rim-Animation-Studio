import test from "node:test";
import assert from "node:assert/strict";
import { projectSchema } from "../src/core/projectSchema.mjs";
import { createProject } from "../src/core/projectSchema.mjs";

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
const bytes = wav.toString("base64");
const sha256 = "a".repeat(64);

test("schema accepts a bounded WAV voiceover asset linked to a scene", () => {
  const project = createProject("Voiceover test");
  const asset = {
    id: "voice-test",
    name: "voice-test.wav",
    category: "audio",
    mimeType: "audio/wav",
    extension: "wav",
    bytes: wav.length,
    sha256,
    dataBase64: bytes,
    description: "Тестовая реплика",
    tags: ["voiceover", "ru"],
    createdAt: new Date().toISOString(),
  };
  project.assets = [asset];
  project.scenes[0].assetIds = [asset.id];
  const result = projectSchema.safeParse(project);
  assert.equal(result.success, true, result.success ? "" : JSON.stringify(result.error.issues));
});

test("schema rejects an audio asset with a mismatched declared payload length", () => {
  const project = createProject("Invalid voiceover test");
  project.assets = [{
    id: "voice-invalid",
    name: "invalid.wav",
    category: "audio",
    mimeType: "audio/wav",
    extension: "wav",
    bytes: wav.length + 1,
    sha256,
    dataBase64: bytes,
    description: "",
    tags: ["voiceover"],
    createdAt: new Date().toISOString(),
  }];
  assert.equal(projectSchema.safeParse(project).success, false);
});

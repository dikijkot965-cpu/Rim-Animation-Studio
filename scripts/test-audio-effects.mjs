import test from "node:test";
import assert from "node:assert/strict";
import { AUDIO_EFFECT_DEFAULTS, normalizeAudioEffects } from "../src/audio/audioEffects.mjs";
test("effects defaults are transparent for legacy projects",()=>assert.deepEqual(normalizeAudioEffects(),{...AUDIO_EFFECT_DEFAULTS}));
test("effects clamp unsafe values",()=>assert.deepEqual(normalizeAudioEffects({lowDb:99,midDb:-99,highDb:Infinity,midHz:99999,compressorThreshold:-100,compressorRatio:99,delayMs:-2,delayFeedback:4,delayMix:3,reverbMix:-1}),{lowDb:18,midDb:-18,highDb:0,midHz:8000,compressorThreshold:-48,compressorRatio:12,delayMs:0,delayFeedback:.75,delayMix:1,reverbMix:0}));
test("effects ignore invalid values and preserve valid settings",()=>{const fx=normalizeAudioEffects({lowDb:"bad",midHz:2400,delayMs:320,reverbMix:.35});assert.equal(fx.lowDb,0);assert.equal(fx.midHz,2400);assert.equal(fx.delayMs,320);assert.equal(fx.reverbMix,.35);});

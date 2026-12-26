import test from "node:test";
import assert from "node:assert/strict";
import { estimateVisemes } from "../services/mcp-server/audioTools.mjs";

test("transcript visemes distribute words across every detected speech region", () => {
  const words = [
    { word: "привет", weight: 6, v: ["open", "teeth", "wide"] },
    { word: "мир", weight: 3, v: ["closed", "wide"] },
  ];
  const events = estimateVisemes(words, [[0.2, 0.8], [1.4, 2]], 2.2, 24, 10);
  assert.ok(events.some(event => event.frame >= 10 + Math.round(1.4 * 24) && event.viseme !== "rest"));
  assert.ok(events.some(event => event.frame === 10 + Math.round(0.8 * 24) && event.viseme === "rest"));
  assert.ok(events.some(event => event.frame === 10 + Math.round(2 * 24) && event.viseme === "rest"));
  assert.equal(events[0].viseme, "rest");
});

test("transcript visemes do not stretch speech through detected silence gaps", () => {
  const words = [{ word: "один", weight: 4, v: ["open", "teeth"] }, { word: "два", weight: 3, v: ["round", "wide"] }];
  const events = estimateVisemes(words, [[0.1, 0.5], [1.5, 1.9]], 2, 24, 1);
  const gapStart = 1 + Math.round(0.5 * 24);
  const gapEnd = 1 + Math.round(1.5 * 24);
  assert.ok(events.some(event => event.frame === gapStart && event.viseme === "rest"));
  assert.ok(events.some(event => event.frame >= gapEnd && event.viseme !== "rest"));
});

test("transcript viseme estimator validates inputs and caps output size", () => {
  assert.throws(() => estimateVisemes([], [], 1, 24, 1), /Invalid transcript/);
  const words = Array.from({ length: 1400 }, () => ({ weight: 1, v: ["open", "wide"] }));
  assert.ok(estimateVisemes(words, [], 100, 24, 1).length <= 1000);
});

test("keyframe budget preserves all silence boundaries and the final rest pose", () => {
  const words = Array.from({ length: 1400 }, (_, index) => ({
    word: "слово", weight: 1, v: index % 2 ? ["open", "wide", "teeth"] : ["closed", "round", "fv"],
  }));
  const regions = [[0.1, 0.2], [0.8, 0.9], [1.5, 1.6]];
  const events = estimateVisemes(words, regions, 2, 24, 10);
  assert.ok(events.length <= 1000);
  assert.equal(events.at(-1).viseme, "rest");
  for (const [, end] of regions) {
    assert.ok(events.some(event => event.frame === 10 + Math.round(end * 24) && event.viseme === "rest"));
  }
  assert.ok(events.some(event => event.frame >= 10 + Math.round(1.5 * 24) && event.viseme !== "rest"),
    "late speech must survive keyframe-budget reduction");
});

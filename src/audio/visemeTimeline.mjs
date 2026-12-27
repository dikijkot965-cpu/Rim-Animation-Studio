const SILENCE = new Set(["", " ", "_", "^", "$", "ˈ", "ˌ", "ː", "ˑ", ".", ",", "!", "?", "…"]);

function normalizePhoneme(symbol) {
  return String(symbol ?? "").normalize("NFC").trim().toLowerCase();
}

/** Map an eSpeak/Piper phoneme symbol to a compact mouth-shape class. */
export function phonemeToViseme(symbol) {
  const value = normalizePhoneme(symbol);
  if (!value || SILENCE.has(value)) return "rest";
  if (/^[pbm]/u.test(value)) return "closed";
  if (/^[fv]/u.test(value)) return "fv";
  if (/^[uoɔɒɵʊ]/u.test(value)) return "round";
  if (/^[iɪeɛæɨɘ]/u.test(value)) return "wide";
  if (/^[aɑʌɐəɜ]/u.test(value)) return "open";
  if (/^[lrɾɹ]/u.test(value)) return "tongue";
  if (/^[tdnszθðʃʒkghxj]/u.test(value)) return "teeth";
  return "rest";
}

function phonemeWeight(symbol, viseme) {
  if (viseme === "rest") return 0.35;
  if (viseme === "open" || viseme === "wide" || viseme === "round") return 1.35;
  if (viseme === "closed") return 0.85;
  if (viseme === "fv") return 0.8;
  return 0.65;
}

/**
 * Build deterministic, estimated viseme keyframes from Piper phoneme IDs.
 * Piper's browser runtime exposes phoneme IDs but not forced-alignment timestamps;
 * this distributes phonemes across the measured segment duration and marks the
 * resulting alignment as estimated at the call site.
 */
export function createVisemeKeyframes({ phonemeIds, phonemeIdMap, startSeconds = 0, durationSeconds, fps = 24, startFrame = 1 }) {
  if (!Array.isArray(phonemeIds) || !phonemeIds.length) return [];
  if (phonemeIds.length > 100000 || !phonemeIdMap || typeof phonemeIdMap !== "object" || Array.isArray(phonemeIdMap) ||
      !Number.isFinite(startSeconds) || startSeconds < 0 ||
      !Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isInteger(fps) || fps < 1 || fps > 120 ||
      !Number.isInteger(startFrame) || startFrame < 1) throw new TypeError("Invalid viseme timeline input");
  const reverse = new Map();
  for (const [symbol, ids] of Object.entries(phonemeIdMap)) {
    if (!Array.isArray(ids)) continue;
    for (const id of ids) if (Number.isInteger(id) && !reverse.has(id)) reverse.set(id, symbol);
  }
  const phonemes = phonemeIds.map(id => reverse.get(id) ?? "").filter(symbol => !SILENCE.has(normalizePhoneme(symbol)));
  if (!phonemes.length) return [];
  const visemes = phonemes.map(symbol => phonemeToViseme(symbol));
  const weights = phonemes.map((symbol, index) => phonemeWeight(symbol, visemes[index]));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const events = [];
  let elapsedWeight = 0;
  let previous = null;
  for (let index = 0; index < visemes.length; index += 1) {
    const atSeconds = startSeconds + durationSeconds * elapsedWeight / totalWeight;
    const frame = startFrame + Math.max(0, Math.round(atSeconds * fps));
    const viseme = visemes[index];
    if (viseme !== previous) {
      const last = events.at(-1);
      if (!last || last.frame !== frame) events.push({ frame, viseme });
      else last.viseme = viseme;
    }
    previous = viseme;
    elapsedWeight += weights[index];
  }

  const endFrame = startFrame + Math.max(0, Math.round((startSeconds + durationSeconds) * fps));
  const last = events.at(-1);
  if (last && last.frame < endFrame) events.push({ frame: endFrame, viseme: "rest" });
  if (events.length <= 1000) return events;

  // Sample the complete speech interval, not its first 999 transitions. Keeping
  // both ends guarantees late phonemes and the terminal rest survive the budget.
  const terminalRest = events.at(-1)?.viseme === "rest" ? events.pop() : null;
  const slots = terminalRest ? 999 : 1000;
  const sampled = Array.from({ length: slots }, (_, index) => {
    const sourceIndex = Math.round(index * (events.length - 1) / Math.max(1, slots - 1));
    return events[sourceIndex];
  });
  if (terminalRest) sampled.push(terminalRest);
  return sampled;
}

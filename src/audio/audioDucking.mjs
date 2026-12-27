const MIN_DUCK_DB = -36;
const MAX_DUCK_DB = -3;
const MAX_AUTOMATION_POINTS = 256;

function integerInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(label + " must be an integer from " + min + " to " + max);
  }
  return value;
}

/**
 * Build a deterministic gain-automation lane that lowers a music bus while
 * dialogue clips are active. Voice clips are unioned before attack/release
 * ramps are generated, so overlapping dialogue never pumps the music bus.
 *
 * Automation values are absolute linear track gains, matching the mixer
 * evaluator. Existing manual automation is never silently discarded.
 */
export function buildVoiceDuckingAutomation({
  scene,
  voiceTrackId,
  targetTrackId,
  duckDb = -12,
  attackFrames = 3,
  releaseFrames = 10,
  replaceExisting = false,
}) {
  if (!scene || !Array.isArray(scene.audioTracks)) {
    throw new TypeError("Scene must contain an audioTracks array");
  }
  const audioClips = Array.isArray(scene.audioClips) ? scene.audioClips : [];
  if (typeof voiceTrackId !== "string" || !voiceTrackId || typeof targetTrackId !== "string" || !targetTrackId) {
    throw new TypeError("Voice and target track IDs are required");
  }
  if (voiceTrackId === targetTrackId) throw new Error("Voice and target tracks must be different");
  if (!Number.isFinite(duckDb) || duckDb < MIN_DUCK_DB || duckDb > MAX_DUCK_DB) {
    throw new RangeError("duckDb must be between -36 and -3 dB");
  }
  integerInRange(attackFrames, 1, 120, "attackFrames");
  integerInRange(releaseFrames, 1, 240, "releaseFrames");
  if (typeof replaceExisting !== "boolean") throw new TypeError("replaceExisting must be boolean");
  if (!Number.isInteger(scene.durationFrames) || scene.durationFrames < 1 || scene.durationFrames > 10800) {
    throw new RangeError("Scene duration is invalid");
  }

  const voiceTrack = scene.audioTracks.find(track => track.id === voiceTrackId);
  const targetTrack = scene.audioTracks.find(track => track.id === targetTrackId);
  if (!voiceTrack || !targetTrack) throw new Error("Voice or target audio track does not exist");
  const hasSoloTrack = scene.audioTracks.some(track => track.solo);
  if (voiceTrack.muted || (hasSoloTrack && !voiceTrack.solo)) throw new Error("Voice track is not audible under the current mute/solo routing");
  if (targetTrack.muted || (hasSoloTrack && !targetTrack.solo)) throw new Error("Target track is not audible under the current mute/solo routing");
  const existing = targetTrack.gainAutomation ?? [];
  if (existing.length && !replaceExisting) {
    throw new Error("Target track already has gain automation; set replaceExisting=true to replace the entire lane");
  }

  const intervals = audioClips
    .filter(clip => clip.trackId === voiceTrackId && !clip.muted)
    .map(clip => {
      if (!Number.isSafeInteger(clip.startFrame) || !Number.isSafeInteger(clip.durationFrames) ||
          clip.startFrame < 1 || clip.durationFrames < 1 ||
          !Number.isSafeInteger(clip.startFrame + clip.durationFrames)) {
        throw new Error("Voice track contains an invalid or unsafe audio clip range");
      }
      const start = Math.min(scene.durationFrames, clip.startFrame);
      const end = Math.min(scene.durationFrames, clip.startFrame + clip.durationFrames);
      return { start, end };
    })
    .filter(interval => interval.end > interval.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (!intervals.length) throw new Error("Voice track has no audible clips inside this scene");

  const merged = [];
  for (const interval of intervals) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end) previous.end = Math.max(previous.end, interval.end);
    else merged.push({ ...interval });
  }

  const baseGain = targetTrack.gain ?? 1;
  if (!Number.isFinite(baseGain) || baseGain < 0 || baseGain > 2) throw new Error("Target track gain is invalid");
  const duckGain = baseGain * (10 ** (duckDb / 20));
  const pointsByFrame = new Map();
  const addPoint = (frame, value) => {
    if (frame < 1 || frame > scene.durationFrames) return;
    pointsByFrame.set(frame, { frame, value: Number(value.toFixed(6)) });
  };

  let skippedShortIntervals = 0;
  for (const interval of merged) {
    const span = interval.end - interval.start;
    if (span < 2) {
      skippedShortIntervals += 1;
      continue;
    }
    const attack = Math.min(attackFrames, Math.max(1, Math.floor(span / 2)));
    const release = Math.min(releaseFrames, Math.max(1, span - attack));
    const duckStart = Math.min(interval.end, interval.start + attack);
    const duckEnd = Math.max(duckStart, interval.end - release);
    addPoint(interval.start, baseGain);
    addPoint(duckStart, duckGain);
    addPoint(duckEnd, duckGain);
    addPoint(interval.end, baseGain);
  }

  if (!pointsByFrame.size) throw new Error("Voice clips are too short to create a useful ducking envelope");
  const points = [...pointsByFrame.values()].sort((a, b) => a.frame - b.frame);
  if (points.length > MAX_AUTOMATION_POINTS) {
    throw new Error("Generated ducking exceeds the 256-key automation limit; consolidate dialogue clips first");
  }

  return {
    points,
    intervals: merged,
    voiceClipCount: intervals.length ? audioClips.filter(clip =>
      clip.trackId === voiceTrackId && !clip.muted &&
      Number.isSafeInteger(clip.startFrame) && Number.isSafeInteger(clip.durationFrames) &&
      clip.startFrame >= 1 && clip.durationFrames >= 1 &&
      Number.isSafeInteger(clip.startFrame + clip.durationFrames) &&
      clip.startFrame < scene.durationFrames &&
      clip.startFrame + clip.durationFrames > 1
    ).length : 0,
    mergedSpeechRegions: merged.length,
    skippedShortIntervals,
    baseGain,
    duckGain,
    duckDb,
    attackFrames,
    releaseFrames,
    replacedExistingAutomation: existing.length > 0,
  };
}

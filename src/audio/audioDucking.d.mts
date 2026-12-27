import type { AudioAutomationPoint, AudioClip, AudioTrack } from "../core/types";

export function buildVoiceDuckingAutomation(input: {
  scene: { durationFrames: number; audioTracks?: AudioTrack[]; audioClips?: AudioClip[] };
  voiceTrackId: string;
  targetTrackId: string;
  duckDb?: number;
  attackFrames?: number;
  releaseFrames?: number;
  replaceExisting?: boolean;
}): {
  points: AudioAutomationPoint[];
  intervals: Array<{ start: number; end: number }>;
  voiceClipCount: number;
  mergedSpeechRegions: number;
  skippedShortIntervals: number;
  baseGain: number;
  duckGain: number;
  duckDb: number;
  attackFrames: number;
  releaseFrames: number;
  replacedExistingAutomation: boolean;
};

export type SpeechSegment = { text: string; pauseMs: number };

/**
 * Split speech into bounded, Unicode-normalized phonemizer segments.
 * Sentence and paragraph boundaries receive pauses; optional clause pauses
 * preserve the historical Piper comma/semicolon/colon timing.
 */
export function splitSpeechText(
  input: string,
  maxSegmentLength?: number,
  includeClausePauses?: boolean,
): SpeechSegment[];

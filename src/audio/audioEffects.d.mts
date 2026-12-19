export interface AudioEffectSettings {
  lowDb: number;
  midDb: number;
  highDb: number;
  midHz: number;
  compressorThreshold: number;
  compressorRatio: number;
  delayMs: number;
  delayFeedback: number;
  delayMix: number;
  reverbMix: number;
}

export const AUDIO_EFFECT_DEFAULTS: Readonly<AudioEffectSettings>;

export function normalizeAudioEffects(
  input?: Partial<AudioEffectSettings> | Record<string, unknown>,
): AudioEffectSettings;

export function createAudioTrackEffectChain(
  context: BaseAudioContext,
  destination: AudioNode,
  settings?: Partial<AudioEffectSettings> | Record<string, unknown>,
): GainNode;

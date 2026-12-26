export type Pcm16WavMetadata = {
  bytes: Uint8Array; view: DataView; dataOffset: number; dataBytes: number;
  channels: 1 | 2; sampleRate: number; bitsPerSample: 16; blockAlign: number; durationSeconds: number;
};
export function parsePcm16WavBytes(bytes: Uint8Array): Pcm16WavMetadata;
export function parsePcm16WavBase64(base64: string): Pcm16WavMetadata;

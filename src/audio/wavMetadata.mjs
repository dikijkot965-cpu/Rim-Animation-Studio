/**
 * Return the clip length in project frames for canonical PCM 16-bit WAV data.
 * Duration is based on interleaved channel count, not the raw sample count.
 * @param {string} dataBase64
 * @param {number} fps
 */
export function pcmWavDurationFrames(dataBase64, fps) {
  if (!Number.isFinite(fps) || fps <= 0) throw new RangeError("FPS must be a positive finite number");
  const binary = atob(String(dataBase64 ?? ""));
  if (binary.length < 44) throw new Error("WAV header is incomplete");
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) {
    throw new Error("Audio asset is not a RIFF/WAVE file");
  }
  if (view.getUint32(12, false) !== 0x666d7420 || view.getUint16(20, true) !== 1) {
    throw new Error("Only canonical PCM WAV audio is supported");
  }
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  const dataBytes = view.getUint32(40, true);
  if (![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || bitsPerSample !== 16) {
    throw new Error("WAV must be 16-bit PCM, mono or stereo, 8–96 kHz");
  }
  const bytesPerFrame = channels * (bitsPerSample / 8);
  if (dataBytes % bytesPerFrame !== 0 || dataBytes + 44 > bytes.length) {
    throw new Error("WAV data chunk has an invalid size");
  }
  const durationSeconds = dataBytes / (bytesPerFrame * sampleRate);
  return Math.max(1, Math.ceil(durationSeconds * fps));
}

/**
 * Return the clip length in project frames for canonical PCM 16-bit WAV data.
 * RIFF chunks are scanned instead of assuming the optional metadata-free
 * 44-byte header layout.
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
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd > bytes.length || riffEnd < 44) throw new Error("WAV RIFF length is invalid");
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataBytes = -1;
  let dataEnd = -1;
  for (let offset = 12; offset + 8 <= riffEnd;) {
    const chunkId = view.getUint32(offset, false);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkSize;
    if (chunkEnd > riffEnd) throw new Error("WAV chunk exceeds the RIFF boundary");
    if (chunkId === 0x666d7420) {
      if (chunkSize < 16) throw new Error("WAV format chunk is incomplete");
      format = view.getUint16(chunkStart, true);
      channels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
    } else if (chunkId === 0x64617461) {
      dataBytes = chunkSize;
      dataEnd = chunkEnd;
    }
    offset = chunkEnd + (chunkSize % 2);
  }
  if (format !== 1 || dataBytes < 0 || dataEnd > riffEnd) throw new Error("Only PCM WAV with a data chunk is supported");
  if (![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || bitsPerSample !== 16) {
    throw new Error("WAV must be 16-bit PCM, mono or stereo, 8–96 kHz");
  }
  const bytesPerFrame = channels * (bitsPerSample / 8);
  if (dataBytes % bytesPerFrame !== 0) throw new Error("WAV data chunk has an invalid size");
  const durationSeconds = dataBytes / (bytesPerFrame * sampleRate);
  return Math.max(1, Math.ceil(durationSeconds * fps));
}

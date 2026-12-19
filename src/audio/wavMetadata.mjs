/**
 * Decode the supported PCM WAV subset used by Studio audio assets.
 * RIFF chunks are scanned rather than assuming a fixed 44-byte header.
 * @param {string} dataBase64
 */
function readPcmWav(dataBase64) {
  const binary = atob(String(dataBase64 ?? ""));
  if (binary.length < 12) throw new Error("WAV header is incomplete");
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) {
    throw new Error("Audio asset is not a RIFF/WAVE file");
  }
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd > bytes.length || riffEnd < 12) throw new Error("WAV RIFF length is invalid");
  let format;
  let channels;
  let sampleRate;
  let bitsPerSample;
  let blockAlign;
  let dataOffset = -1;
  let dataBytes = -1;
  for (let offset = 12; offset + 8 <= riffEnd;) {
    const chunkId = view.getUint32(offset, false);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkSize;
    const paddedEnd = chunkEnd + (chunkSize % 2);
    if (chunkEnd > riffEnd || paddedEnd > riffEnd) throw new Error("WAV chunk exceeds the RIFF boundary");
    if (chunkId === 0x666d7420) {
      if (format !== undefined || chunkSize < 16) throw new Error("WAV format chunk is invalid or duplicated");
      format = view.getUint16(chunkStart, true);
      channels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      blockAlign = view.getUint16(chunkStart + 12, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
    } else if (chunkId === 0x64617461) {
      if (dataOffset >= 0) throw new Error("Multiple WAV data chunks are not supported");
      dataOffset = chunkStart;
      dataBytes = chunkSize;
    }
    offset = paddedEnd;
  }
  if (format !== 1 || dataOffset < 0) throw new Error("Only PCM WAV with a data chunk is supported");
  if (![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || bitsPerSample !== 16) {
    throw new Error("WAV must be 16-bit PCM, mono or stereo, 8–96 kHz");
  }
  const expectedBlockAlign = channels * 2;
  if (blockAlign !== expectedBlockAlign || dataBytes % expectedBlockAlign !== 0) {
    throw new Error("WAV data chunk has an invalid block alignment or size");
  }
  return { view, dataOffset, dataBytes, channels, sampleRate, blockAlign };
}

/**
 * Return the clip length in project frames for canonical PCM 16-bit WAV data.
 * @param {string} dataBase64
 * @param {number} fps
 */
export function pcmWavDurationFrames(dataBase64, fps) {
  if (!Number.isFinite(fps) || fps <= 0) throw new RangeError("FPS must be a positive finite number");
  const wav = readPcmWav(dataBase64);
  const durationSeconds = wav.dataBytes / (wav.blockAlign * wav.sampleRate);
  return Math.max(1, Math.ceil(durationSeconds * fps));
}

/**
 * Build a peak waveform without assuming mono audio or a fixed WAV header.
 * Each bucket represents a time interval and includes every channel's peak.
 * @param {string} dataBase64
 * @param {number} [bucketCount]
 * @returns {number[]}
 */
export function pcmWavWaveformPeaks(dataBase64, bucketCount = 72) {
  if (!Number.isInteger(bucketCount) || bucketCount < 1 || bucketCount > 512) {
    throw new RangeError("Waveform bucket count must be an integer from 1 to 512");
  }
  const wav = readPcmWav(dataBase64);
  const frameCount = wav.dataBytes / wav.blockAlign;
  return Array.from({ length: bucketCount }, (_, bucket) => {
    const startFrame = Math.floor(bucket * frameCount / bucketCount);
    const endFrame = Math.max(startFrame + 1, Math.floor((bucket + 1) * frameCount / bucketCount));
    let peak = 0;
    for (let frame = startFrame; frame < Math.min(endFrame, frameCount); frame += 1) {
      for (let channel = 0; channel < wav.channels; channel += 1) {
        const sampleOffset = wav.dataOffset + (frame * wav.channels + channel) * 2;
        peak = Math.max(peak, Math.abs(wav.view.getInt16(sampleOffset, true)) / 32768);
      }
    }
    return peak;
  });
}

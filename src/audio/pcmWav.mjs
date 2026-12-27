const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_WAV_BYTES = 2 * 1024 * 1024;
function fourCC(bytes, offset) { return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]); }
/** Validate PCM16 WAV bytes without assuming a 44-byte header or mono layout. */
export function parsePcm16WavBytes(input) {
  if (!(input instanceof Uint8Array)) throw new TypeError('WAV bytes must be a Uint8Array');
  if (input.byteLength < 44 || input.byteLength > MAX_WAV_BYTES) throw new RangeError('WAV must be between 44 bytes and 2 MiB');
  const bytes = input, view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (fourCC(bytes, 0) !== 'RIFF' || fourCC(bytes, 8) !== 'WAVE') throw new TypeError('Audio payload is not a RIFF/WAVE file');
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd !== bytes.byteLength || riffEnd < 12) throw new TypeError('WAV RIFF length does not match the payload');
  let format = null, data = null, offset = 12;
  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) throw new TypeError('WAV contains a truncated RIFF chunk header');
    const id = fourCC(bytes, offset), size = view.getUint32(offset + 4, true), body = offset + 8, end = body + size;
    if (!Number.isSafeInteger(end) || end > riffEnd) throw new TypeError('WAV contains an invalid RIFF chunk length');
    if (id === 'fmt ') {
      if (format) throw new TypeError('WAV contains duplicate format chunks');
      if (size < 16) throw new TypeError('WAV format chunk is incomplete');
      format = { encoding:view.getUint16(body,true), channels:view.getUint16(body+2,true), sampleRate:view.getUint32(body+4,true), byteRate:view.getUint32(body+8,true), blockAlign:view.getUint16(body+12,true), bitsPerSample:view.getUint16(body+14,true) };
    } else if (id === 'data') {
      if (data) throw new TypeError('WAV contains duplicate data chunks');
      data = { dataOffset:body, dataBytes:size };
    }
    const paddedEnd = end + (size % 2);
    if (paddedEnd > riffEnd) throw new TypeError('WAV is missing required RIFF chunk padding');
    offset = paddedEnd;
  }
  if (offset !== riffEnd || !format || !data) throw new TypeError('WAV must contain one format chunk and one data chunk');
  const { encoding, channels, sampleRate, byteRate, blockAlign, bitsPerSample } = format;
  if (encoding !== 1 || ![1,2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || bitsPerSample !== 16 || blockAlign !== channels*2 || byteRate !== sampleRate*blockAlign || data.dataBytes === 0 || data.dataBytes % blockAlign !== 0) {
    throw new TypeError('Expected PCM16 mono/stereo WAV, 8–96 kHz, with consistent block alignment');
  }
  return { bytes, view, dataOffset:data.dataOffset, dataBytes:data.dataBytes, channels, sampleRate, bitsPerSample, blockAlign, durationSeconds:data.dataBytes/byteRate };
}
/** Decode canonical base64 and apply the same RIFF/PCM validation as byte imports. */
export function parsePcm16WavBase64(base64) {
  if (typeof base64 !== 'string' || !BASE64.test(base64) || base64.length % 4 !== 0) throw new TypeError('WAV payload must be canonical base64');
  let binary;
  try { binary = atob(base64); } catch { throw new TypeError('WAV payload must be canonical base64'); }
  if (binary.length < 44 || binary.length > MAX_WAV_BYTES) throw new RangeError('WAV must be between 44 bytes and 2 MiB');
  if (btoa(binary) !== base64) throw new TypeError('WAV payload must use canonical base64 padding');
  return parsePcm16WavBytes(Uint8Array.from(binary, character => character.charCodeAt(0)));
}

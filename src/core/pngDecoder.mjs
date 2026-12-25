import { Buffer } from 'node:buffer';
import { inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PIXELS = 2_097_152;
const MAX_BYTES = 2_097_152;
const CRC_TABLE = new Uint32Array(256);

for (let index = 0; index < CRC_TABLE.length; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const predictor = a + b - c;
  const distanceA = Math.abs(predictor - a);
  const distanceB = Math.abs(predictor - b);
  const distanceC = Math.abs(predictor - c);
  return distanceA <= distanceB && distanceA <= distanceC ? a : distanceB <= distanceC ? b : c;
}

export function decodePngRgba(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < 45 || bytes.length > MAX_BYTES || !bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('Image asset is not a valid PNG within the 2 MiB compressed limit');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  let headerSeen = false;
  let palette = null;
  let transparency = null;
  let imageDataStarted = false;
  let imageDataEnded = false;
  let endSeen = false;
  const idat = [];

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > MAX_BYTES || offset + 12 + length > bytes.length) {
      throw new Error('PNG chunk exceeds the asset boundary');
    }

    const typeBytes = bytes.subarray(offset + 4, offset + 8);
    const type = typeBytes.toString('ascii');
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const storedCrc = bytes.readUInt32BE(offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== storedCrc) {
      throw new Error('PNG chunk CRC validation failed: ' + type);
    }

    if (!headerSeen && type !== 'IHDR') throw new Error('PNG IHDR must be the first chunk');
    if (imageDataStarted && type !== 'IDAT') imageDataEnded = true;
    if (imageDataEnded && type === 'IDAT') throw new Error('PNG IDAT chunks must be consecutive');

    if (type === 'IHDR') {
      if (headerSeen || length !== 13) throw new Error('PNG must contain one valid IHDR chunk');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      if (!width || !height || width * height > MAX_PIXELS) {
        throw new Error('PNG dimensions exceed the 2,097,152-pixel decode budget');
      }
      if (bitDepth !== 8 || ![2, 3, 6].includes(colorType) || data[10] !== 0 || data[11] !== 0 || interlace !== 0) {
        throw new Error('PNG must be 8-bit RGB, RGBA or indexed, non-interlaced');
      }
      headerSeen = true;
    } else if (type === 'PLTE') {
      if (imageDataStarted || palette || !length || length > 768 || length % 3 || transparency) {
        throw new Error('PNG palette is invalid or out of order');
      }
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      if (imageDataStarted || transparency || colorType === 6) {
        throw new Error('PNG transparency table is invalid or out of order');
      }
      if (colorType === 2 && (length !== 6 || data[0] !== 0 || data[2] !== 0 || data[4] !== 0)) throw new Error('Truecolor PNG transparency key must contain valid 8-bit samples');
      if (colorType === 3 && (!palette || !length || length > palette.length / 3)) {
        throw new Error('Indexed PNG transparency table is invalid');
      }
      transparency = Buffer.from(data);
    } else if (type === 'IDAT') {
      if (!headerSeen || endSeen) throw new Error('PNG IDAT ordering is invalid');
      if (colorType === 3 && !palette) throw new Error('Indexed PNG is missing its palette');
      imageDataStarted = true;
      idat.push(data);
    } else if (type === 'IEND') {
      if (length !== 0 || !imageDataStarted) throw new Error('PNG IEND chunk is invalid');
      endSeen = true;
      offset += length + 12;
      break;
    } else if ((typeBytes[0] & 0x20) === 0) {
      throw new Error('PNG contains an unsupported critical chunk: ' + type);
    }

    offset += length + 12;
  }

  if (!headerSeen || !endSeen || !idat.length || offset !== bytes.length) {
    throw new Error('PNG is missing required chunks or contains trailing data');
  }
  if (colorType === 3 && !palette) throw new Error('Indexed PNG is missing its palette');

  const compressed = Buffer.concat(idat);
  if (!compressed.length || compressed.length > MAX_BYTES) {
    throw new Error('PNG compressed payload exceeds the decode limit');
  }

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * channels;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(compressed, { maxOutputLength: expected });
  } catch {
    throw new Error('PNG compressed pixel stream is invalid or exceeds its decoded size');
  }
  if (raw.length !== expected) throw new Error('PNG decoded byte count does not match its dimensions');

  const scan = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const source = y * (stride + 1) + 1;
    const target = y * stride;
    if (filter > 4) throw new Error('PNG uses an unsupported scanline filter');
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x];
      const left = x >= channels ? scan[target + x - channels] : 0;
      const up = y ? scan[target + x - stride] : 0;
      const upperLeft = y && x >= channels ? scan[target + x - stride - channels] : 0;
      const predictor = filter === 1 ? left
        : filter === 2 ? up
          : filter === 3 ? Math.floor((left + up) / 2)
            : filter === 4 ? paeth(left, up, upperLeft) : 0;
      scan[target + x] = (value + predictor) & 0xff;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(scan);
  } else if (colorType === 2) {
    const transparentRgb = transparency
      ? [transparency.readUInt16BE(0), transparency.readUInt16BE(2), transparency.readUInt16BE(4)]
      : null;
    for (let source = 0, target = 0; source < scan.length; source += 3, target += 4) {
      const red = scan[source], green = scan[source + 1], blue = scan[source + 2];
      rgba[target] = red;
      rgba[target + 1] = green;
      rgba[target + 2] = blue;
      rgba[target + 3] = transparentRgb && red === transparentRgb[0] && green === transparentRgb[1] && blue === transparentRgb[2] ? 0 : 255;
    }
  } else {
    const entries = palette.length / 3;
    for (let source = 0, target = 0; source < scan.length; source += 1, target += 4) {
      const index = scan[source];
      if (index >= entries) throw new Error('PNG pixel references a missing palette entry');
      rgba[target] = palette[index * 3];
      rgba[target + 1] = palette[index * 3 + 1];
      rgba[target + 2] = palette[index * 3 + 2];
      rgba[target + 3] = transparency?.[index] ?? 255;
    }
  }

  return { width, height, rgba };
}

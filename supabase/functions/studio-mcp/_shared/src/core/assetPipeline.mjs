import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { Buffer } from 'node:buffer';

export const MAX_ASSET_BYTES = 2 * 1024 * 1024;
export const MAX_PROJECT_ASSETS = 100;
export const ASSET_MIME_TYPES = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
});
export const ASSET_CATEGORIES = Object.freeze(['character-reference','background','prop','texture','effect','audio','storyboard','other']);

function matchesMime(bytes, mimeType) {
  const starts = (...values) => values.every((value, index) => bytes[index] === value);
  if (mimeType === 'image/png') return starts(0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a);
  if (mimeType === 'image/jpeg') return starts(0xff,0xd8,0xff);
  if (mimeType === 'image/gif') return bytes.length >= 6 && /^GIF8[79]a$/.test(Buffer.from(bytes.subarray(0,6)).toString('ascii'));
  if (mimeType === 'image/webp') return bytes.length >= 12 && Buffer.from(bytes.subarray(0,4)).toString('ascii') === 'RIFF' && Buffer.from(bytes.subarray(8,12)).toString('ascii') === 'WEBP';
  if (mimeType === 'audio/wav') return bytes.length >= 12 && Buffer.from(bytes.subarray(0,4)).toString('ascii') === 'RIFF' && Buffer.from(bytes.subarray(8,12)).toString('ascii') === 'WAVE';
  if (mimeType === 'audio/ogg') return starts(0x4f,0x67,0x67,0x53);
  if (mimeType === 'audio/mpeg') return starts(0x49,0x44,0x33) || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
  return false;
}

export function buildAssetRecord(input, id, now = new Date().toISOString()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Asset input must be an object');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 120) throw new RangeError('Asset name must contain 1 to 120 characters');
  if (!ASSET_CATEGORIES.includes(input.category)) throw new TypeError('Unsupported asset category');
  if (!Object.hasOwn(ASSET_MIME_TYPES, input.mimeType)) throw new TypeError('Unsupported asset MIME type');
  if (typeof input.dataBase64 !== 'string' || input.dataBase64.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.dataBase64)) throw new TypeError('Asset data must be canonical base64 within the 2 MiB limit');
  const bytes = Buffer.from(input.dataBase64, 'base64');
  if (!bytes.length || bytes.length > MAX_ASSET_BYTES || bytes.toString('base64') !== input.dataBase64) throw new RangeError('Asset payload is empty, oversized or non-canonical');
  if (!matchesMime(bytes, input.mimeType)) throw new TypeError('Asset bytes do not match the declared MIME type');
  const tags = input.tags ?? [];
  if (!Array.isArray(tags) || tags.length > 32 || tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 40) || new Set(tags.map(tag => tag.trim().toLowerCase())).size !== tags.length) throw new TypeError('Asset tags must be up to 32 unique non-empty strings of at most 40 characters');
  const description = input.description ?? '';
  if (typeof description !== 'string' || description.length > 2000) throw new RangeError('Asset description exceeds 2,000 characters');
  return { id, name, category: input.category, mimeType: input.mimeType, extension: ASSET_MIME_TYPES[input.mimeType], bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), dataBase64: input.dataBase64, description, tags: tags.map(tag => tag.trim()), createdAt: now };
}

export function verifyAssetRecord(asset) {
  if (!asset || typeof asset !== 'object' || typeof asset.dataBase64 !== 'string') throw new TypeError('Invalid asset record');
  const bytes = Buffer.from(asset.dataBase64, 'base64');
  if (!bytes.length || bytes.length !== asset.bytes || bytes.toString('base64') !== asset.dataBase64) throw new Error('Asset byte length or base64 encoding does not match its manifest');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== asset.sha256) throw new Error('Asset SHA-256 integrity check failed');
  if (!Object.hasOwn(ASSET_MIME_TYPES, asset.mimeType) || ASSET_MIME_TYPES[asset.mimeType] !== asset.extension || !matchesMime(bytes, asset.mimeType)) throw new Error('Asset MIME type, extension or binary signature does not match');
  return { bytes: bytes.length, sha256, mimeType: asset.mimeType };
}

export function publicAssetMetadata(asset) {
  const { dataBase64, ...metadata } = asset;
  return metadata;
}

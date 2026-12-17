import { createHash } from 'node:crypto';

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

export function buildAssetRecord(input, id, now = new Date().toISOString()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Asset input must be an object');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 120) throw new RangeError('Asset name must contain 1 to 120 characters');
  if (!ASSET_CATEGORIES.includes(input.category)) throw new TypeError('Unsupported asset category');
  if (!Object.hasOwn(ASSET_MIME_TYPES, input.mimeType)) throw new TypeError('Unsupported asset MIME type');
  if (typeof input.dataBase64 !== 'string' || input.dataBase64.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.dataBase64)) throw new TypeError('Asset data must be canonical base64 within the 2 MiB limit');
  const bytes = Buffer.from(input.dataBase64, 'base64');
  if (!bytes.length || bytes.length > MAX_ASSET_BYTES || bytes.toString('base64') !== input.dataBase64) throw new RangeError('Asset payload is empty, oversized or non-canonical');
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
  if (!Object.hasOwn(ASSET_MIME_TYPES, asset.mimeType) || ASSET_MIME_TYPES[asset.mimeType] !== asset.extension) throw new Error('Asset MIME type and extension do not match');
  return { bytes: bytes.length, sha256, mimeType: asset.mimeType };
}

export function publicAssetMetadata(asset) {
  const { dataBase64, ...metadata } = asset;
  return metadata;
}

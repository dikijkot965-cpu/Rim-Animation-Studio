async function sha256(value) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto SHA-256 is required');
  const digest = await subtle.digest('SHA-256', value);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
function safePath(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) throw new TypeError('Backup asset path must be a normalized relative path');
  return path;
}
export async function createBackupManifest({ projectName, projectBytes, assets = [], createdAt = new Date().toISOString() }) {
  if (typeof projectName !== 'string' || !projectName.endsWith('.rimanim') || !(projectBytes instanceof Uint8Array)) throw new TypeError('A .rimanim project name and project bytes are required');
  const entries = await Promise.all(assets.map(async asset => {
    if (!(asset.bytes instanceof Uint8Array)) throw new TypeError('Every backup asset must contain Uint8Array bytes');
    return { path: safePath(asset.path), bytes: asset.bytes.byteLength, sha256: await sha256(asset.bytes) };
  }));
  entries.sort((a,b)=>a.path.localeCompare(b.path));
  if (new Set(entries.map(x=>x.path)).size !== entries.length) throw new TypeError('Backup asset paths must be unique');
  return { format: 'rim-backup-manifest', version: 1, createdAt, project: { name: projectName, bytes: projectBytes.byteLength, sha256: await sha256(projectBytes) }, assets: entries };
}
export async function verifyBackupManifest(manifest, payload) {
  if (!manifest || manifest.format !== 'rim-backup-manifest' || manifest.version !== 1 || !payload || !(payload.projectBytes instanceof Uint8Array) || !Array.isArray(payload.assets)) throw new TypeError('Unsupported or malformed backup manifest');
  const errors = [];
  if (manifest.project.bytes !== payload.projectBytes.byteLength || manifest.project.sha256 !== await sha256(payload.projectBytes)) errors.push('project checksum mismatch');
  const byPath = new Map(payload.assets.map(asset => [safePath(asset.path), asset.bytes]));
  for (const entry of manifest.assets) {
    const bytes = byPath.get(entry.path);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== entry.bytes || await sha256(bytes) !== entry.sha256) errors.push('asset checksum mismatch: ' + entry.path);
  }
  for (const path of byPath.keys()) if (!manifest.assets.some(entry => entry.path === path)) errors.push('unlisted asset: ' + path);
  return { valid: errors.length === 0, errors, verifiedAssets: manifest.assets.length };
}

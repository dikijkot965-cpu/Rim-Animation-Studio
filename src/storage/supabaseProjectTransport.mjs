function safeName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.rimanim$/.test(name) || name.includes('..')) throw new TypeError('Invalid project filename');
  return name;
}
function encodeObjectPath(path) { return path.split('/').map(encodeURIComponent).join('/'); }
const MAX_CLOUD_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_CLOUD_ASSET_TOTAL_BYTES = 256 * 1024 * 1024;
const ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
async function sha256(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}
function hasUnsafeAssetName(name) {
  return name.includes('/') || name.includes('\\') || [...name].some(character => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}
function safeAsset(asset) {
  if (!asset || typeof asset !== 'object') throw new TypeError('Cloud asset must be an object');
  if (typeof asset.id !== 'string' || !ASSET_ID.test(asset.id) || asset.id.includes('..')) throw new TypeError('Cloud asset ID is invalid');
  if (typeof asset.name !== 'string' || !asset.name.trim() || asset.name.length > 255 || hasUnsafeAssetName(asset.name)) throw new TypeError('Cloud asset filename is invalid');
  if (typeof asset.type !== 'string' || !asset.type || asset.type.length > 160) throw new TypeError('Cloud asset MIME type is invalid');
  if (!(asset.bytes instanceof Uint8Array) || asset.bytes.byteLength < 1 || asset.bytes.byteLength > MAX_CLOUD_ASSET_BYTES) throw new TypeError('Cloud asset bytes must be a non-empty Uint8Array no larger than 64 MiB');
  return asset;
}

export function createSupabaseProjectTransport({ supabaseUrl, anonKey, accessToken, userId, bucket = 'rim-projects', artifactBucket = 'rim-render-artifacts', fetchImpl = fetch }) {
  if (typeof supabaseUrl !== 'string' || !/^https:\/\//.test(supabaseUrl)) throw new TypeError('Supabase URL must use HTTPS');
  if (typeof anonKey !== 'string' || anonKey.length < 20) throw new TypeError('Supabase anon key is required');
  if (typeof accessToken !== 'string' || accessToken.length < 20) throw new TypeError('A current Supabase user access token is required');
  if (typeof userId !== 'string' || !/^[0-9a-f-]{36}$/i.test(userId)) throw new TypeError('Authenticated Supabase user ID is required');
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(bucket) || typeof artifactBucket !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(artifactBucket)) throw new TypeError('Invalid private storage bucket name');
  const base = supabaseUrl.replace(/\/$/, '');
  const authHeaders = extra => ({ apikey: anonKey, authorization: 'Bearer ' + accessToken, ...extra });
  async function request(path, init = {}) {
    const response = await fetchImpl(base + path, { ...init, headers: authHeaders(init.headers ?? {}) });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const error = new Error('Supabase project storage request failed with HTTP ' + response.status + (detail ? ': ' + detail.slice(0,300) : '')); error.status = response.status;
      if (/revision conflict|stale revision/i.test(detail)) error.code = 'REVISION_CONFLICT';
      throw error;
    }
    return response;
  }
  async function uploadImmutable(targetBucket, path, bytes, contentType) {
    const encoded = encodeObjectPath(path);
    try { await request('/storage/v1/object/' + encodeURIComponent(targetBucket) + '/' + encoded, { method:'POST', headers:{'content-type':contentType,'x-upsert':'false'}, body:bytes }); return; }
    catch (uploadError) {
      try {
        const existing = await request('/storage/v1/object/authenticated/' + encodeURIComponent(targetBucket) + '/' + encoded, { method:'GET' });
        const stored = new Uint8Array(await existing.arrayBuffer());
        if (stored.byteLength === bytes.byteLength && stored.every((value,index)=>value===bytes[index])) return;
      } catch { /* Preserve the original upload failure if the object is absent or unreadable. */ }
      throw uploadError;
    }
  }
  async function currentRevision(name) {
    safeName(name);
    const response = await request('/rest/v1/rim_project_heads?select=revision_id&name=eq.' + encodeURIComponent(name) + '&limit=1');
    const rows = await response.json();
    return Array.isArray(rows) && rows[0]?.revision_id ? { revision: rows[0].revision_id } : null;
  }
  return {
    getRevision: currentRevision,
    async uploadRenderFrame({ projectId, sceneId, renderId, frameNumber, bytes, width, height }) {
      const segment = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(value) && !value.includes('..');
      if (!segment(projectId) || !segment(sceneId) || !segment(renderId) || !Number.isInteger(frameNumber) || frameNumber < 1 || frameNumber > 10800) throw new TypeError('Invalid render frame identity');
      if (!(bytes instanceof Uint8Array) || bytes.byteLength < 24 || bytes.byteLength > 12 * 1024 * 1024 || !Number.isInteger(width) || width < 1 || width > 3840 || !Number.isInteger(height) || height < 1 || height > 2160) throw new TypeError('Invalid render frame bytes or dimensions');
      const header = bytes;
      if (header[0]!==137 || header[1]!==80 || header[2]!==78 || header[3]!==71 || header[4]!==13 || header[5]!==10 || header[6]!==26 || header[7]!==10 || header[16]*16777216+header[17]*65536+header[18]*256+header[19]!==width || header[20]*16777216+header[21]*65536+header[22]*256+header[23]!==height) throw new TypeError('PNG frame header does not match the supplied dimensions');
      const path=userId+'/'+projectId+'/'+sceneId+'/'+renderId+'/frame-'+String(frameNumber).padStart(6,'0')+'.png';
      await uploadImmutable(artifactBucket,path,bytes,'image/png');
      return {bucket:artifactBucket,path,bytes:bytes.byteLength};
    },
    async putProject({ name, bytes, sha256: projectSha256, expectedRevision, assets = [] }) {
      safeName(name);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 64 * 1024 * 1024 || !/^[0-9a-f]{64}$/.test(projectSha256)) throw new TypeError('Invalid project bytes or SHA-256');
      if (!Array.isArray(assets) || assets.length > 1000) throw new TypeError('Cloud project assets must be an array of at most 1000 items');
      const seen = new Set();
      let totalAssetBytes = 0;
      const manifestAssets = [];
      for (const raw of assets) {
        const asset = safeAsset(raw);
        if (seen.has(asset.id)) throw new TypeError('Cloud asset IDs must be unique');
        seen.add(asset.id);
        totalAssetBytes += asset.bytes.byteLength;
        if (totalAssetBytes > MAX_CLOUD_ASSET_TOTAL_BYTES) throw new TypeError('Cloud project assets exceed the 256 MiB transfer limit');
        const assetSha256 = await sha256(asset.bytes);
        const path = userId + '/' + name + '/' + projectSha256 + '/assets/' + asset.id;
        await uploadImmutable(artifactBucket, path, asset.bytes, asset.type);
        manifestAssets.push({ id: asset.id, name: asset.name, type: asset.type, bytes: asset.bytes.byteLength, sha256: assetSha256, path });
      }
      const manifest = { format: 'rim-cloud-assets', version: 1, projectSha256, assets: manifestAssets };
      const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
      const manifestPath = userId + '/' + name + '/' + projectSha256 + '/assets-manifest.json';
      await uploadImmutable(artifactBucket, manifestPath, manifestBytes, 'application/json');
      const storagePath = userId + '/' + name + '/' + projectSha256;
      await uploadImmutable(bucket, storagePath, bytes, 'application/octet-stream');
      const response = await request('/rest/v1/rpc/rim_commit_project_revision', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ p_name: name, p_sha256: projectSha256, p_bytes: bytes.byteLength, p_storage_path: storagePath, p_expected_revision: expectedRevision }),
      });
      const value = await response.json();
      const revision = Array.isArray(value) ? value[0] : value;
      if (typeof revision !== 'string') throw new Error('Supabase did not return the committed project revision ID');
      return { revision, sha256: projectSha256 };
    },
    async listProjectRevisions(name, limit = 50) {
      safeName(name);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Revision history limit must be 1..100');
      const response = await request('/rest/v1/rim_project_revisions?select=id,sha256,bytes,created_at&name=eq.' + encodeURIComponent(name) + '&order=created_at.desc&limit=' + limit);
      return await response.json();
    },
    async getProjectRevision(name, revisionId) {
      safeName(name);
      if (typeof revisionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(revisionId)) throw new TypeError('Invalid project revision ID');
      const metadataResponse = await request('/rest/v1/rim_project_revisions?select=id,sha256,bytes,storage_path&id=eq.' + encodeURIComponent(revisionId) + '&name=eq.' + encodeURIComponent(name) + '&limit=1');
      const rows = await metadataResponse.json();
      const metadata = Array.isArray(rows) ? rows[0] : null;
      if (!metadata) return null;
      if (!Number.isSafeInteger(metadata.bytes) || metadata.bytes < 1 || metadata.bytes > 64 * 1024 * 1024
        || typeof metadata.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(metadata.sha256)
        || typeof metadata.storage_path !== 'string') throw new Error('Cloud project revision metadata is missing, malformed or exceeds the 64 MiB limit');
      const expectedStoragePath = userId + '/' + name + '/' + metadata.sha256;
      if (metadata.storage_path !== expectedStoragePath) throw new Error('Cloud project storage path does not match the authenticated user, project and revision');
      const fileResponse = await request('/storage/v1/object/authenticated/' + encodeURIComponent(bucket) + '/' + encodeObjectPath(metadata.storage_path), { method: 'GET' });
      const bytes = new Uint8Array(await fileResponse.arrayBuffer());
      if (bytes.byteLength !== metadata.bytes || await sha256(bytes) !== metadata.sha256) throw new Error('Cloud project bytes do not match revision integrity metadata');
      const manifestPath = userId + '/' + name + '/' + metadata.sha256 + '/assets-manifest.json';
      let assets = [];
      let manifestBytes = null;
      try {
        const manifestResponse = await request('/storage/v1/object/authenticated/' + encodeURIComponent(artifactBucket) + '/' + encodeObjectPath(manifestPath), { method: 'GET' });
        manifestBytes = new Uint8Array(await manifestResponse.arrayBuffer());
      } catch (error) {
        // Only a missing manifest is a supported legacy revision. Missing files
        // listed by an existing manifest must fail the restore, never go partial.
        if (error?.status !== 404) throw error;
      }
      if (manifestBytes) {
        if (manifestBytes.byteLength > 2 * 1024 * 1024) throw new Error('Cloud asset manifest exceeds 2 MiB');
        const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
        if (!manifest || manifest.format !== 'rim-cloud-assets' || manifest.version !== 1 || manifest.projectSha256 !== metadata.sha256 || !Array.isArray(manifest.assets) || manifest.assets.length > 1000) throw new Error('Cloud asset manifest is malformed or belongs to another project revision');
        let totalAssetBytes = 0;
        const seen = new Set();
        for (const entry of manifest.assets) {
          if (!entry || typeof entry.id !== 'string' || !ASSET_ID.test(entry.id) || String(entry.id).includes('..') || seen.has(entry.id)
            || typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 255 || hasUnsafeAssetName(entry.name)
            || typeof entry.type !== 'string' || !entry.type || entry.type.length > 160
            || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > MAX_CLOUD_ASSET_BYTES
            || !/^[0-9a-f]{64}$/.test(entry.sha256 ?? '')
            || entry.path !== userId + '/' + name + '/' + metadata.sha256 + '/assets/' + entry.id) throw new Error('Cloud asset manifest contains invalid or unowned metadata');
          seen.add(entry.id); totalAssetBytes += entry.bytes;
          if (totalAssetBytes > MAX_CLOUD_ASSET_TOTAL_BYTES) throw new Error('Cloud assets exceed the 256 MiB restore limit');
          const assetResponse = await request('/storage/v1/object/authenticated/' + encodeURIComponent(artifactBucket) + '/' + encodeObjectPath(entry.path), { method: 'GET' });
          const assetBytes = new Uint8Array(await assetResponse.arrayBuffer());
          if (assetBytes.byteLength !== entry.bytes || await sha256(assetBytes) !== entry.sha256) throw new Error('Cloud asset failed integrity verification: ' + entry.name);
          assets.push({ id: entry.id, name: entry.name, type: entry.type, bytes: assetBytes });
        }
      }
      return { bytes, revision: metadata.id, sha256: metadata.sha256, assets };
    },
    async getProject(name) {
      safeName(name);
      const head = await currentRevision(name);
      if (!head) return null;
      return await this.getProjectRevision(name, head.revision);
    }
  };
}

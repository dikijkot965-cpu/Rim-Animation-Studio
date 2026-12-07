function safeName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.rimanim$/.test(name) || name.includes('..')) throw new TypeError('Invalid project filename');
  return name;
}
function encodeObjectPath(path) { return path.split('/').map(encodeURIComponent).join('/'); }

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
      const error = new Error('Supabase project storage request failed with HTTP ' + response.status + (detail ? ': ' + detail.slice(0,300) : ''));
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
    async putProject({ name, bytes, sha256, expectedRevision }) {
      safeName(name);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 64 * 1024 * 1024 || !/^[0-9a-f]{64}$/.test(sha256)) throw new TypeError('Invalid project bytes or SHA-256');
      const storagePath = userId + '/' + name + '/' + sha256;
      await uploadImmutable(bucket,storagePath,bytes,'application/octet-stream');
      const response = await request('/rest/v1/rpc/rim_commit_project_revision', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ p_name: name, p_sha256: sha256, p_bytes: bytes.byteLength, p_storage_path: storagePath, p_expected_revision: expectedRevision }),
      });
      const value = await response.json();
      const revision = Array.isArray(value) ? value[0] : value;
      if (typeof revision !== 'string') throw new Error('Supabase did not return the committed project revision ID');
      return { revision, sha256 };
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
      if (!Number.isSafeInteger(metadata.bytes) || typeof metadata.sha256 !== 'string' || typeof metadata.storage_path !== 'string') throw new Error('Cloud project revision metadata is missing or malformed');
      if (!metadata.storage_path.startsWith(userId + '/') || metadata.storage_path.split('/').length !== 3) throw new Error('Cloud project storage path is outside the authenticated user namespace');
      const fileResponse = await request('/storage/v1/object/authenticated/' + encodeURIComponent(bucket) + '/' + encodeObjectPath(metadata.storage_path), { method: 'GET' });
      const bytes = new Uint8Array(await fileResponse.arrayBuffer());
      if (bytes.byteLength !== metadata.bytes) throw new Error('Cloud project byte length does not match its revision metadata');
      return { bytes, revision: metadata.id, sha256: metadata.sha256 };
    },
    async getProject(name) {
      safeName(name);
      const head = await currentRevision(name);
      if (!head) return null;
      return await this.getProjectRevision(name, head.revision);
    }
  };
}

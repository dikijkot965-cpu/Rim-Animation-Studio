async function digest(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto SHA-256 is required');
  const value = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(value)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
function validateName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.rimanim$/.test(name) || name.includes('..')) throw new TypeError('Invalid project filename');
  return name;
}
/** Transport is injected and must enforce authenticated ownership and atomic revision checks. */
export function createCloudProjectSync({ transport, now = () => new Date().toISOString() }) {
  if (!transport || typeof transport.getRevision !== 'function' || typeof transport.putProject !== 'function' || typeof transport.getProject !== 'function') throw new TypeError('Cloud sync transport must implement getRevision, putProject and getProject');
  const push = async (name, projectBytes, expectedRemoteRevision = null, assets = []) => {
      validateName(name);
      if (!(projectBytes instanceof Uint8Array) || projectBytes.byteLength > 64 * 1024 * 1024) throw new TypeError('Project bytes are invalid or exceed 64 MiB');
      const current = await transport.getRevision(name);
      if ((current?.revision ?? null) !== expectedRemoteRevision) return { status: 'conflict', localSha256: await digest(projectBytes), remoteRevision: current?.revision ?? null };
      const sha256 = await digest(projectBytes);
      let result;
      try { result = await transport.putProject({ name, bytes: projectBytes, sha256, expectedRevision: expectedRemoteRevision, updatedAt: now(), assets }); }
      catch (error) {
        if (error?.code === 'REVISION_CONFLICT') return { status: 'conflict', localSha256: sha256, remoteRevision: (await transport.getRevision(name))?.revision ?? null };
        throw error;
      }
      if (result?.sha256 !== sha256 || typeof result.revision !== 'string') throw new Error('Cloud transport did not confirm the uploaded checksum and revision');
      return { status: 'synced', revision: result.revision, sha256 };
  };
  const pull = async (name, expectedLocalSha256 = null) => {
      validateName(name);
      const remote = await transport.getProject(name);
      if (!remote || !(remote.bytes instanceof Uint8Array) || typeof remote.revision !== 'string' || await digest(remote.bytes) !== remote.sha256) throw new Error('Remote project is missing or failed checksum verification');
      if (expectedLocalSha256 && expectedLocalSha256 !== remote.sha256) return { status: 'conflict', remoteRevision: remote.revision, remoteSha256: remote.sha256 };
      return { status: 'downloaded', revision: remote.revision, sha256: remote.sha256, bytes: remote.bytes, assets: Array.isArray(remote.assets) ? remote.assets : [] };
  };
  const restore = async (name, revisionId, expectedRemoteRevision) => {
    validateName(name);
    if (expectedRemoteRevision === undefined) throw new TypeError('Restoring a historical revision requires the expected current remote revision');
    if (typeof transport.getProjectRevision !== 'function') throw new Error('Cloud transport does not support historical revision restore');
    const saved = await transport.getProjectRevision(name, revisionId);
    if (!saved || !(saved.bytes instanceof Uint8Array) || await digest(saved.bytes) !== saved.sha256) throw new Error('Historical project revision is missing or failed checksum verification');
    return push(name, saved.bytes, expectedRemoteRevision, saved.assets ?? []);
  };
  return { push, pull, restore };
}

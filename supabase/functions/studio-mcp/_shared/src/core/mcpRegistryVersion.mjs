/**
 * Stable, non-cryptographic fingerprint for the MCP tool contract.
 * It changes when a tool name, description or input schema changes, so clients
 * can detect a registry update after reconnecting.
 */
export function getMcpRegistryVersion(tools, baseVersion = '1.0.0') {
  if (!Array.isArray(tools) || typeof baseVersion !== 'string' || !baseVersion.trim()) {
    throw new TypeError('A tool registry and non-empty base version are required');
  }
  const contract = JSON.stringify(tools.map(tool => ({
    name: tool?.name,
    description: tool?.description,
    inputSchema: tool?.inputSchema,
  })));
  let hash = 0x811c9dc5;
  for (let index = 0; index < contract.length; index += 1) {
    hash ^= contract.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return baseVersion + '+' + (hash >>> 0).toString(16).padStart(8, '0');
}

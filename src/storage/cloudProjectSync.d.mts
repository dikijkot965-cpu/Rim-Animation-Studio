export interface CloudSyncTransport {
  getRevision(name: string): Promise<{ revision: string } | null>;
  putProject(input: { name: string; bytes: Uint8Array; sha256: string; expectedRevision: string | null; updatedAt: string }): Promise<{ revision: string; sha256: string }>;
  getProject(name: string): Promise<{ bytes: Uint8Array; revision: string; sha256: string } | null>;
}
export function createCloudProjectSync(options: { transport: CloudSyncTransport; now?: () => string }): {
  push(name: string, projectBytes: Uint8Array, expectedRemoteRevision?: string | null): Promise<Record<string, unknown>>;
  pull(name: string, expectedLocalSha256?: string | null): Promise<Record<string, unknown>>;
};

export interface CloudAsset { id: string; name: string; type: string; bytes: Uint8Array }
export interface CloudProjectRevision { bytes: Uint8Array; revision: string; sha256: string; assets?: CloudAsset[] }
export interface CloudSyncTransport {
  getRevision(name: string): Promise<{ revision: string } | null>;
  putProject(input: { name: string; bytes: Uint8Array; sha256: string; expectedRevision: string | null; updatedAt: string; assets?: CloudAsset[] }): Promise<{ revision: string; sha256: string }>;
  getProject(name: string): Promise<CloudProjectRevision | null>;
  getProjectRevision?(name: string, revisionId: string): Promise<CloudProjectRevision | null>;
  listProjectRevisions?(name: string, limit?: number): Promise<Array<{ id: string; sha256: string; bytes: number; created_at: string }>>;
}
export type CloudPushResult =
  | { status: 'synced'; revision: string; sha256: string }
  | { status: 'conflict'; localSha256: string; remoteRevision: string | null };
export type CloudPullResult =
  | { status: 'downloaded'; revision: string; sha256: string; bytes: Uint8Array; assets: CloudAsset[] }
  | { status: 'conflict'; remoteRevision: string; remoteSha256: string };
export function createCloudProjectSync(options: { transport: CloudSyncTransport; now?: () => string }): {
  push(name: string, projectBytes: Uint8Array, expectedRemoteRevision?: string | null, assets?: CloudAsset[]): Promise<CloudPushResult>;
  pull(name: string, expectedLocalSha256?: string | null): Promise<CloudPullResult>;
  restore(name: string, revisionId: string, expectedRemoteRevision: string | null): Promise<CloudPushResult>;
};

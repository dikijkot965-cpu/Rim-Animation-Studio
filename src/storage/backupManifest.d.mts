export interface BackupAsset { path: string; bytes: Uint8Array }
export function createBackupManifest(input: { projectName: string; projectBytes: Uint8Array; assets?: BackupAsset[]; createdAt?: string }): Promise<{ format: 'rim-backup-manifest'; version: 1; createdAt: string; project: { name: string; bytes: number; sha256: string }; assets: Array<{ path: string; bytes: number; sha256: string }> }>;
export function verifyBackupManifest(manifest: unknown, payload: { projectBytes: Uint8Array; assets: BackupAsset[] }): Promise<{ valid: boolean; errors: string[]; verifiedAssets: number }>;

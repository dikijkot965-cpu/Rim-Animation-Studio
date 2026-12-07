export function createSupabaseProjectTransport(options: { supabaseUrl: string; anonKey: string; accessToken: string; userId: string; bucket?: string; artifactBucket?: string; fetchImpl?: typeof fetch }): import('./cloudProjectSync.mjs').CloudSyncTransport & {
  uploadRenderFrame(input: { projectId: string; sceneId: string; renderId: string; frameNumber: number; bytes: Uint8Array; width: number; height: number }): Promise<{ bucket: string; path: string; bytes: number }>;
  listProjectRevisions(name: string, limit?: number): Promise<Array<{ id: string; sha256: string; bytes: number; created_at: string }>>;
  getProjectRevision(name: string, revisionId: string): Promise<{ bytes: Uint8Array; revision: string; sha256: string } | null>;
};

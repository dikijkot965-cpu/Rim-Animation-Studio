export type StudioRenderJob = {
  id: string;
  project_id: string;
  scene_id: string;
  status: 'queued' | 'leased' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  priority: number;
  attempts: number;
  max_attempts: number;
  progress: number;
  result: Record<string, unknown> | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};
export function createStudioRenderTransport(options: {
  supabaseUrl: string;
  anonKey: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): {
  userId: string;
  enqueue(input: {
    projectId: string;
    sceneId: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
    priority?: number;
    maxAttempts?: number;
    signal?: AbortSignal;
  }): Promise<{ job: StudioRenderJob; idempotent: boolean }>;
  removeSourceFrames(input: {
    projectId: string;
    sceneId: string;
    prefix: string;
    frameCount: number;
    signal?: AbortSignal;
  }): Promise<{ deleted: number }>;
  get(jobId: string, options?: { signal?: AbortSignal }): Promise<{ job: StudioRenderJob }>;
  cancel(jobId: string, options?: { signal?: AbortSignal }): Promise<{ job: StudioRenderJob; idempotent: boolean }>;
};

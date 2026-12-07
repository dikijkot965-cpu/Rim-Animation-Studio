export interface DirectorFinding { severity: 'blocker'|'warning'; area: string; message: string }
export interface DirectorStage { name: string; label: string; area: string; status: 'ready'|'needs_attention'; detail: string }
export interface DirectorPlan {
  schemaVersion: 1; mode: 'deterministic-orchestration'; automaticMutation: false;
  project: { id: string; name: string; updatedAt: string };
  scene: { id: string; name: string; durationFrames: number };
  readiness: { score: number; blockers: number; warnings: number; ready: boolean };
  stages: DirectorStage[]; findings: DirectorFinding[]; suggestedTaskStages: string[];
  subsystemContracts: Record<string, string>;
}
export function buildDirectorPlan(project: import('../core/types').RimProject, sceneId: string): DirectorPlan;

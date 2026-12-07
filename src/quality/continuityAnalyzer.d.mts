export interface RgbaFrame { width: number; height: number; data: Uint8Array }
export interface CharacterTrackSample { frame: number; x?: number; y?: number; appearanceHash?: string; clothingHash?: string }
export interface CharacterTrack { id: string; samples: CharacterTrackSample[] }
export interface QualityReport { schemaVersion: 1; dimensions: { width: number; height: number }; frameCount: number; score: number; grade: 'excellent'|'review'|'poor'|'critical'; findings: Array<Record<string, unknown>>; [key: string]: unknown }
export function analyzeFrameSequence(frames: RgbaFrame[], options?: { characterTracks?: CharacterTrack[]; maxFrames?: number; maxPixels?: number; sampleStride?: number; flickerThreshold?: number; motionJumpThreshold?: number; accelerationThreshold?: number }): QualityReport;
export function planMinimalRepairs(report: QualityReport, sceneRevision: string): { schemaVersion: 1; sceneRevision: string; mode: 'proposal-only'; automaticMutation: false; proposals: Array<Record<string, unknown>> };

export type Viseme = "rest" | "closed" | "open" | "wide" | "round" | "teeth" | "fv" | "tongue";
export type VisemeKeyframe = { frame: number; viseme: Viseme };
export function phonemeToViseme(symbol: string): Viseme;
export function createVisemeKeyframes(input: { phonemeIds: number[]; phonemeIdMap: Record<string, number[]>; startSeconds?: number; durationSeconds: number; fps?: number; startFrame?: number }): VisemeKeyframe[];

export type RimStudioOAuthSession = {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  scope: string;
  expiresAt: number;
};
export function readRimStudioOAuthSession(storage?: Storage): RimStudioOAuthSession | null;
export function clearRimStudioOAuthSession(storage?: Storage): void;
export function beginRimStudioOAuth(options?: Record<string, unknown>): Promise<string>;
export function completeRimStudioOAuth(options?: Record<string, unknown>): Promise<RimStudioOAuthSession | null>;
export function callRimStudioTool(name: string, args?: Record<string, unknown>, options?: Record<string, unknown>): Promise<any>;
export const RIM_STUDIO_MCP_ENDPOINT: string;
export const RIM_STUDIO_MCP_RESOURCE: string;

export function revokeRimStudioOAuthSession(options?: Record<string, unknown>): Promise<boolean>;

import type { AudioClip, Scene } from "../core/types";
export function selectAudioClipsForExport(
  scene: Pick<Scene, "audioTracks" | "audioClips">,
  trackId?: string,
): AudioClip[];

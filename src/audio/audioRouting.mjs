/**
 * Select scene audio clips for a full mix or an isolated track stem.
 * A stem must respect both clip mute and the target track's mute state.
 * Full mix keeps standard solo semantics, including a soloed-but-muted bus
 * suppressing non-solo buses until the solo state itself is cleared.
 * @param {{audioTracks?: Array<{id:string,muted?:boolean,solo?:boolean}>,audioClips?:Array<{id:string,trackId?:string,muted?:boolean}>}} scene
 * @param {string} [trackId]
 */
export function selectAudioClipsForExport(scene, trackId) {
  const tracks = scene.audioTracks ?? [];
  const clips = scene.audioClips ?? [];
  if (trackId) {
    const target = tracks.find(track => track.id === trackId);
    if (!target || target.muted) return [];
    return clips.filter(clip => clip.trackId === trackId && !clip.muted);
  }
  const hasSoloTrack = tracks.some(track => track.solo);
  return clips.filter(clip => {
    const track = tracks.find(candidate => candidate.id === clip.trackId);
    return !clip.muted && !track?.muted && (!hasSoloTrack || Boolean(track?.solo));
  });
}

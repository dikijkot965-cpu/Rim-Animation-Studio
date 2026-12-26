/**
 * Keep generated mouth keys attached to the audio clip that produced them.
 * Manual/MCP-authored keyframes remain unlinked and are never moved implicitly.
 */
export function shiftLinkedVisemes(keys, clipId, deltaFrames) {
  if (!clipId || !Number.isInteger(deltaFrames) || deltaFrames === 0) return keys;
  return keys.map(key => key.audioClipId === clipId ? { ...key, frame: key.frame + deltaFrames } : key)
    .sort((a, b) => a.frame - b.frame);
}

export function cloneLinkedVisemes(keys, sourceClipId, targetClipId, deltaFrames, createId) {
  if (!sourceClipId || !targetClipId || sourceClipId === targetClipId || !Number.isInteger(deltaFrames) || typeof createId !== 'function') return keys;
  const copies = keys.filter(key => key.audioClipId === sourceClipId).map(key => ({
    ...key, id: createId(), audioClipId: targetClipId, frame: key.frame + deltaFrames,
  }));
  return [...keys, ...copies].sort((a, b) => a.frame - b.frame);
}

export function splitLinkedVisemes(keys, sourceClipId, targetClipId, splitFrame, createId) {
  if (!sourceClipId || !targetClipId || !Number.isInteger(splitFrame) || typeof createId !== 'function') return keys;
  const linked = keys.filter(key => key.audioClipId === sourceClipId).sort((a, b) => a.frame - b.frame);
  const carry = linked.filter(key => key.frame < splitFrame).at(-1);
  const hasBoundary = linked.some(key => key.frame === splitFrame);
  const next = keys.map(key => key.audioClipId === sourceClipId && key.frame >= splitFrame
    ? { ...key, audioClipId: targetClipId } : key);
  if (carry && !hasBoundary) next.push({ ...carry, id: createId(), frame: splitFrame, audioClipId: targetClipId });
  return next.sort((a, b) => a.frame - b.frame);
}

export function removeLinkedVisemes(keys, clipId) {
  if (!clipId) return keys;
  return keys.filter(key => key.audioClipId !== clipId);
}

export function trimLinkedVisemes(keys, clipId, startFrame, endFrame, createId) {
  if (!clipId || !Number.isInteger(startFrame) || !Number.isInteger(endFrame) || endFrame < startFrame) return keys;
  const linked = keys.filter(key => key.audioClipId === clipId).sort((a, b) => a.frame - b.frame);
  const activeAtStart = linked.filter(key => key.frame <= startFrame).at(-1);
  const activeAtEnd = linked.filter(key => key.frame <= endFrame).at(-1);
  const kept = keys.filter(key => key.audioClipId !== clipId || (key.frame >= startFrame && key.frame <= endFrame + 1));
  if (activeAtStart && activeAtStart.frame < startFrame && !kept.some(key => key.audioClipId === clipId && key.frame === startFrame) && typeof createId === 'function') {
    kept.push({ ...activeAtStart, id: createId(), frame: startFrame });
  }
  const hasReset = kept.some(key => key.audioClipId === clipId && key.frame === endFrame + 1 && key.viseme === 'rest');
  if (activeAtEnd && activeAtEnd.viseme !== 'rest' && !hasReset && endFrame < 10800 && typeof createId === 'function') {
    kept.push({ ...activeAtEnd, id: createId(), frame: endFrame + 1, viseme: 'rest' });
  }
  return kept.sort((a, b) => a.frame - b.frame);
}

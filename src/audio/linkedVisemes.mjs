/**
 * Keep generated mouth keys attached to the audio clip that produced them.
 * Manual/MCP-authored keyframes remain unlinked and take precedence on collisions.
 */
export function shiftLinkedVisemes(keys, clipId, deltaFrames) {
  if (!clipId || !Number.isInteger(deltaFrames) || deltaFrames === 0) return keys;
  const protectedFrames = new Set(keys.filter(key => key.audioClipId !== clipId).map(key => key.frame));
  const shifted = keys.filter(key => key.audioClipId !== clipId);
  for (const key of keys.filter(item => item.audioClipId === clipId)) {
    const frame = key.frame + deltaFrames;
    if (frame >= 1 && !protectedFrames.has(frame)) shifted.push({ ...key, frame });
  }
  return shifted.sort((a, b) => a.frame - b.frame);
}

export function cloneLinkedVisemes(keys, sourceClipId, targetClipId, deltaFrames, createId) {
  if (!sourceClipId || !targetClipId || sourceClipId === targetClipId || !Number.isInteger(deltaFrames) || typeof createId !== 'function') return keys;
  const source = keys.filter(key => key.audioClipId === sourceClipId).sort((a, b) => a.frame - b.frame);
  const copies = source.map(key => ({ ...key, id: createId(), audioClipId: targetClipId, frame: key.frame + deltaFrames }));
  const copiedFrames = new Set(copies.map(key => key.frame));
  const terminalRestFrames = new Set(source.filter((key, index) => index === source.length - 1 && key.viseme === 'rest' && copiedFrames.has(key.frame)).map(key => key.frame));
  const protectedKeys = keys.filter(key => {
    if (key.audioClipId !== sourceClipId) return true;
    return !terminalRestFrames.has(key.frame);
  });
  const protectedFrames = new Set(protectedKeys.map(key => key.frame));
  const safeCopies = copies.filter(key => !protectedFrames.has(key.frame));
  return [...protectedKeys, ...safeCopies].sort((a, b) => a.frame - b.frame);
}

export function splitLinkedVisemes(keys, sourceClipId, targetClipId, splitFrame, createId) {
  if (!sourceClipId || !targetClipId || !Number.isInteger(splitFrame) || typeof createId !== 'function') return keys;
  const linked = keys.filter(key => key.audioClipId === sourceClipId).sort((a, b) => a.frame - b.frame);
  const carry = linked.filter(key => key.frame < splitFrame).at(-1);
  const hasBoundary = keys.some(key => key.frame === splitFrame);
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
  const protectedFrames = new Set(keys.filter(key => key.audioClipId !== clipId).map(key => key.frame));
  const kept = keys.filter(key => key.audioClipId !== clipId || ((key.frame >= startFrame && key.frame <= endFrame + 1) && !protectedFrames.has(key.frame)));
  if (activeAtStart && activeAtStart.frame < startFrame && !kept.some(key => key.frame === startFrame) && typeof createId === 'function') {
    kept.push({ ...activeAtStart, id: createId(), frame: startFrame });
  }
  const hasReset = kept.some(key => key.frame === endFrame + 1);
  if (activeAtEnd && activeAtEnd.viseme !== 'rest' && !hasReset && endFrame < 10800 && typeof createId === 'function') {
    kept.push({ ...activeAtEnd, id: createId(), frame: endFrame + 1, viseme: 'rest' });
  }
  return kept.sort((a, b) => a.frame - b.frame);
}


/**
 * Merge newly generated voiceover mouth keys without destroying authored or
 * previously generated keys. Existing frame positions always win.
 *
 * When the 1,000-key project budget is nearly exhausted, generated events are
 * sampled across their full interval (including the terminal rest) rather than
 * truncating the tail of the speech.
 */
export function mergeGeneratedVisemes(existingKeys, generatedKeys, limit = 1000) {
  if (!Array.isArray(existingKeys) || !Array.isArray(generatedKeys) ||
      !Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new TypeError('Invalid generated viseme merge input');
  }

  const existing = [...existingKeys].sort((a, b) => a.frame - b.frame);
  const occupiedFrames = new Set(existing.map(key => key.frame));
  const occupiedIds = new Set(existing.map(key => key.id));
  const seenFrames = new Set();
  const seenIds = new Set(occupiedIds);
  const candidates = [];

  for (const key of generatedKeys) {
    if (!key || !Number.isInteger(key.frame) || key.frame < 1 ||
        typeof key.viseme !== 'string' || typeof key.id !== 'string') continue;
    if (occupiedFrames.has(key.frame) || seenFrames.has(key.frame) || seenIds.has(key.id)) continue;
    seenFrames.add(key.frame);
    seenIds.add(key.id);
    candidates.push(key);
  }

  const available = Math.max(0, limit - existing.length);
  // A single isolated generated key cannot represent a useful mouth track.
  if (available < 2 || candidates.length < 2) {
    return {
      keys: existing,
      added: [],
      collisionCount: generatedKeys.length - candidates.length,
      droppedForLimit: candidates.length,
    };
  }

  let added = candidates;
  if (candidates.length > available) {
    added = Array.from({ length: available }, (_, index) => {
      const sourceIndex = Math.round(index * (candidates.length - 1) / (available - 1));
      return candidates[sourceIndex];
    });
  }

  return {
    keys: [...existing, ...added].sort((a, b) => a.frame - b.frame),
    added,
    collisionCount: generatedKeys.length - candidates.length,
    droppedForLimit: candidates.length - added.length,
  };
}

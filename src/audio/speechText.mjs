/**
 * Split TTS input at sentence and paragraph boundaries so the synthesizer can
 * preserve deliberate pauses instead of inserting the same gap everywhere.
 * Punctuation stays in the text sent to the phonemizer.
 * @param {string} input
 * @param {number} [maxSegmentLength=220]
 * @returns {{text:string,pauseMs:number}[]}
 */
export function splitSpeechText(input, maxSegmentLength = 220, includeClausePauses = false) {
  if (!Number.isInteger(maxSegmentLength) || maxSegmentLength < 16 || maxSegmentLength > 4096 || typeof includeClausePauses !== 'boolean') {
    throw new RangeError('Maximum speech segment length must be an integer from 16 to 4,096');
  }
  const text = String(input ?? "").normalize("NFC").replace(/\r\n?/g, "\n").trim();
  if (!text) return [];
  const result = [];
  let start = 0;
  let index = 0;
  const closingQuotes = new Set(['"', "'", "»", "”", "’", ")"]);
  while (index < text.length) {
    const blankLine = text.slice(index).match(/^\n[ \t]*\n[ \t]*/u);
    if (blankLine) {
      const phrase = text.slice(start, index).replace(/\s+/g, " ").trim();
      if (phrase) result.push({ text: phrase, pauseMs: 420 });
      index += blankLine[0].length;
      start = index;
      continue;
    }
    if (".!?…".includes(text[index]) || (includeClausePauses && ";:,".includes(text[index]))) {
      let end = index + 1;
      while (end < text.length && closingQuotes.has(text[end])) end += 1;
      if (end === text.length || /\s/u.test(text[end])) {
        let next = end;
        while (next < text.length && /\s/u.test(text[next])) next += 1;
        const gap = text.slice(end, next);
        const pauseMs = /\n\s*\n/u.test(gap) ? 420 : (text[index] === ';' || text[index] === ':' ? 240 : text[index] === ',' ? 150 : 260);
        const phrase = text.slice(start, end).replace(/\s+/g, " ").trim();
        if (phrase) result.push({ text: phrase, pauseMs });
        index = next;
        start = index;
        continue;
      }
    }
    index += 1;
  }
  const remainder = text.slice(start).replace(/\s+/g, " ").trim();
  if (remainder) result.push({ text: remainder, pauseMs: 0 });
  if (result.length) result[result.length - 1].pauseMs = 0;

  // Keep phonemizer input bounded without losing the original phrase's pause.
  const bounded = [];
  for (const segment of result) {
    const words = segment.text.split(/\s+/u).filter(Boolean);
    const chunks = [];
    let current = '';
    const flush = () => { if (current) chunks.push(current); current = ''; };
    for (const word of words) {
      const characters = Array.from(word);
      if (characters.length > maxSegmentLength) {
        flush();
        while (characters.length > maxSegmentLength) chunks.push(characters.splice(0, maxSegmentLength).join(''));
        current = characters.join('');
        continue;
      }
      if (current && Array.from(current).length + 1 + characters.length > maxSegmentLength) flush();
      current = current ? current + ' ' + word : word;
    }
    flush();
    chunks.forEach((text, index) => bounded.push({ text, pauseMs: index === chunks.length - 1 ? segment.pauseMs : 120 }));
  }
  if (bounded.length) bounded[bounded.length - 1].pauseMs = 0;
  return bounded;
}

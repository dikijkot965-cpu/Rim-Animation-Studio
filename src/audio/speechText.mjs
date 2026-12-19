/**
 * Split TTS input at sentence and paragraph boundaries so the synthesizer can
 * preserve deliberate pauses instead of inserting the same gap everywhere.
 * Punctuation stays in the text sent to the phonemizer.
 * @param {string} input
 * @returns {{text:string,pauseMs:number}[]}
 */
export function splitSpeechText(input) {
  const text = String(input ?? "").normalize("NFC").replace(/\r\n?/g, "\n").trim();
  if (!text) return [];
  const result = [];
  let start = 0;
  let index = 0;
  const closingQuotes = new Set(['"', "'", "»", "”", "’", ")"]);
  while (index < text.length) {
    if (text[index] === "\n" && text[index + 1] === "\n") {
      const phrase = text.slice(start, index).replace(/\s+/g, " ").trim();
      if (phrase) result.push({ text: phrase, pauseMs: 420 });
      while (index < text.length && /[\n \t]/u.test(text[index])) index += 1;
      start = index;
      continue;
    }
    if (".!?…".includes(text[index])) {
      let end = index + 1;
      while (end < text.length && closingQuotes.has(text[end])) end += 1;
      if (end === text.length || /\s/u.test(text[end])) {
        let next = end;
        while (next < text.length && /\s/u.test(text[next])) next += 1;
        const gap = text.slice(end, next);
        const pauseMs = /\n\s*\n/u.test(gap) ? 420 : 260;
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
  return result;
}

import { CHUNK_MAX_CHARS, CHUNK_OVERLAP_CHARS } from "../constants";

export function chunkText(text: string, maxChars = CHUNK_MAX_CHARS, overlapChars = CHUNK_OVERLAP_CHARS): string[] {
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = start + maxChars;
    if (end < text.length) {
      const lastPeriod = text.lastIndexOf(".", end);
      const lastNewline = text.lastIndexOf("\n", end);
      const breakPoint = Math.max(lastPeriod, lastNewline);
      if (breakPoint > start + maxChars / 2) end = breakPoint + 1;
    }
    chunks.push(text.slice(start, Math.min(end, text.length)).trim());
    // Stepping back by the overlap after the last chunk would only re-chunk its tail.
    if (end >= text.length) break;
    start = end - overlapChars;
  }

  return chunks.filter((c) => c.length > 0);
}

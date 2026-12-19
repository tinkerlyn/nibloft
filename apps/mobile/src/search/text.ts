export type MatchRange = { from: number; to: number };

const marks = /\p{M}/gu;
export const fold = (text: string) => text.normalize("NFD").replace(marks, "").toLowerCase();

// See the web's SearchResult snippet markers. Ranges are UTF-16 offsets for native Text.
export function matchRanges(text: string, terms: readonly string[]): MatchRange[] {
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  let folded = "";
  for (const point of text) {
    const next = offset + point.length;
    const value = fold(point);
    if (!value && ends.length) ends[ends.length - 1] = next;
    for (let i = 0; i < value.length; i++) {
      starts.push(offset);
      ends.push(next);
    }
    folded += value;
    offset = next;
  }
  const found: MatchRange[] = [];
  for (const term of terms) {
    for (let i = folded.indexOf(term); i !== -1; i = folded.indexOf(term, i + term.length)) {
      found.push({ from: starts[i]!, to: ends[i + term.length - 1]! });
    }
  }
  const result: MatchRange[] = [];
  for (const range of found.sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = result.at(-1);
    if (last && last.to >= range.from) last.to = Math.max(last.to, range.to);
    else result.push(range);
  }
  return result;
}

/** Text and UTF-16 ranges of an FTS5 snippet or highlight, whose matched words are between \u0001 and \u0002. */
export function markedText(marked: string): { text: string; matches: MatchRange[] } {
  let text = "";
  const matches: MatchRange[] = [];
  for (const [i, part] of marked.split(/[\u0001\u0002]/).entries()) {
    if (i % 2 && part) matches.push({ from: text.length, to: text.length + part.length });
    text += part;
  }
  return { text, matches };
}

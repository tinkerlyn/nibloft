export type MatchRange = { from: number; to: number };

const marks = /\p{M}/gu;
export const fold = (text: string) => text.normalize("NFD").replace(marks, "").toLowerCase();

// Only a necessary condition for a match. Hash collisions still go through the substring check.
export function searchMask(text: string): number {
  let mask = 0;
  for (const point of text) {
    const code = point.codePointAt(0)!;
    // Keep Latin prose from saturating the buckets shared by non-ASCII scripts.
    const bucket = code < 128 ? code % 26 : 26 + (code % 5);
    mask |= 1 << bucket;
  }
  return mask;
}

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

export function extract(text: string, ranges: MatchRange[]) {
  let start = Math.max(0, (ranges[0]?.from ?? 0) - 48);
  let end = Math.min(text.length, Math.max(start + 160, ranges[0]?.to ?? 0));
  if (/[\uDC00-\uDFFF]/u.test(text[start] ?? "")) start--;
  if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? "")) end++;
  const prefix = start ? "…" : "";
  const visible = prefix + text.slice(start, end) + (end < text.length ? "…" : "");
  const matches = ranges
    .filter(({ to, from }) => to > start && from < end)
    .map(({ from, to }) => ({
      from: Math.max(from, start) - start + prefix.length,
      to: Math.min(to, end) - start + prefix.length,
    }));
  let marked = "";
  let offset = 0;
  for (const { from, to } of matches) {
    marked += visible.slice(offset, from) + "\u0001" + visible.slice(from, to) + "\u0002";
    offset = to;
  }
  return { text: visible, matches, marked: marked + visible.slice(offset) };
}

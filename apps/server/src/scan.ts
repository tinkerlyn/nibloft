/**
 * Finds the next match of a pattern at or after a position (Infinity when there is none). Asked for positions that go
 * forward, it reads the text once in all, however many questions find nothing: what makes reading a text with many
 * openings and no closing take time proportional to its size. The pattern has the "g" flag; its own search must be quick
 * wherever it starts (a character, a few letters).
 */
export function seeker(text: string, pattern: RegExp) {
  let from = Infinity;
  let found = -1;
  return (at: number): number => {
    if (at < from || at > found) {
      pattern.lastIndex = from = at;
      found = pattern.exec(text)?.index ?? Infinity;
    }
    return found;
  };
}

/**
 * Judges the seeds of the loss walks (loss-walk.ts): which words the person saw last are lost, and which show twice. No imports
 * and no syntax Node cannot strip: `loss-compare.mjs` reads this file as it is.
 */

/** One seed of the walk: what the person saw last, then what every copy holds once nothing is left to send. */
export type LossLine = {
  seed: number;
  steps: string[];
  /** How the unsent edits stayed unsent, and what the server lost then. */
  mode: string;
  loss: string;
  /** The page as the person saw it before the loss. */
  shown: string;
  /** The words the browser deleted. */
  webDeleted: string[];
  /** The server's page before the loss, right after it, and at the end. */
  held: string;
  floor: string;
  server: string;
  /** The iPad's page and the page's recovery text at the end, and the typing of the rows it still has. */
  final: string;
  recovered: string;
  left: string[];
  blocked: string | null;
  /** Requests of the page after the loss. */
  requests: number;
  /** Why the page takes no edits at the end, or null when it takes them. */
  readOnly: string | null;
  /** `loss-closed.random.test.ts`: the server, the recovery text and the requests before the page was opened again. */
  whileClosed?: { server: string; recovered: string; requests: number };
};

/**
 * One seed of the walk in which the browser moves words (`loss-moves.random.test.ts`), which looks for faults on its way
 * and names them itself: a word gone that the server showed, typing neither on the server nor in the recovery text at
 * the end, a word twice, typing on the server and in the recovery text (`both`), a word on the server that the person
 * had deleted (`back`), a word of the server's that a page taking edits does not show (`hidden`), rows unsent, the page
 * read-only before the other tabs come back, and still after that (`stuck`).
 */
export type MovesLine = {
  seed: number;
  strict: boolean;
  steps: string[];
  /** The server's and the iPad's page at every check. */
  checks: string[];
  server: string;
  recovered: string;
  /** Requests the server took, and the rows among them that changed nothing there under an ID of their own. */
  requests: number;
  idle: number;
  verdict: Record<"lost" | "lostTyping" | "twice" | "both" | "back" | "hidden" | "left" | "readOnly" | "stuck", string[]>;
};

/** Words of the first page (s…), of the browser (w…) and of the iPad (i…); each is written once in a seed. */
const WORD = /[swi]\d{3}/g;

/**
 * How often each word is in a page or a recovery text. A word that other typing went into counts too, when it is not
 * there whole: in "s0 i01305" what is left without "i013" is "s005".
 */
export function words(text: string): Map<string, number> {
  const count = new Map<string, number>();
  const add = (word: string) => count.set(word, (count.get(word) ?? 0) + 1);
  for (const [word] of text.matchAll(WORD)) add(word);
  for (const paragraph of text.split("|")) {
    const rest = paragraph.replace(WORD, "").replace(/\s+/g, "");
    for (const [word] of rest.matchAll(WORD)) if (!count.has(word)) add(word);
  }
  return count;
}

/**
 * What the seed's end has against it.
 *
 * - `lostTyping`, `lostText`: words of the iPad's, and of the first page, that the person saw last and that are neither on
 *   the server nor in the recovery text. Not the ones the browser deleted, nor what the server itself lost: the browser's
 *   words, and words it held before the loss and not after it (typing it had taken, a word undo had brought back there).
 * - `both`: typing on the page and in the recovery text too.
 * - `twice`: a word on the page more often than the person saw it.
 * - `left`, `blocked`, `readOnly`, `differs`: rows still unsent, the page blocked, the page read-only, and, while it takes
 *   edits, the iPad's page not the server's.
 */
export function judge(line: LossLine) {
  const [server, recovered, shown] = [words(line.server), words(line.recovered), words(line.shown)];
  const removed = new Set(line.webDeleted);
  const [held, floor] = [words(line.held), words(line.floor)];
  const lost = [...shown.keys()].filter(
    (word) => !server.has(word) && !recovered.has(word) && !removed.has(word) && !word.startsWith("w") && (floor.has(word) || !held.has(word)),
  );
  return {
    lostTyping: lost.filter((word) => word.startsWith("i")),
    lostText: lost.filter((word) => word.startsWith("s")),
    both: [...server.keys()].filter((word) => word.startsWith("i") && recovered.has(word)),
    twice: [...server].filter(([word, count]) => !word.startsWith("w") && count > Math.max(1, shown.get(word) ?? 0)).map(([word]) => word),
    left: line.left,
    blocked: line.blocked ? [line.blocked] : [],
    readOnly: line.readOnly ? [line.readOnly] : [],
    differs: line.final === line.server || line.readOnly ? [] : ["the iPad's page"],
  };
}
export type Verdict = ReturnType<typeof judge>;

/**
 * What `loss-compare.mjs` counts of a seed, by kind. The walk in which the browser moves words has judged itself. For
 * the other two it is what `judge` finds and two kinds they do not assert, since every version has seeds with them:
 *
 * - `lost`: words the person saw last, the browser's and what the server itself lost included, that are neither on the
 *   server nor in the recovery text, without the ones the browser deleted;
 * - `back`: words on the server at the end that somebody had deleted: the browser, or the person, who then saw the first
 *   page's words, their own typing or a browser's word they deleted no more before the loss.
 */
export function faults(line: LossLine | MovesLine): Record<string, string[]> {
  if ("verdict" in line) return line.verdict;
  const [server, recovered, shown] = [words(line.server), words(line.recovered), words(line.shown)];
  const unseen = (word: string) => !shown.has(word) && (!word.startsWith("w") || line.steps.includes(`delete word ${word} applied`));
  return {
    lost: [...shown.keys()].filter((word) => !server.has(word) && !recovered.has(word) && !line.webDeleted.includes(word)),
    ...judge(line),
    back: [...server.keys()].filter((word) => line.webDeleted.includes(word) || (unseen(word) && !recovered.has(word))),
  };
}

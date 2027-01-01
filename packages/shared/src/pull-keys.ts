/**
 * Keys of items in the pull requests of a repository that is connected with a space (github.ts), and a name for a branch that has one.
 * By itself, as the menus of every page have it.
 */

/** An item that a pull request names. */
export interface KeyInPull {
  /** In capitals: "WEB-12". */
  key: string;
  /** Whether it says that it does this item, and not only that it has to do with it: then the item's status follows it. */
  moves: boolean;
}

/** Of one pull request. Who writes more in one wants something else than to say what it is about. */
const MAX_KEYS = 50;

// Each part has a limit, and nothing in it can be read in two ways: the texts are those of strangers. "1.2" is a version, not a number.
const KEY = "([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]{0,15})(?![\\p{L}\\p{N}]|\\.[0-9])";
const ALONE = "(?<![\\p{L}\\p{N}_-])";
const IN_BRANCH = new RegExp(`(?:^|/)${KEY}`, "gu");
const IN_TEXT = new RegExp(`${ALONE}${KEY}`, "gu");
/** Words before the keys they are about. */
const before = (words: string) => new RegExp(`${ALONE}(?:${words})(?::\\s{0,5}|\\s{1,5})`, "giu");
const CLOSES = before("fix|fixes|fixed|close|closes|closed|resolve|resolves|resolved");
const REFERS = before("ref|refs|reference|references|part of|see");
/** What takes another one back. GitHub's "Revert" writes the old title, and its key with it, and calls the branch "revert-41-" and the old name. */
const TAKES_BACK = /^\s{0,5}reverts?(?![\p{L}\p{N}_])/iu;
const TAKES_BACK_BRANCH = /^revert-[0-9]/i;
/** One after such a word, perhaps as a link or in bold, and what can stand before the next. */
const NEXT = new RegExp(`[[*_\`]{0,4}${KEY}`, "uy");
const AND = /[*_`]{0,3}(?:\s{0,5}[,&]\s{0,5}(?:and\s{1,5})?|\s{1,5}and\s{1,5})/iuy;

/** What a template says to who writes the description isn't a part of it. */
const withoutComments = (text: string) =>
  text
    .split("<!--")
    .map((part, i) => {
      const end = i ? part.indexOf("-->") : -3;
      return i && end < 0 ? "" : part.slice(end + 3);
    })
    .join(" ");

/** Where the keys after such words begin, also of several: "Fixes WEB-12, WEB-13 and APP-3". */
function* keysAfter(words: RegExp, text: string) {
  for (const word of text.matchAll(words)) {
    let at = word.index + word[0].length;
    for (;;) {
      NEXT.lastIndex = at;
      const key = NEXT.exec(text)?.[1];
      if (!key) break;
      yield { key, end: NEXT.lastIndex };
      AND.lastIndex = NEXT.lastIndex;
      if (!AND.test(text)) break;
      at = AND.lastIndex;
    }
  }
}

/**
 * The keys in a pull request. In its title, and in its branch at the start or after "/", they say what it does; in the description only
 * after "fixes", "closes" or "resolves". A key in the title after "refs", "part of" or "see" is only linked, as is any other in the description,
 * and what stands in the title and the branch of one that takes another back: that undoes the item, and doesn't do it.
 * Whether there is such an item, and whether the repository has to do with its project, only the server knows.
 */
export function keysOfPull({ title, branch, description }: { title: string; branch: string | null; description: string }): KeyInPull[] {
  const text = withoutComments(description);
  const inBranch = [...(branch ?? "").matchAll(IN_BRANCH)].map(([, key]) => key!);
  const inTitle = [...title.matchAll(IN_TEXT)].map(({ 0: key, index }) => ({ key, end: index + key.length }));
  const referred = new Set([...keysAfter(REFERS, title)].map(({ end }) => end));
  const found = new Map<string, KeyInPull>();
  const add = (key: string, moves: boolean) => {
    const name = key.toUpperCase();
    if (!found.has(name) && found.size < MAX_KEYS) found.set(name, { key: name, moves });
  };
  // Those that move it first: what does an item in one place does it, whatever another place says.
  if (!TAKES_BACK_BRANCH.test(branch ?? "")) for (const key of inBranch) add(key, true);
  if (!TAKES_BACK.test(title)) for (const { key, end } of inTitle) if (!referred.has(end)) add(key, true);
  for (const { key } of keysAfter(CLOSES, text)) add(key, true);
  for (const key of inBranch) add(key, false);
  for (const { key } of inTitle) add(key, false);
  for (const [, key] of text.matchAll(IN_TEXT)) add(key!, false);
  return [...found.values()];
}

/** Letters that don't come apart into one of A to Z and a mark. */
const LETTERS: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };
const LONGEST_BRANCH = 60;

/**
 * "web-12-fix-token-refresh": a name for the branch of an item, which links its pull request with it. Only a to z, digits and "-", so that
 * every system and every shell takes it; of a title in another script the key is left. Null: the key isn't one that is recognised there.
 */
export function branchName(key: string, title: string): string | null {
  let name = key.toLowerCase();
  if (keysOfPull({ title: "", branch: name, description: "" })[0]?.key !== key.toUpperCase()) return null;
  const words = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\p{M}'’]/gu, "")
    .replace(/[ßæœøłđðþı]/g, (letter) => LETTERS[letter]!)
    .split(/[^a-z0-9]+/);
  for (const word of words) {
    if (!word) continue;
    if (name.length + 1 + word.length > LONGEST_BRANCH) break;
    name += `-${word}`;
  }
  return name;
}

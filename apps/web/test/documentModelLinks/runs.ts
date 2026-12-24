import * as Y from "yjs";
import { Browser, copyOf, HREF, inFull, IPad, NEW, OLD, pageOf, read, settle, type Device, type Link, type Model, type Part, type Seen } from "./world";

/*
 * Runs in which an iPad and a browser, or two iPads, edit a line with an old link at the same time. Two are random, by
 * seed: "letters" moves and types text and never touches the link itself, "links" also takes it off, changes it, pastes
 * and undoes. `TABLE` is every pair of one edit on the iPad and one in the browser. Each run is played for an old link and
 * for the same one stored in full.
 */

const OTHER = "https://example.com/b";
type Words = Record<"before" | "after" | "rest" | "below", string> & Record<"two" | "neighbours" | "last", [string, string]>;
/** Every letter once, so that each can be followed; `links` has words, as it asks only how the page ends. */
const WORDS: Record<"letters" | "links", Words> = {
  letters: { before: "hijkl", two: ["ABC", "DEFG"], neighbours: ["ABC", "DEFG"], after: "mnopq", rest: "xyz", below: "rstuv", last: ["rstuv", "w"] },
  links: { before: "start ", two: ["one ", "two"], neighbours: ["one", " two"], after: " end", rest: "rest", below: "below", last: ["below ", "tail"] },
};
const SHAPES: Record<string, (link: Link, words: Words) => Part[][]> = {
  text: (link, w) => [[w.before, [w.two.join(""), { link }], w.after], [w.below]],
  "equation after": (link, w) => [[w.before, [w.two.join(""), { link }], w.after, { latex: "x" }, w.rest], [w.below]],
  "equation before": (link, w) => [[w.rest, { latex: "x" }, w.before, [w.two.join(""), { link }], w.after], [w.below]],
  "stored in two ways": (link, w) => [[w.before, [w.two[0], { link: inFull(link) }], [w.two[1], { link }], w.after], [w.below]],
  "in two ways around an equation": (link, w) => [[w.before, [w.two[0], { link }], { latex: "x" }, [w.two[1], { link: inFull(link) }], w.after], [w.below]],
  "half in bold": (link, w) => [[w.before, [w.two[0], { link }], [w.two[1], { link, bold: {} }], w.after], [w.below]],
  "two links side by side": (link, w) => [[w.before, [w.neighbours[0], { link }], [w.neighbours[1], { link: { ...link, href: OTHER } }], w.after], [w.below]],
  "whole lines": (link, w) => [[[w.two.join(""), { link }]], [w.last[0], [w.last[1], { link }]]],
};
const PAIRS = ["iPad and browser", "iPad and browser", "two iPads", "two browsers"] as const;

export type Run = { name: string; pair: "iPad and browser" | "two iPads"; old: Link; play: (link: Link, version: Model) => End };

/** How a run ends. `letters` runs also say what became of single letters. */
export type End = {
  seen: Seen;
  bytes: Uint8Array;
  /** Linked when typed (or from the start) and plain at the end, and the other way round. */
  plain: string;
  linked: string;
  /** Those of `plain` that stand between two parts of one link: a hole in it. */
  hole: string;
  /** Not on the page though nobody deleted it, on it though somebody did, and on it more than once. */
  gone: string;
  back: string;
  twice: string;
};
/** Follows each letter: whether it was linked when it came, and whether somebody deleted it. */
class Letters {
  private readonly born = new Map<string, boolean>();
  private readonly cut = new Set<string>();
  constructor(page: Y.Doc) {
    for (const [letter, link] of read(page)) this.born.set(letter, !!link);
  }
  edit(doc: Y.Doc, change: () => void) {
    const before = new Map(read(doc));
    change();
    const after = new Map(read(doc));
    for (const [letter, link] of after) if (!before.has(letter) && !this.born.has(letter)) this.born.set(letter, !!link);
    for (const letter of before.keys()) if (!after.has(letter)) this.cut.add(letter);
  }
  end(server: Y.Doc): End {
    const seen = read(server);
    const last = new Map(seen);
    const count = new Map<string, number>();
    for (const [letter] of seen) count.set(letter, (count.get(letter) ?? 0) + 1);
    const those = (holds: (letter: string, linkedAtFirst: boolean) => boolean) =>
      [...this.born]
        .filter(([letter, link]) => !"\n# \u25a1".includes(letter) && holds(letter, link))
        .map(([letter]) => letter)
        .join("");
    const plain = those((letter, link) => link && last.get(letter) === "");
    let hole = "";
    for (const [n, [letter]] of seen.entries()) {
      if (!plain.includes(letter)) continue;
      const beside = (step: number) => {
        let at = n + step;
        while (seen[at] && plain.includes(seen[at][0])) at += step;
        return seen[at]?.[1];
      };
      if (beside(-1) && beside(-1) === beside(1)) hole += letter;
    }
    return {
      seen,
      bytes: Y.encodeStateAsUpdate(server),
      plain,
      hole,
      linked: those((letter, link) => !link && !!last.get(letter)),
      gone: those((letter) => !count.has(letter) && !this.cut.has(letter)),
      back: those((letter) => count.has(letter) && this.cut.has(letter)),
      twice: those((letter) => (count.get(letter) ?? 0) > 1),
    };
  }
}

/** mulberry32. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
type Edit = { edit: string; a: number; b: number; c: number };
const MOVES = "enter enter join join block bold";
const EDITS = {
  letters: `type type type-at-edge delete replace ${MOVES} break list`.split(" "),
  links: `type type type type type-at-edge type-at-edge delete delete replace ${MOVES} undo redo break off off address title paste list`.split(" "),
};
export type Kind = keyof typeof EDITS;

/** The seed's page, pair of devices and edits; seeds of two browsers, in which no iPad code runs, give null. */
export function seeded(kind: Kind, seed: number): Run | null {
  const next = random(seed * 7919 + 13);
  const edits = () =>
    Array.from({ length: next() < 0.15 ? 0 : 1 + Math.floor(next() * 2) }, (): Edit => {
      const edit = EDITS[kind][Math.floor(next() * EDITS[kind].length)]!;
      return { edit, a: next(), b: next(), c: next() };
    });
  const count = 1 + Math.floor(next() * 3);
  const ids = next() < 0.5 ? [20, 30] : [30, 20];
  const rounds = Array.from({ length: count }, () => {
    const round = { first: edits(), second: edits(), order: Math.floor(next() * 4) };
    next();
    return round;
  });
  const pair = PAIRS[Math.floor(seed / 32) % 4]!;
  if (pair === "two browsers") return null;
  const shape = Object.keys(SHAPES)[seed % 8]!;
  const form = Object.keys(OLD)[Math.floor(seed / 8) % 4]!;
  const play = (link: Link, version: Model): End => {
    const page = pageOf(SHAPES[shape]!(link, WORDS[kind]));
    const server = copyOf(page, 9);
    const letters = new Letters(page);
    let fresh = 0x4e00;
    /** Typed text: a word, or one to three characters no other edit types. */
    const text = (n: number) =>
      kind === "links" ? ["T", "typed ", "Z", " wd"][n]! : Array.from({ length: 1 + (n % 3) }, () => String.fromCharCode(fresh++)).join("");
    const devices = [new IPad(page, ids[0]!, version), pair === "two iPads" ? new IPad(page, ids[1]!, version) : new Browser(page, ids[1]!)];
    for (const { first, second, order } of rounds) {
      for (const [n, list] of [first, second].entries()) for (const edit of list) letters.edit(devices[n]!.doc, () => act(devices[n]!, kind, edit, text));
      if (order > 1) settle(server, devices);
      else for (const device of order ? [...devices].reverse() : devices) device.exchange(server);
    }
    settle(server, devices);
    return letters.end(server);
  };
  const told = rounds.map(
    ({ first, second, order }) => [first, second].map((list) => list.map(({ edit }) => edit).join(", ") || "-").join(" | ") + ` (${order})`,
  );
  return { pair, name: `${kind} ${seed}: ${pair}, ${form}, ${shape}: ${told.join("; ")}`, old: OLD[form]!, play };
}

/** A place in a line, more often in or beside the words of the link. */
function place(kind: Kind, text: string, a: number, b: number) {
  const words = kind === "links" ? [...text.matchAll(/one|two/g)] : [...text.matchAll(/[A-G]/g)];
  if (!words.length || a >= 0.7) return Math.round(b * text.length);
  const from = Math.max(0, words[0]!.index - 1);
  const to = Math.min(text.length, words.at(-1)!.index + words.at(-1)![0].length + 1);
  return from + Math.round(b * (to - from));
}
function act(device: Device, kind: Kind, { edit, a, b, c }: Edit, typed: (n: number) => string) {
  const count = device.lines();
  if (!count) return;
  const line = Math.min(count - 1, Math.floor(c * 1.6));
  const text = device.text(line);
  const at = place(kind, text, a, b);
  const range = { from: at, to: Math.min(text.length, at + 1 + Math.floor(((a * 7) % 1) * 4)) };
  const some = range.from < range.to;
  const link = device.link(line);
  switch (edit) {
    case "type":
      return device.type(line, at, typed(Math.floor(a * 4)));
    case "type-at-edge":
      return device.type(line, link ? (a < 0.5 ? link.from : link.to) : at, typed(Math.floor(b * 4)));
    case "delete":
      return some && device.type(line, range.from, "", range.to);
    case "replace":
      return some && device.type(line, range.from, kind === "links" ? "R" : typed(0), range.to);
    case "enter":
      return device.enter(line, at);
    case "break":
      return device.hardBreak(line, at);
    case "join":
      return count > 1 && device.join(device instanceof IPad ? Math.min(line, count - 2) : Math.max(1, line) - 1);
    case "block":
      return device.heading(line);
    case "list":
      return device.list(line);
    case "bold":
      return some && device.bold(line, range);
    case "off":
      return link && device.unlink(line, link);
    case "address":
      return link && device.relink(line, link, NEW);
    case "title":
      return link && device.retitle(line, link);
    case "paste":
      return device.paste(line, at, "PP", b < 0.5 ? HREF : NEW);
    default:
      return device.undo[edit as "undo" | "redo"]();
  }
}

const find = (device: Device, letter: string) => {
  for (let line = 0; line < device.lines(); line++) {
    const at = device.text(line).indexOf(letter);
    if (at >= 0) return { line, at };
  }
  throw new Error(`No "${letter}"`);
};
type Step = (device: Device) => unknown;
const before =
  (letter: string, text: string): Step =>
  (device) =>
    device.type(find(device, letter).line, find(device, letter).at, text);
const after =
  (letter: string, text: string): Step =>
  (device) =>
    device.type(find(device, letter).line, find(device, letter).at + 1, text);
const over = (first: string, last: string) => (device: Device) => ({ from: find(device, first).at, to: find(device, last).at + 1 });
const put =
  (first: string, last: string, text = ""): Step =>
  (device) => {
    const { from, to } = over(first, last)(device);
    return device.type(find(device, first).line, from, text, to);
  };
const enter =
  (letter: string, past = 0): Step =>
  (device) =>
    device.enter(find(device, letter).line, find(device, letter).at + past);
const joinAfter =
  (letter: string): Step =>
  (device) =>
    device.join(find(device, letter).line);
const inLink =
  (edit: "bold" | "unlink", first: string, last: string): Step =>
  (device) =>
    device[edit](find(device, first).line, over(first, last)(device));
const relink =
  (href: string): Step =>
  (device) =>
    device.relink(find(device, "A").line, over("A", "G")(device), href);
const steps =
  (...list: Step[]): Step =>
  (device) =>
    list.forEach((step) => step(device));
const undo: Step = (device) => device.undo.undo();
const redo: Step = (device) => device.undo.redo();
const heading: Step = (device) => device.heading(find(device, "A").line);
const nothing: Step = () => {};
/** The iPad's edits of the line `hijkl[ABCDEFG]mnopq`; "1" to "3" are what it types, "7" to "9" what the browser types. */
const ON_IPAD: Record<string, Step> = {
  nothing,
  "types at the line's start": (device) => device.type(find(device, "A").line, 0, "1"),
  "types at the link's start": before("A", "1"),
  "types in the link": after("C", "1"),
  "types later in the link": after("E", "1"),
  "types at the link's end": after("G", "1"),
  "deletes a part": put("B", "C"),
  "deletes the last letter and the one after": (device) => device.type(find(device, "G").line, find(device, "G").at, "", find(device, "G").at + 2),
  "deletes the first half": put("A", "C"),
  "deletes the link": put("A", "G"),
  "types over a part": put("B", "D", "1"),
  "types over the link": put("A", "G", "1"),
  "types over the second half": put("D", "G", "1"),
  "Enter in the link": enter("D"),
  "Enter at the link's start": enter("A"),
  "Enter at the link's end": enter("G", 1),
  "a line break in the link": (device) => device.hardBreak(find(device, "D").line, find(device, "D").at),
  "joins the line below": joinAfter("G"),
  "joins the line above": joinAfter("H"),
  "Enter, joins back": steps(enter("D"), joinAfter("C")),
  "Enter, types, joins back, types": steps(enter("D"), before("D", "1"), joinAfter("C"), after("B", "2")),
  "makes a part bold": inLink("bold", "B", "C"),
  "makes a part bold, types after it": steps(inLink("bold", "B", "C"), after("C", "1")),
  "another address": relink("https://example.com/ipad"),
  "takes the link off": inLink("unlink", "A", "G"),
  "takes half the link off": inLink("unlink", "A", "C"),
  "types, undo": steps(after("C", "1"), undo),
  "types, undo, redo": steps(after("C", "1"), undo, redo),
  "Enter, undo": steps(enter("D"), undo),
  "Enter, undo, redo": steps(enter("D"), undo, redo),
  "types over a part, undo, redo": steps(put("B", "D", "1"), undo, redo),
  "makes it a heading": heading,
  "makes it a list": (device) => device.list(find(device, "A").line),
};
const IN_BROWSER: Record<string, Step> = {
  nothing,
  "takes the link off": inLink("unlink", "A", "G"),
  "another address": relink("https://example.com/browser"),
  "types in the link": after("D", "7"),
  "types three letters in the link": steps(after("D", "7"), after("7", "8"), after("8", "9")),
  "types at the line's end": (device) => device.type(find(device, "A").line, device.text(find(device, "A").line).length, "7"),
  "makes it a heading": heading,
  "Enter before the link": (device) => device.enter(find(device, "A").line, Math.max(0, find(device, "A").at - 2)),
  "Enter in the link": enter("B"),
  "joins the line below": joinAfter("G"),
  "joins the line above": joinAfter("H"),
};
/** Every edit on the iPad with every one in the browser, in both orders of arrival and of client IDs. */
export function* table(
  shapes = ["text", "equation after", "equation before", "stored in two ways", "whole lines"],
  forms = ["four", "address"],
): Generator<Run> {
  for (const shape of shapes)
    for (const form of forms)
      for (const [ipad, onIpad] of Object.entries(ON_IPAD))
        for (const [browser, inBrowser] of Object.entries(IN_BROWSER))
          for (const first of ["iPad", "browser"])
            for (const [padID, browserID] of [
              [20, 30],
              [30, 20],
            ] as const)
              yield {
                name: `iPad ${ipad}; browser ${browser}; ${shape}, ${form}, ${first} first, iPad's ID ${padID < browserID ? "lower" : "higher"}`,
                pair: "iPad and browser",
                old: OLD[form]!,
                play: (link, version) => {
                  const page = pageOf([["HIJ"], ...SHAPES[shape]!(link, WORDS.letters)]);
                  const letters = new Letters(page);
                  const server = copyOf(page, 9);
                  const pad = new IPad(page, padID, version);
                  const web = new Browser(page, browserID);
                  letters.edit(pad.doc, () => onIpad(pad));
                  letters.edit(web.doc, () => inBrowser(web));
                  settle(server, first === "iPad" ? [pad, web] : [web, pad]);
                  return letters.end(server);
                },
              };
}

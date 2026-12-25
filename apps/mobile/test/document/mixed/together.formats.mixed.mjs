import { expect, it } from "vitest";
import { pinnedFault } from "./expect.mjs";
import { inside, keysOf, last, NAMES, pageOf, size, texts, typeBelow, withBelow, wordsOf } from "./ranges.mjs";
import { applied, atOnce, BROWSER_FIRST, expectSame, family, IPAD_FIRST, isHeading, isList, lines, onIpad, ORDERS, typedOnWeb, whole } from "./together.mjs";

// The iPad gives a selection of two and of four blocks another type, makes a list of them, puts them in a quote or a
// callout or takes them out, indents and outdents them, in every block family it edits, while the browser types in the
// first, a middle and the last of these blocks and in the line below, neither having seen the other's edit, in both orders
// of arrival (`atOnce`). That the lines end up as the web's own commands leave them is held in the web's
// `documentModelFormatBlocks.test.ts`.

const name = (k) => k.slice(-3);
const inList = isList;
const outside = (k) => !isList(k);
/** How a family shows its lines when nothing holds them: as text, or as headings of its level. */
const heading = { hea: "heading1", heb: "heading2", hec: "heading3", hli: "heading2 @0", cod: "codeBlock" };
/**
 * The iPad's formats over `inside`, by a letter of the group's key: the format, how the line at place `n` shows then, and in
 * which families. `shows` are the families in which it is something else.
 */
const FORMATS = {
  h: {
    what: "makes headings of",
    format: (k) => (name(k) === "hea" ? "heading3" : "heading1"),
    line: (k) => ({ hea: "heading3", quo: "heading1 >1", cal: "heading1 ~🧭/blue", hli: "heading1 @0 +" })[name(k)] ?? "heading1",
  },
  // Lines that are a list already become one of another kind. The headings in an item are not its first line, which has to be
  // text: the whole item would become one of the other kind around them.
  l: {
    what: "makes a list of",
    families: (k) => name(k) !== "hli",
    format: (k) => ({ bul: "ordered", num: "task", nes: "ordered" })[name(k)] ?? "bullet",
    line: (k, n) =>
      ({ bul: `ordered @0 ${n + 1}.`, num: "task @0 [ ]", nes: `ordered @1 ${n + 1}.`, quo: "bullet @0 >1 •", cal: "bullet @0 ~🧭/blue •" })[name(k)] ??
      "bullet @0 •",
  },
  // Items of a list cannot stand in a quote or a callout without it, as on the web.
  q: {
    what: "puts in a quote, or takes out of one,",
    families: outside,
    format: () => "quote",
    line: (k) =>
      ({ par: "paragraph >1", quo: "paragraph", cal: "paragraph >1 ~🧭/blue", hli: "heading2 @0 >1 +", cod: "codeBlock >1 (Python)" })[name(k)] ??
      `${heading[name(k)]} >1`,
  },
  c: {
    what: "puts in a callout, or takes out of one,",
    families: outside,
    format: () => "callout",
    line: (k) =>
      ({ par: "paragraph ~💡", quo: "paragraph >1 ~💡", cal: "paragraph", hli: "heading2 @0 ~💡 +", cod: "codeBlock ~💡 (Python)" })[name(k)] ??
      `${heading[name(k)]} ~💡`,
  },
  o: { what: "outdents", families: inList, format: () => "outdent", line: (k) => (name(k) === "nes" ? "bullet @0 •" : "paragraph") },
  // All but the first item, which has none before it to go under.
  i: {
    what: "indents",
    families: (k) => inList(k) && size(k) > 2,
    from: 1,
    format: () => "indent",
    line: (k, n) =>
      n
        ? { bul: "bullet @1 •", num: `ordered @1 ${n}.`, nes: "bullet @2 •", tod: "task @1 [ ]" }[name(k)]
        : { bul: "bullet @0 •", num: "ordered @0 1.", nes: "bullet @1 •", tod: "task @0 [ ]" }[name(k)],
  },
};
const formatOf = (k) => FORMATS[k[1]];
const keysFor = (letter) => keysOf([letter]).filter((k) => formatOf(k).families?.(k) ?? true);
const apply = (pane, k) => {
  const range = inside(pane, k);
  const { format, from = 0 } = formatOf(k);
  const { block, offset } = pane.find(`${NAMES[from]}-${k}`);
  applied(pane.batch([{ type: "formatBlocks", range: { ...range, from: { block: block.ref, offset } }, format: format(k) }]));
};

/** The lines the browser types in: the first, a middle and the last one of the selection. */
const places = (k) => [...new Set([NAMES[formatOf(k).from ?? 0], size(k) > 2 ? "gamma" : undefined, last(k)])].filter(Boolean);
const typedIn = (k, place) => `${typedOnWeb(k)}${place}`;
/** Another heading level is an attribute of the block, which stays. Any other format writes the lines anew where they go. */
const moves = (k) => !(k[1] === "h" && isHeading(k));

/** A group's lines, with what the browser typed after the middle word of some: a "+" first, as the web would keep the other of two spaces. */
const textsWith = (k, typed) =>
  texts(k).map((text, n) => (typed.includes(typedIn(k, NAMES[n])) ? text.replace(`mid-${k}`, `mid-${k}+${typedIn(k, NAMES[n])}`) : text));
/** The same lines as the format leaves them. Code that is text now has line breaks for its newlines. */
const formatted = (k, typed) => textsWith(k, typed).map((text, n) => `${formatOf(k).line(k, n)}: ${family(k).shows?.(text) ?? text}`);

/** Everything `expectSame` holds for the text that is on the page. Returns the typed words that are nowhere. */
async function whileBrowserTypes(order, letter) {
  const keys = keysFor(letter);
  const world = await pageOf(keys);
  const { w, pageId, pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) apply(pane, k);
    },
    onWeb: async () => {
      for (const k of keys) for (const place of places(k)) await tab.typeAt(`${place}mid-${k}`, `+${typedIn(k, place)}`);
      await typeBelow(tab, keys, typedOnWeb);
    },
  });
  const all = keys.flatMap((k) => places(k).map((place) => typedIn(k, place)));
  const text = w.serverText(pageId);
  const kept = all.filter((typed) => text.includes(typed));
  const expected = withBelow(
    whole(keys, (k) => formatted(k, kept)),
    (k) => ` ${typedOnWeb(k)}`,
  );
  await expectSame(world, expected, { once: [...keys.flatMap((k) => wordsOf(k)), ...kept] });
  for (const k of keys) expect(text).toContain(`after-${k} ${typedOnWeb(k)}`);
  return all.filter((typed) => !kept.includes(typed));
}

for (const [letter, { what }] of Object.entries(FORMATS)) {
  const keys = keysFor(letter);
  const title = (order) =>
    `the iPad ${what} two and four blocks of every family while the browser types in the first, a middle and the last one and in the line below: ${order}`;
  it.skipIf(!keys.length)(title(BROWSER_FIRST), async () => {
    expect(await whileBrowserTypes(BROWSER_FIRST, letter)).toEqual([]);
  });
  it.skipIf(!keys.length).fails(
    `FAULT: ${title(IPAD_FIRST)} (README, What remains: "The window. ... The web has the same window for its own joins.")`,
    pinnedFault(
      {
        what: "what the browser typed into the lines the iPad's edit moved, neither having read the other's edit, is gone on every side",
        correct: [],
        observed: keys.filter(moves).flatMap((k) => places(k).map((place) => typedIn(k, place))),
      },
      async (check) => check(await whileBrowserTypes(IPAD_FIRST, letter)),
    ),
  );
}

it.each(ORDERS)("undo and redo on the iPad of every format over four blocks of every family while the browser types in the line below: %s", async (order) => {
  const keys = Object.keys(FORMATS)
    .flatMap(keysFor)
    .filter((k) => size(k) > 2);
  const world = await pageOf(keys);
  const { w, ipad, pageId, pane, tab } = world;
  for (const k of keys) apply(pane, k);
  await w.converge(pageId, ipad, tab);
  const typed = [];
  // Each format is an undo step of its own.
  for (const [step, word, of] of [
    ["undo", "wone", (k) => lines(k, ...texts(k))],
    ["redo", "wtwo", (k) => formatted(k, [])],
  ]) {
    await atOnce(world, order, {
      onIpad: () => {
        for (const _ of keys) applied(onIpad[step](pane));
      },
      onWeb: () => typeBelow(tab, keys, (k) => `${word}${k}`),
    });
    typed.unshift(word);
    await expectSame(
      world,
      withBelow(whole(keys, of), (k) => typed.map((word) => ` ${word}${k}`).join("")),
      { once: keys.flatMap((k) => [...wordsOf(k), ...typed.map((word) => `${word}${k}`)]) },
    );
  }
});

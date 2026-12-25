import { expect } from "vitest";
import * as Y from "yjs";
import { expectOnceInOrder } from "./expect.mjs";
import { at } from "./families.mjs";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, shown } from "./model.mjs";

/**
 * Shared by the scenarios in which the browser and the iPad edit the same blocks at the same moment, neither having
 * seen the other's edit (`together.*.mixed.mjs`): one page that holds every block family the iPad edits, the two orders
 * in which the edits can reach the server, and the check that ends each scenario. What each scenario holds of the
 * acceptance bar is in COVERAGE.md.
 */

const item = (type, block, attrs) => ({ type, ...(attrs && { attrs }), content: [].concat(block) });
const list = (type, blocks) => ({
  type,
  content: blocks.map((block) => (type === "taskList" ? item("taskItem", block, { checked: false }) : item("listItem", block))),
});
const heading = (level) => ({
  line: () => `heading${level}`,
  group: (texts) => texts.map((text) => ({ type: "heading", attrs: { level }, content: [{ type: "text", text }] })),
});
/**
 * Every family: how the block at place `n` of its group shows on the iPad (`shown`), and the web's JSON for a group of
 * blocks with these texts. `before` are the lines that come before the group's blocks.
 */
export const FAMILIES = {
  par: { line: () => "paragraph", group: (texts) => texts.map(paragraph) },
  hea: heading(1),
  heb: heading(2),
  hec: heading(3),
  bul: { line: () => "bullet @0 •", group: (texts) => [list("bulletList", texts.map(paragraph))] },
  num: { line: (n) => `ordered @0 ${n + 1}.`, group: (texts) => [list("orderedList", texts.map(paragraph))] },
  nes: {
    before: ["bullet @0 •: outer"],
    line: () => "bullet @1 •",
    group: (texts, k) => [list("bulletList", [[paragraph(`outer-${k}`), list("bulletList", texts.map(paragraph))]])],
  },
  tod: { line: () => "task @0 [ ]", group: (texts) => [list("taskList", texts.map(paragraph))] },
  quo: { line: () => "paragraph >1", group: (texts) => [{ type: "blockquote", content: texts.map(paragraph) }] },
  cal: { line: () => "paragraph ~🧭/blue", group: (texts) => [{ type: "callout", attrs: { emoji: "🧭", color: "blue-bg" }, content: texts.map(paragraph) }] },
  // Headings inside a list item, after its first line (which has to be a paragraph).
  hli: {
    before: ["bullet @0 •: outer"],
    line: () => "heading2 @0 +",
    group: (texts, k) => [list("bulletList", [[paragraph(`outer-${k}`), ...heading(2).group(texts)]])],
  },
};
/** Nested lists of the other kinds, for the edits that change an item's depth. */
const NESTED = {
  nnu: {
    before: ["ordered @0 1.: outer"],
    line: (n) => `ordered @1 ${n + 1}.`,
    group: (texts, k) => [list("orderedList", [[paragraph(`outer-${k}`), list("orderedList", texts.map(paragraph))]])],
  },
  nto: {
    before: ["task @0 [ ]: outer"],
    line: () => "task @1 [ ]",
    group: (texts, k) => [list("taskList", [[paragraph(`outer-${k}`), list("taskList", texts.map(paragraph))]])],
  },
};
/**
 * Code blocks, for the edits over several blocks: Enter, a list and another depth are something else in code. Each has a
 * line of its own above and below the group's text. `shows`: what the iPad shows of a block with this text.
 */
export const PYTHON = { language: "python", wrap: true };
const CODE = {
  cod: {
    line: () => "codeBlock (Python)",
    shows: (text) => `top\u2028${text}\u2028\tfoot`,
    group: (texts) => texts.map((text) => ({ type: "codeBlock", attrs: PYTHON, content: [{ type: "text", text: `top\n${text}\n\tfoot` }] })),
  },
};
/** `NIBLOFT_MIXED_FAMILY=<name,…>` runs the scenarios with these families alone, to reduce a failure. */
const chosen = process.env.NIBLOFT_MIXED_FAMILY?.split(",");
const kept = (families) => Object.keys(families).filter((k) => !chosen || chosen.includes(k));
export const names = kept(FAMILIES);
/** Every family an edit can name: `names`, and the nested lists that only some edits are made in. */
export const allNames = [...names, ...kept(NESTED)];
/** Every family an edit over several blocks is made in. */
export const rangeNames = [...names, ...kept(CODE)];
/** Options of a scenario that has nothing to do when none of these families is chosen. */
export const needs = (families) => ({ skip: !families.some((k) => allNames.includes(k)) });
/** The families these edits (of `whileOtherTypes` and `sameEdit`) are made in. */
export const familiesOf = (edits) => edits.flatMap(({ families = names }) => families);
/** A group's key is a family's name, with what tells its group from others of the same family before it. */
export const family = (k) => FAMILIES[k.slice(-3)] ?? NESTED[k.slice(-3)] ?? CODE[k.slice(-3)];
export const isList = (k) => ["bul", "num", "nes", "tod"].includes(k.slice(-3));
export const isCode = (k) => k.slice(-3) === "cod";
export const isHeading = (k) => ["hea", "heb", "hec", "hli"].includes(k.slice(-3));
/** A paragraph where a heading of this family stands: what Enter at its end makes, and what it becomes as plain text. */
export const plainLine = (k) => (k.slice(-3) === "hli" ? "paragraph @0 +" : "paragraph");

/** The two blocks of a family's group: words no other group holds. */
export const first = (k) => `alpha-${k} one-${k} two-${k}`;
export const second = (k) => `beta-${k} three-${k} four-${k}`;
/** What each side types in a group: found once, or not at all, in any text. */
export const typedOnIpad = (k) => `iwords${k}`;
export const typedOnWeb = (k) => `wwords${k}`;
/** The words of the groups themselves. */
export const words = (keys) => keys.flatMap((k) => [...first(k).split(" "), ...second(k).split(" "), `after-${k}`]);

/** The iPad's lines for a group holding blocks with these texts. */
export const lines = (k, ...texts) => texts.map((text, n) => `${family(k).line(n)}: ${family(k).shows?.(text) ?? text}`);
/** The iPad's line for a block of a group without text. */
export const emptyLine = (k) => family(k).line(0);
/** The iPad's lines for the whole page of `everyFamily`: each group as `of(k)` gives it. */
export const whole = (keys, of) => keys.flatMap((k) => [...(family(k).before ?? []).map((line) => `${line}-${k}`), ...of(k), `paragraph: after-${k}`]);

/**
 * A page the browser wrote `content` into, open on the iPad and in the browser. Content stored through the server's API can lack attributes the web's schema gives a default (a numbered
 * list's `start`, a link's `target`), and the browser then writes them whenever it happens to render that block again: a
 * change of its own in the middle of a scenario.
 */
export async function onePage(content, { world, strict } = {}) {
  const w = world?.w ?? (await mixedWorld());
  const ipad = world?.ipad ?? (await w.device(undefined, { strict }));
  const pageId = await w.page([], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await tab.setContent({ type: "doc", content });
  await w.converge(pageId, ipad, tab);
  return { w, ipad, pageId, pane, tab };
}

/** The web's JSON for a group. */
export const group = (k) => family(k).group([first(k), second(k)], k);

/**
 * What a copy on the iPad puts on the pasteboard, by key: `texts(k)` as lines of the key's family (of plain paragraphs
 * for code, which takes the text alone), with the words in bold that start with `bold`, each word there once on the page.
 * The copy starts after the first word of the first line and ends before the last word of the last one. They are copied
 * from a page of their own.
 */
export async function copiedOnIpad({ w, ipad }, keys, texts, bold) {
  const source = await onePage(
    keys.flatMap((k) => [...(isCode(k) ? FAMILIES.par : family(k)).group(texts(k), k), paragraph(`after-${k}`)]),
    { world: { w, ipad } },
  );
  const { pane, tab } = source;
  const copied = {};
  for (const k of keys) {
    for (const word of isCode(k) ? [] : texts(k).flatMap((line) => line.split(" "))) {
      if (!word.startsWith(bold)) continue;
      const range = { from: at(pane, word, pane.find(word, true).offset), to: at(pane, word) };
      applied(pane.batch([{ type: "toggleMark", range, mark: { type: "bold" } }]));
    }
    const [first, last] = [texts(k)[0].split(" ")[0], texts(k).at(-1).split(" ").at(-1)];
    copied[k] = pane.copy({ from: at(pane, first), to: at(pane, last, pane.find(last, true).offset) });
  }
  // Nothing of this page is on its way any more when the caller holds the iPad's edits back.
  await w.converge(source.pageId, ipad, tab);
  pane.close();
  await tab.close();
  return copied;
}

/** A page with a group for each key, each group followed by a paragraph that keeps it apart from the next. */
export async function everyFamily(keys = names, options) {
  const world = await onePage(
    keys.flatMap((k) => [...group(k), paragraph(`after-${k}`)]),
    options,
  );
  expect(shown(world.pane.blocks())).toEqual(whole(keys, (k) => lines(k, first(k), second(k))));
  return world;
}

export const applied = (acks) => expect(acks.map(({ status, reason }) => reason ?? status)).toEqual(acks.map(() => "applied"));

/** The iPad's edits, by the text they are made at. */
export const onIpad = {
  delete(pane, text) {
    const { block, offset } = pane.find(text);
    return pane.batch([{ type: "delete", range: { from: { block: block.ref, offset: offset - text.length }, to: { block: block.ref, offset } } }]);
  },
  /** `forms`: the structure of what was copied, if it was in an editor of ours. */
  paste(pane, needle, text, forms) {
    const point = at(pane, needle);
    return pane.batch([{ type: "paste", range: { from: point, to: point }, text, ...forms }]);
  },
  setType: (pane, needle, blockType) => pane.batch([{ type: "setBlockType", at: at(pane, needle, 0), blockType }]),
  /** `indent`, `outdent`, `toggleTask` or `toggleCallout`. */
  item: (pane, needle, type) => pane.batch([{ type, at: at(pane, needle, 0) }]),
  /** Move up or Move down, with the caret after `needle` or everything from there to the end of `to` selected. */
  move: (pane, needle, direction, to = needle) => pane.batch([{ type: "moveBlock", range: { from: at(pane, needle), to: at(pane, to) }, direction }]),
  undo: (pane) => pane.batch([{ type: "undo" }]),
  redo: (pane) => pane.batch([{ type: "redo" }]),
};
/** The browser's edits, with its own keys, commands and controls. */
export const onWeb = {
  async delete(tab, text) {
    await tab.selectText(text, text);
    await tab.press("Backspace");
  },
  /** Presses `name` with the caret right after `needle`, or before it. */
  async press(tab, name, needle, { before = false } = {}) {
    await tab.caret(needle, before);
    await tab.press(name);
  },
  async command(tab, needle, name, ...args) {
    await tab.caret(needle, true);
    expect(await tab.command(name, ...args), `${name} in the browser`).toBe(true);
  },
  async paste(tab, needle, text, html) {
    await tab.caret(needle);
    await tab.paste(text, html);
  },
  toggle: (tab, needle) => tab.page.locator("li").filter({ hasText: needle }).locator('input[type="checkbox"]').first().click(),
  /** Runs the editor's `undo` or `redo` until nothing of this browser's own is left to undo or redo. */
  async history(tab, name) {
    for (let steps = 0; await tab.command(name); steps++) if (steps > 100) throw new Error(`The browser's ${name} does not end`);
  },
};

/** Disconnects or connects the browser's collaboration provider, as a lost and returning network would. */
export const provider = (tab, method) =>
  tab.page.evaluate((name) => {
    const editor = document.querySelector(".ProseMirror").editor;
    editor.extensionManager.extensions.find((extension) => extension.name === "collaborationCaret").options.provider[name]();
  }, method);

/**
 * Both sides edit without seeing the other's edit; then each receives it.
 *
 * - "the browser's edit arrives first": the iPad's edit is committed and cannot be sent until the server holds the
 *   browser's.
 * - "the iPad's edit arrives first": the browser is offline while it edits, and connects once the server holds the
 *   iPad's.
 */
export const ORDERS = ["the browser's edit arrives first", "the iPad's edit arrives first"];
export const [BROWSER_FIRST, IPAD_FIRST] = ORDERS;
export async function atOnce({ w, ipad, pageId, tab }, order, { onIpad, onWeb }) {
  if (order === BROWSER_FIRST) {
    w.network.holdUpdates = true;
    await onIpad();
    await ipad.drafts.journal.settled();
    const sent = w.sentRows().length;
    await onWeb();
    await tab.ready();
    expect(w.sentRows().length, "nothing of the iPad's left before the browser's edit arrived").toBe(sent);
    w.network.holdUpdates = false;
    await ipad.sendHeld();
  } else {
    await provider(tab, "disconnect");
    await onWeb();
    await onIpad();
    await ipad.flush();
    expect((await ipad.rows(pageId)).filter((row) => row.acknowledged === 0)).toEqual([]);
    await provider(tab, "connect");
  }
  await w.converge(pageId, ipad, tab);
}

/** The text of a Yjs node and of all in it, with the line breaks of code and none between blocks. */
const textOf = (node) =>
  node instanceof Y.XmlText
    ? node.toDelta().reduce((text, { insert }) => (typeof insert === "string" ? text + insert : text), "")
    : node.toArray().map(textOf).join("");
/** The top-level blocks of a Yjs body as `[name, text]`, to compare with what the browser's editor holds. */
const topLevel = (doc) =>
  doc
    .getXmlFragment("default")
    .toArray()
    .map((node) => [node.nodeName, textOf(node)]);

/**
 * The end of a scenario: the iPad shows `expected`; the server, its stored body, the browser's document and editor,
 * the iPad's model and its replica hold the same Document; every token in `once` is there exactly once on every side;
 * the iPad has nothing unsent and offers nothing as recovery text (or `recovered`); the browser raised no error.
 * `inCards` are tokens inside blocks the iPad shows as cards, whose text is not part of its display.
 */
export async function expectSame({ w, ipad, pageId, pane, tab }, expected, { once = [], inCards = [], recovered } = {}) {
  expect(shown(pane.blocks())).toEqual(expected);
  const texts = { ...(await w.observe(pageId, ipad, pane, tab)), page: await tab.drawn() };
  expectOnceInOrder(
    texts,
    once.map((token) => [token]),
  );
  const { ipadDisplay: _display, ...documents } = texts;
  expectOnceInOrder(
    documents,
    inCards.map((token) => [token]),
  );
  for (const side of ["stored", "browser", "ipadModel", "replica"]) expect(texts[side], side).toBe(texts.server);
  const server = w.serverDoc(pageId);
  expect(await tab.xml()).toBe(server.getXmlFragment("default").toString());
  const text = ([name, value]) => [name, value.replaceAll("\ufffc", "")];
  expect((await tab.blocks()).map(text)).toEqual(topLevel(server).map(text));
  expect((await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0)).toEqual([]);
  expect(await ipad.recovered(pageId)).toBe(recovered);
  expect(w.web.errors).toEqual([]);
}

/**
 * Edits in every family while the other side types in the same block, both ways on one page. Each of `edits` gets a
 * group of its own in each of its `families`, twice: in one the iPad makes the edit and the browser types, in the other
 * the browser makes it and the iPad types. An edit's `ipad` and `web` each give
 *
 * - `edit`: the edit, by the group's key;
 * - `typing`: the text of the group the other side types right after, meanwhile;
 * - `lines`: how the group ends, by its key and what was typed.
 *
 * With `copies`, the lines a copy is made of by the group's key (`copiedOnIpad`), `edit` gets that copy as well.
 *
 * Everything of `expectSame` holds in any case for the text that is on the page. Returns the typed words that are
 * nowhere: none, when no edit is lost.
 */
export const whileOtherTypes = (order, ...edits) => editsAndTyping(order, edits, { sides: ["ipad", "web"] });
/**
 * The same with the browser's edits alone: the iPad types and does nothing else on the page. A batch of the iPad's with
 * a move of its own makes it read before it sends, also without strict updates; typing alone does not.
 */
export const whileIpadOnlyTypes = (order, { strict }, ...edits) => editsAndTyping(order, edits, { sides: ["web"], strict });
async function editsAndTyping(order, edits, { sides, strict }) {
  const groups = edits.flatMap(({ families = names, ipad, web }, n) =>
    families
      .filter((k) => allNames.includes(k))
      .flatMap((k) => [
        { key: `${"abcdefghi"[n]}i${k}`, by: "ipad", ...ipad },
        { key: `${"abcdefghi"[n]}w${k}`, by: "web", ...web },
      ])
      .filter(({ by }) => sides.includes(by)),
  );
  for (const group of groups) group.typed = group.by === "ipad" ? typedOnWeb(group.key) : typedOnIpad(group.key);
  const keys = groups.map(({ key }) => key);
  const world = await everyFamily(keys, { strict });
  const { pane, tab } = world;
  const copying = groups.filter(({ copies }) => copies);
  const linesOf = (k) => copying.find(({ key }) => key === k).copies(k);
  const copied = copying.length
    ? await copiedOnIpad(
        world,
        copying.map(({ key }) => key),
        linesOf,
        "bold",
      )
    : {};
  await atOnce(world, order, {
    onIpad: () => {
      for (const { key, by, edit, typing, typed } of groups) applied(by === "ipad" ? edit(pane, key, copied[key]) : pane.typeAt(typing(key), ` ${typed}`));
    },
    onWeb: async () => {
      for (const { key, by, edit, typing, typed } of groups) await (by === "web" ? edit(tab, key, copied[key]) : tab.typeAt(typing(key), ` ${typed}`));
    },
  });
  const text = world.w.serverText(world.pageId);
  const lost = groups.map(({ typed }) => typed).filter((typed) => !text.includes(typed));
  const of = (k) => {
    const group = groups.find(({ key }) => key === k);
    return group.lines(k, group.typed).map((line) => (lost.includes(group.typed) ? line.replace(` ${group.typed}`, "") : line));
  };
  await expectSame(world, whole(keys, of), { once: [...words(keys), ...groups.map(({ typed }) => typed)].filter((token) => !lost.includes(token)) });
  return lost;
}

/** A line of the iPad's display without its number, if it is an item of a numbered list. */
export const unnumbered = (line) => line.replace(/^(ordered @\d+) \d+\./, "$1");

/**
 * The same edit on both sides at the same moment: each of `edits` in a group of its own in each of its families, with
 * `ipad` and `web` by the group's key and `lines` as in `whileOtherTypes`. Returns
 *
 * - `wrong`: the words of the page that show more or less than once, with their count; none, when nothing is lost or
 *   doubled;
 * - `empty`: the group's key and the iPad's line for each line without text. Both blocks the two sides made can stay,
 *   one of them empty, above or below the text, as Yjs orders the two. So a numbered list's lines are compared, and
 *   returned here, without their numbers.
 */
export async function sameEdit(order, ...edits) {
  const groups = edits.flatMap(({ families = names, ...edit }, n) =>
    families.filter((k) => allNames.includes(k)).map((k) => ({ key: `${"abcdefghi"[n]}s${k}`, gone: () => [], ...edit })),
  );
  const keys = groups.map(({ key }) => key);
  const world = await everyFamily(keys);
  await atOnce(world, order, {
    onIpad: () => {
      for (const { key, ipad } of groups) applied(ipad(world.pane, key));
    },
    onWeb: async () => {
      for (const { key, web } of groups) await web(world.tab, key);
    },
  });
  const text = world.w.serverText(world.pageId);
  // Two callouts made at once stand side by side, the empty one above or below: Yjs orders them by the random client IDs.
  const alone = (line) => unnumbered(line).replace("~~", "~");
  const gone = groups.flatMap(({ key, gone }) => gone(key));
  const wrong = words(keys)
    .map((word) => [word, count(text, word)])
    .filter(([word, times]) => times !== (gone.includes(word) ? 0 : 1));
  if (!wrong.length) {
    const filled = (all) => all.filter((line) => line.includes(": ")).map(alone);
    expect(filled(shown(world.pane.blocks()))).toEqual(filled(whole(keys, (k) => groups.find(({ key }) => key === k).lines(k))));
  }
  await expectSame(world, shown(world.pane.blocks()), {
    once: words(keys).filter((word) => !gone.includes(word) && !wrong.some(([doubled]) => doubled === word)),
  });
  const empty = [];
  let group = 0;
  for (const line of shown(world.pane.blocks())) {
    if (line === `paragraph: after-${keys[group]}`) group++;
    else if (!line.includes(": ") && group < keys.length) empty.push([keys[group], alone(line)]);
  }
  return { wrong, empty };
}

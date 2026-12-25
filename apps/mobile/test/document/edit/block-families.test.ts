import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { bindDocument, DOCUMENT_FIELD, type Block as ModelBlock } from "../../../src/reuse/document";
import { readCard } from "../../../src/document/edit/describe";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { blockText, isAtom, type Block, type Edit } from "../../../src/document/input/protocol";
import { readBlocks, type ReadBlock } from "../../../src/document/read/model";
import { readReferenceDocument } from "../../../src/library/document";
import { remember } from "../../runtime/documentFixtures";
import { bytes, contentDocument, editing, editorFamilies, loadDocument, point, range, releasedPeer } from "./helpers";

/**
 * The blocks the editor shows as cards today, one case each, from the bytes the web's own editor writes (generated in
 * `apps/web/test/documentModelFixtures.test.ts`; how each shows in the editor is in `golden/`): what the model reads
 * them as, and that no edit beside one changes a byte of it. A block that becomes editable leaves the first list, and
 * its cases get edits of their own, as callouts, code blocks and toggles have.
 */
const CARDS = ["linkCards", "contents"] as const;
type Family = keyof typeof editorFamilies;
/** Blocks this app does not fully know: each with an attribute it has never heard of, on the page and in a list item. */
function strange(block: (text: string) => ContentNode) {
  const { node, paragraph } = content;
  return contentDocument([
    ...[paragraph(null, "Above"), block("Follow the river."), paragraph(null, "Between")],
    node("bulletList", {}, node("listItem", {}, paragraph(null, "First day"), block("Camp.")), node("listItem", {}, paragraph(null, "Second day"))),
    paragraph(null, "Below"),
  ]);
}
const strangeCallouts = () =>
  strange((text) => content.node("callout", { emoji: "🧭", color: "blue", tone: "loud" }, content.paragraph(null, text), content.paragraph(null, "More")));
const strangeToggles = () =>
  strange((text) =>
    content.node(
      "details",
      { level: 2, tone: "loud" },
      content.node("detailsSummary", {}, content.text(text)),
      content.node("detailsContent", {}, content.paragraph(null, "Held")),
    ),
  );
const strangeCode = () => strange((text) => content.node("codeBlock", { language: "python", tone: "loud" }, content.text(`${text}\nreturn`)));

/** The model's reading: a text block by its name, a container with its children, an opaque block with the reason. */
type Read = string | [string, ...Read[]];
function reading(blocks: readonly ModelBlock[]): Read[] {
  return blocks.map((block): Read => {
    if (block.kind === "opaque-block") return `opaque ${block.name}: ${block.reason}`;
    return block.kind === "text-block" ? block.name : [block.name, ...reading(block.children)];
  });
}
function modelReads(name: Family) {
  const doc = loadDocument(bytes(editorFamilies[name]), 900);
  const binding = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD));
  const blocks = binding.project().blocks;
  binding.destroy();
  return blocks;
}

describe("what the model reads each block as", () => {
  const unknown = (name: string) => `opaque ${name}: unknown-node`;
  const line = "paragraph";
  test("callouts are known with all they hold, also in a list item and in each other", () => {
    const packing: Read[] = [
      ["bulletList", ["listItem", line, ["orderedList", ["listItem", line], ["listItem", line]]], ["listItem", line]],
      ["taskList", ["taskItem", line], ["taskItem", line]],
    ];
    expect(reading(modelReads("callouts"))).toEqual([
      ...[line, ["callout", line, line], line, ["callout", line], line, ["callout", line], line, ["callout", "heading", ...packing]],
      ...[line, ["bulletList", ["listItem", line, ["callout", line]], ["listItem", line]]],
      ...[line, ["callout", line, ["callout", line], line], line],
    ]);
  });
  test.each([
    ["callout", strangeCallouts],
    ["codeBlock", strangeCode],
    ["details", strangeToggles],
  ] as const)("a %s with an attribute the model does not know is opaque, whatever it holds", (name, make) => {
    const doc = make();
    const strange = `opaque ${name}: unknown-attribute`;
    expect(reading(bindDocument(doc.getXmlFragment(DOCUMENT_FIELD)).project().blocks)).toEqual([
      ...[line, strange, line, ["bulletList", ["listItem", line, strange], ["listItem", line]], line],
    ]);
  });
  /** A toggle with its title and what it holds. */
  const toggle = (...held: Read[]): Read => ["details", "detailsSummary", ["detailsContent", ...held]];
  test("toggles are known with their title and all they hold, also in a list item and in each other", () => {
    expect(reading(modelReads("toggles"))).toEqual([
      ...[line, toggle(line), line, toggle(line, line), line, toggle(line), line, toggle(line), line, toggle(line)],
      ...[line, toggle(line, toggle(line), line), line, ["orderedList", ["listItem", line, toggle(line)], ["listItem", line]]],
      ...[line, toggle(line), line],
    ]);
  });
  test("code blocks are blocks of text", () => {
    const code = "codeBlock";
    expect(reading(modelReads("code"))).toEqual([line, code, line, code, line, code, line, code, line, code, line, code, line]);
  });
  test("link cards are opaque", () => {
    const cards = unknown("linkCards");
    expect(reading(modelReads("linkCards"))).toEqual([line, cards, line, cards, line, cards, line]);
  });
  test("a table of contents is opaque, the headings and toggle headings around it known", () => {
    expect(reading(modelReads("contents"))).toEqual([
      ...["heading", unknown("tableOfContents"), line, "heading"],
      ...[toggle("heading", line), toggle(line), "heading", "heading", line],
    ]);
  });
  test("a group mention is a known atom, with every attribute the web stores", () => {
    const blocks = modelReads("mentions");
    expect(reading(blocks)).toEqual([line, line, ["taskList", ["taskItem", line]], line]);
    const team = (id: string) => ({ id, userId: null, groupId: "group-id", name: "Field team", by: "writer" });
    expect(mentions(blocks)).toEqual([
      team("group-mention"),
      team("group-first"),
      { id: "person", userId: "reader", groupId: null, name: "Reader", by: "writer" },
      team("group-last"),
      team("group-task"),
    ]);
  });
});

/** The attributes of every mention the model reads, in the page's order. */
function mentions(blocks: readonly ModelBlock[]): unknown[] {
  return blocks.flatMap((block) => {
    if (block.kind === "block") return mentions(block.children);
    return block.kind === "text-block" ? block.inline.flatMap((part) => (part.kind === "inline-atom" ? [part.attrs] : [])) : [];
  });
}

/** The elements the model does not know, wherever they are. */
function opaqueElements(parent: Y.XmlFragment | Y.XmlElement): Y.XmlElement[] {
  const names = ["linkCards", "tableOfContents"];
  return parent.toArray().flatMap((child) => {
    if (!(child instanceof Y.XmlElement)) return [];
    return names.includes(child.nodeName) || child.getAttribute("tone") ? [child] : opaqueElements(child);
  });
}

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((stop) => stop()));

function open(name: Family | (() => Y.Doc)) {
  const doc = typeof name === "function" ? name() : loadDocument(bytes(editorFamilies[name]), 901);
  const session = editing(doc, { trailingParagraph: true });
  const released = releasedPeer(session.context);
  cleanup.push(() => {
    released.destroy();
    session.destroy();
  });
  return { session, released };
}

/** The edits a person can make right before a card, on it and right after it, against its display at `index`. */
type Beside = (blocks: readonly Block[], index: number) => Edit | undefined;
const before = (blocks: readonly Block[], index: number) => blocks[index - 1]!;
const after = (blocks: readonly Block[], index: number) => blocks.slice(index + 1).find((block) => !isAtom(block));
const end = (block: Block) => point(block.ref, blockText(block).length);
const start = (block: Block) => point(block.ref, 0);
const all = (block: Block) => range(block.ref, 0, blockText(block).length);
/** An edit of the block right after the card, when it is text: another card can stand there. */
const below =
  (edit: (block: Block) => Edit): Beside =>
  (blocks, index) => {
    const next = blocks[index + 1];
    return next && !isAtom(next) ? edit(next) : undefined;
  };
const above =
  (edit: (block: Block) => Edit): Beside =>
  (blocks, index) =>
    isAtom(before(blocks, index)) ? undefined : edit(before(blocks, index));
const EDITS: Record<string, Beside> = {
  "above: typing at the end": above((block) => ({ type: "insert", at: end(block), text: " typed" })),
  "above: Enter at the end": above((block) => ({ type: "split", at: end(block) })),
  "above: Enter in the middle": above((block) => ({ type: "split", at: point(block.ref, 3) })),
  "above: deleting all its text": above((block) => ({ type: "delete", range: all(block) })),
  "above: bold": above((block) => ({ type: "toggleMark", range: all(block), mark: { type: "bold" } })),
  "above: heading 2": above((block) => ({ type: "setBlockType", at: start(block), blockType: "heading2" })),
  "above: plain text": above((block) => ({ type: "setBlockType", at: start(block), blockType: "paragraph" })),
  "above: to-do": above((block) => ({ type: "setBlockType", at: start(block), blockType: "task" })),
  "above: indent": above((block) => ({ type: "indent", at: start(block) })),
  "above: outdent": above((block) => ({ type: "outdent", at: start(block) })),
  "above: three lines pasted": above((block) => ({ type: "paste", range: { from: end(block), to: end(block) }, text: "\none\ntwo" })),
  "above: a quote": above((block) => ({ type: "insertBlock", at: start(block), blockType: "quote" })),
  "above: forward delete at the end": above((block) => ({ type: "joinForward", at: end(block) })),
  "above: moved down": above((block) => ({ type: "moveBlock", range: { from: end(block), to: end(block) }, direction: "down" })),
  "on it: Enter": (blocks, index) => ({ type: "split", at: start(blocks[index]!) }),
  "on it: typing": (blocks, index) => ({ type: "insert", at: start(blocks[index]!), text: "x" }),
  "on it: heading 2": (blocks, index) => ({ type: "setBlockType", at: start(blocks[index]!), blockType: "heading2" }),
  "on it: a new divider": (blocks, index) => ({ type: "insertBlock", at: start(blocks[index]!), blockType: "divider" }),
  "on it: deleted": (blocks, index) => ({ type: "deleteBlock", block: blocks[index]!.ref }),
  "on it: moved up": (blocks, index) => ({ type: "moveBlock", range: all(blocks[index]!), direction: "up" }),
  "on it: moved down": (blocks, index) => ({ type: "moveBlock", range: all(blocks[index]!), direction: "down" }),
  "over it: deleted with text on both sides": (blocks, index) => {
    const next = after(blocks, index);
    return next && !isAtom(before(blocks, index))
      ? { type: "delete", range: { from: point(before(blocks, index).ref, 1), to: point(next.ref, 0) } }
      : undefined;
  },
  "below: Backspace at the start": below((block) => ({ type: "joinBackward", at: start(block) })),
  "below: typing at the start": below((block) => ({ type: "insert", at: start(block), text: "typed " })),
  "below: Enter at the start": below((block) => ({ type: "split", at: start(block) })),
  "below: heading 2": below((block) => ({ type: "setBlockType", at: start(block), blockType: "heading2" })),
  "below: numbers": below((block) => ({ type: "setBlockType", at: start(block), blockType: "ordered" })),
  "below: indent": below((block) => ({ type: "indent", at: start(block) })),
  "below: moved up": below((block) => ({ type: "moveBlock", range: all(block), direction: "up" })),
};

/** What each edit beside the card at `index` answers; every one of them, and its undo, must leave every card's bytes. */
function outcomes(name: Family | (() => Y.Doc), index: number) {
  const results: Record<string, string> = {};
  for (const [title, beside] of Object.entries(EDITS)) {
    const { session, released } = open(name);
    const opaque = opaqueElements(session.doc.getXmlFragment(DOCUMENT_FIELD));
    expect(opaque).toHaveLength(session.replica.blocks.filter(({ kind }) => kind === "card").length);
    expect(opaque).not.toHaveLength(0);
    const stored = opaque.map(remember);
    const unchanged = (when: string) => {
      for (const doc of [session.doc, released.peer]) {
        for (const same of stored) expect(() => same(doc), `card ${index}, ${title}, ${when}`).not.toThrow();
        expect(opaqueElements(doc.getXmlFragment(DOCUMENT_FIELD))).toHaveLength(opaque.length);
      }
    };
    // A contents card lists the page's headings, which the edit can change: `verify` checks what it shows then.
    const cards = () =>
      session.replica.blocks.flatMap(({ kind, label, preview }) => (kind === "card" ? [[label, label === "Table of contents" ? "headings" : preview]] : []));
    const shown = cards();
    const edit = beside(session.replica.blocks, index);
    if (!edit) continue;
    const texts = session.texts();
    const ack = session.edit(edit);
    results[title] = ack.status === "applied" ? "applied" : ack.reason;
    session.refreshCards();
    session.verify();
    released.check();
    unchanged("the edit");
    expect(cards()).toEqual(shown);
    if (ack.status !== "applied") {
      expect(released.updates, title).toBe(0);
      expect(session.texts()).toEqual(texts);
      continue;
    }
    if (!released.updates) continue;
    expect(session.edit({ type: "undo" }), title).toMatchObject({ status: "applied" });
    session.refreshCards();
    session.verify();
    released.check();
    unchanged("the undo");
    expect(session.texts()).toEqual(texts);
  }
  return results;
}

/** Beside a card between two lines of the page: what is refused would move, join or delete it, or has no list to act in. */
const ON_THE_PAGE: Record<string, string> = {
  ...Object.fromEntries(Object.keys(EDITS).map((title) => [title, "applied"])),
  "above: indent": "unsupported",
  "above: outdent": "unsupported",
  "above: forward delete at the end": "protected",
  "on it: typing": "protected",
  "on it: heading 2": "protected",
  "on it: deleted": "protected",
  "over it: deleted with text on both sides": "protected",
  "below: Backspace at the start": "protected",
  "below: indent": "unsupported",
};
/** Beside a card in a list item, the line above being the item's first and the one below the next item's. */
const IN_AN_ITEM: Record<string, string> = {
  ...ON_THE_PAGE,
  // These would copy the item, and the card with it.
  "above: Enter at the end": "protected",
  "above: Enter in the middle": "protected",
  "above: three lines pasted": "protected",
  "above: plain text": "protected",
  "above: indent": "protected",
  "above: outdent": "protected",
  // These would copy the whole list, and the card with it.
  "above: to-do": "protected",
  "below: numbers": "protected",
  "above: heading 2": "unsupported",
  // As on the web: an item starts with a line of its own.
  "above: a quote": "unsupported",
  "on it: Enter": "unsupported",
  // The next item's line goes to the end of this item, after the card.
  "below: Backspace at the start": "applied",
  "below: heading 2": "unsupported",
  "below: indent": "applied",
};

describe("an edit beside a block the model does not know leaves its bytes", () => {
  const expected: Record<(typeof CARDS)[number], Record<number, Record<string, string>>> = {
    linkCards: { 1: ON_THE_PAGE, 3: ON_THE_PAGE, 5: ON_THE_PAGE },
    contents: { 1: ON_THE_PAGE },
  };
  test.each(CARDS)("%s", (name) => {
    const { session } = open(name);
    const cards = session.replica.blocks.flatMap((block, index) => (block.kind === "card" ? [index] : []));
    expect(Object.fromEntries(cards.map((index) => [index, outcomes(name, index)]))).toEqual(expected[name]);
  });
  test.each([
    ["callouts", strangeCallouts],
    ["code blocks", strangeCode],
    ["toggles", strangeToggles],
  ] as const)("%s with an attribute the model does not know", (_name, make) => {
    const { session } = open(make);
    const cards = session.replica.blocks.flatMap((block, index) => (block.kind === "card" ? [index] : []));
    expect(cards).toEqual([1, 4]);
    expect(outcomes(make, 1)).toEqual(ON_THE_PAGE);
    expect(outcomes(make, 4)).toEqual(IN_AN_ITEM);
  });

  const line = (index: number) => (blocks: readonly Block[]) => blocks[index]!;
  const [first, second, todo, last] = [0, 1, 2, 3].map(line);
  const LINE_EDITS: Record<string, (blocks: readonly Block[]) => Edit> = {
    "typing right before it": (blocks) => ({ type: "insert", at: point(first(blocks).ref, 4), text: "the " }),
    "typing right after it": (blocks) => ({ type: "insert", at: point(first(blocks).ref, 5), text: "s" }),
    "Enter right after it": (blocks) => ({ type: "split", at: point(first(blocks).ref, 5) }),
    "its to-do checked": (blocks) => ({ type: "toggleTask", at: start(todo(blocks)) }),
    "its line in bold": (blocks) => ({ type: "toggleMark", range: all(second(blocks)), mark: { type: "bold" } }),
    "the line below joined to it": (blocks) => ({ type: "joinBackward", at: start(last(blocks)) }),
    // These write a copy of it.
    "Enter right before it": (blocks) => ({ type: "split", at: point(first(blocks).ref, 4) }),
    "Enter between two mentions": (blocks) => ({ type: "split", at: point(second(blocks).ref, 6) }),
    "its line joined to the one above": (blocks) => ({ type: "joinBackward", at: start(second(blocks)) }),
    "its line made a heading": (blocks) => ({ type: "setBlockType", at: start(second(blocks)), blockType: "heading1" }),
    "its line made a bullet": (blocks) => ({ type: "setBlockType", at: start(first(blocks)), blockType: "bullet" }),
    "its to-do made plain text": (blocks) => ({ type: "setBlockType", at: start(todo(blocks)), blockType: "paragraph" }),
  };
  test.each(Object.keys(LINE_EDITS))("a group mention keeps every attribute through an edit of its line, its undo and its redo: %s", (title) => {
    const stored = mentions(modelReads("mentions"));
    expect(stored).toHaveLength(5);
    const { session, released } = open("mentions");
    const run = (edit: Edit) => {
      expect(session.edit(edit)).toMatchObject({ status: "applied" });
      session.verify();
      released.check();
      expect(mentions(session.context.binding.project().blocks)).toEqual(stored);
      return session.texts();
    };
    const before = session.texts();
    const after = run(LINE_EDITS[title]!(session.replica.blocks));
    expect(run({ type: "undo" })).toEqual(before);
    expect(run({ type: "redo" })).toEqual(after);
    expect(run({ type: "undo" })).toEqual(before);
  });
});

describe("a contents card follows the headings the person edits", () => {
  const { heading, node, paragraph } = content;
  function page(...contents: Parameters<typeof contentDocument>[0]) {
    const doc = contentDocument([...contents, heading("one", 1, "First"), paragraph("text", "Below")]);
    const session = editing(doc);
    const at = (word: string) => session.replica.blocks.find((block) => blockText(block).startsWith(word))!;
    const edit = (made: Edit) => {
      session.edit(made);
      session.context.undoManager.stopCapturing();
      const due = session.refreshCards();
      session.verify();
      return due;
    };
    return { session, at, edit, preview: () => session.replica.blocks.find((block) => block.label === "Table of contents")?.preview };
  }
  test.each([
    ["at the root", node("tableOfContents")],
    ["in a list item", node("bulletList", {}, node("listItem", {}, paragraph(null, "Item"), node("tableOfContents")))],
  ])("%s: renamed, added and removed headings, each once a refresh is due", (_where, contents) => {
    const { session, at, edit, preview } = page(contents);
    expect(preview()).toBe("First");
    session.edit({ type: "insert", at: point(at("First").ref, 5), text: " l" });
    expect(preview()).toBe("First");
    edit({ type: "insert", at: point(at("First").ref, 7), text: "ight" });
    expect(preview()).toBe("First light");
    edit({ type: "setBlockType", at: point(at("Below").ref, 0), blockType: "heading2" });
    expect(preview()).toBe("First light\nBelow");
    edit({ type: "undo" });
    expect(preview()).toBe("First light");
    expect(session.refreshCards()).toBe(false);
  });
  test("a page without a contents block refreshes no card after the person's own edits", () => {
    const { at, edit } = page(node("tabsBlock", {}, node("tabsPanel", { title: "Tab" }, paragraph(null, "Note"))));
    expect(edit({ type: "insert", at: point(at("First").ref, 5), text: "x" })).toBe(false);
  });
});

/** The attributes of every callout the document stores, in the page's order, beside the text it holds. */
function callouts(parent: Y.XmlFragment | Y.XmlElement): Record<string, unknown>[] {
  return parent.toArray().flatMap((child) => {
    if (!(child instanceof Y.XmlElement)) return [];
    const inside = callouts(child);
    return child.nodeName === "callout" ? [child.getAttributes(), ...inside] : inside;
  });
}

/** What a person can do on one line, wherever it stands. */
const LINE: Record<string, (block: Block) => Edit> = {
  "typing at the start": (block) => ({ type: "insert", at: start(block), text: "Now: " }),
  "typing at the end": (block) => ({ type: "insert", at: end(block), text: " typed" }),
  "Enter at the start": (block) => ({ type: "split", at: start(block) }),
  "Enter in the middle": (block) => ({ type: "split", at: point(block.ref, Math.min(2, blockText(block).length)) }),
  "Enter at the end": (block) => ({ type: "split", at: end(block) }),
  "Backspace at the start": (block) => ({ type: "joinBackward", at: start(block) }),
  "forward delete at the end": (block) => ({ type: "joinForward", at: end(block) }),
  "all its text deleted": (block) => ({ type: "delete", range: all(block) }),
  bold: (block) => ({ type: "toggleMark", range: all(block), mark: { type: "bold" } }),
  "heading 2": (block) => ({ type: "setBlockType", at: start(block), blockType: "heading2" }),
  bullets: (block) => ({ type: "setBlockType", at: start(block), blockType: "bullet" }),
  "plain text": (block) => ({ type: "setBlockType", at: start(block), blockType: "paragraph" }),
  indent: (block) => ({ type: "indent", at: start(block) }),
  outdent: (block) => ({ type: "outdent", at: start(block) }),
  "three lines pasted": (block) => ({ type: "paste", range: { from: end(block), to: end(block) }, text: "\none\ntwo" }),
  "a new divider": (block) => ({ type: "insertBlock", at: start(block), blockType: "divider" }),
  "the toggle command": (block) => ({ type: "toggleDetails", at: start(block) }),
  "the callout command": (block) => ({ type: "toggleCallout", at: start(block) }),
  "moved up": (block) => ({ type: "moveBlock", range: { from: end(block), to: end(block) }, direction: "up" }),
  "moved down": (block) => ({ type: "moveBlock", range: { from: end(block), to: end(block) }, direction: "down" }),
  "a code block": (block) => ({ type: "setBlockType", at: start(block), blockType: "codeBlock" }),
  "a line break": (block) => ({ type: "insert", at: end(block), text: "\u2028" }),
  "Tab in code": (block) => ({ type: "indentCode", range: all(block) }),
  "Shift-Tab in code": (block) => ({ type: "outdentCode", range: { from: start(block), to: start(block) } }),
  "Shift-Return in code": (block) => ({ type: "exitCode", at: end(block) }),
};

/**
 * One of these edits on each line of a family's page in turn, its undo and its redo. `read`: what must come back with
 * them. `disclosed`: with every toggle of the page open.
 */
function onEveryLine(name: Family, title: string, read: (doc: Y.Doc) => unknown[], allowed: (stored: unknown[]) => unknown[], disclosed = false) {
  const applied: number[] = [];
  const opened = () => {
    const page = open(name);
    for (let index = 0; disclosed && index < page.session.replica.blocks.length; index++) page.session.disclose(index);
    return page;
  };
  const lines = opened().session.replica.blocks.length;
  for (let index = 0; index < lines; index++) {
    const { session, released } = opened();
    const stored = read(session.doc);
    const [before, display] = [session.texts(), session.replica.blocks.map((block) => [block.kind, block.callouts?.length ?? 0])];
    const ack = session.edit(LINE[title]!(session.replica.blocks[index]!));
    session.verify();
    released.check();
    const after = [session.texts(), read(session.doc)];
    // A block may be added, taken off or cut in two; none that is left shows an attribute that is not one of theirs.
    for (const attributes of read(session.doc)) expect([...stored, ...allowed(stored)], `line ${index}`).toContainEqual(attributes);
    if (ack.status !== "applied") {
      expect(after, `line ${index}`).toEqual([before, stored]);
      continue;
    }
    if (!released.updates) continue;
    applied.push(index);
    expect(session.edit({ type: "undo" }), `line ${index}`).toMatchObject({ status: "applied" });
    session.verify();
    expect([session.texts(), read(session.doc)], `line ${index}`).toEqual([before, stored]);
    expect(session.replica.blocks.map((block) => [block.kind, block.callouts?.length ?? 0])).toEqual(display);
    expect(session.edit({ type: "redo" }), `line ${index}`).toMatchObject({ status: "applied" });
    session.verify();
    released.check();
    expect([session.texts(), read(session.doc)], `line ${index}`).toEqual(after);
  }
  return applied;
}

describe("a callout is edited in place", () => {
  const CODE_ONLY = ["Tab in code", "Shift-Tab in code", "Shift-Return in code"];
  test.each(Object.keys(LINE))("%s, on every line: each callout keeps what the web stored on it, and undo and redo give back the page", (title) => {
    const applied = onEveryLine(
      "callouts",
      title,
      (doc) => callouts(doc.getXmlFragment(DOCUMENT_FIELD)),
      () => [{ emoji: "💡" }],
    );
    if (CODE_ONLY.includes(title)) expect(applied).toHaveLength(0);
    else expect(applied).not.toHaveLength(0);
  });
  test("a callout the edits do not take off stays one, with its attributes, however its lines change", () => {
    const { session } = open("callouts");
    const read = () => callouts(session.doc.getXmlFragment(DOCUMENT_FIELD))[0];
    const stored = read();
    expect(stored).toEqual({ emoji: "🧭", color: "blue-bg", blockId: "callout-id" });
    const at = (index: number) => start(session.replica.blocks[index]!);
    const steps: (() => Edit)[] = [
      () => ({ type: "insert", at: at(2), text: "Second" }),
      () => ({ type: "split", at: end(session.replica.blocks[2]!) }),
      () => ({ type: "insert", at: at(3), text: "Third" }),
      () => ({ type: "setBlockType", at: at(3), blockType: "bullet" }),
      () => ({ type: "joinBackward", at: at(2) }),
      () => ({ type: "setBlockType", at: at(1), blockType: "heading1" }),
    ];
    for (const step of steps) expect(session.edit(step())).toMatchObject({ status: "applied" });
    session.verify();
    expect(read()).toEqual(stored);
    expect(session.replica.blocks.slice(0, 4).map((block) => [block.kind, blockText(block), block.callouts?.length])).toEqual([
      ["paragraph", "background colour", undefined],
      ["heading1", "Follow the river.Second", 1],
      ["bullet", "Third", 1],
      ["paragraph", "text colour", undefined],
    ]);
  });
});

/** The attributes of every code block the document stores, in the page's order; what one holds must be plain text. */
function codeBlocks(parent: Y.XmlFragment | Y.XmlElement): Record<string, unknown>[] {
  return parent.toArray().flatMap((child) => {
    if (!(child instanceof Y.XmlElement)) return [];
    if (child.nodeName !== "codeBlock") return codeBlocks(child);
    for (const text of child.toArray()) {
      expect(text).toBeInstanceOf(Y.XmlText);
      for (const part of (text as Y.XmlText).toDelta() as { insert: unknown; attributes?: object }[]) {
        expect(typeof part.insert).toBe("string");
        expect(Object.keys(part.attributes ?? {})).toEqual([]);
      }
    }
    return [child.getAttributes()];
  });
}

describe("a code block is edited in place", () => {
  test.each(Object.keys(LINE))(
    "%s, on every line: each code block keeps its attributes and holds plain text, and undo and redo give back the page",
    (title) => {
      const applied = onEveryLine(
        "code",
        title,
        (doc) => codeBlocks(doc.getXmlFragment(DOCUMENT_FIELD)),
        () => [{}],
      );
      // No line of this page stands in a list, and no line of its code begins with a space.
      if (["indent", "outdent", "Shift-Tab in code"].includes(title)) expect(applied).toHaveLength(0);
      else expect(applied).not.toHaveLength(0);
    },
  );
  test("a code block keeps its language and its wrapping however its text changes, and its lines are the display's", () => {
    const { session } = open("code");
    const read = () => codeBlocks(session.doc.getXmlFragment(DOCUMENT_FIELD));
    const stored = read();
    const block = () => session.replica.blocks[9]!;
    expect(block()).toMatchObject({ kind: "codeBlock" });
    const steps: (() => Edit)[] = [
      () => ({ type: "insert", at: start(block()), text: "x\u2028" }),
      () => ({ type: "split", at: end(block()) }),
      () => ({ type: "paste", range: { from: end(block()), to: end(block()) }, text: "one\r\n\ttwo" }),
      () => ({ type: "indentCode", range: all(block()) }),
      () => ({ type: "delete", range: range(block().ref, 0, 2) }),
      () => ({ type: "split", at: end(block()) }),
      () => ({ type: "split", at: end(block()) }),
    ];
    const text = blockText(block());
    for (const step of steps) expect(session.edit(step())).toMatchObject({ status: "applied" });
    session.verify();
    const written = `x\u2028${text}\u2028one\u2028\ttwo`.split("\u2028").map((line) => `  ${line}`);
    expect(blockText(block())).toBe(`${written.join("\u2028").slice(2)}\u2028\u2028`);
    expect(session.edit({ type: "split", at: end(block()) })).toMatchObject({ status: "applied", selection: { from: { offset: 0 } } });
    expect([blockText(block()), blockText(session.replica.blocks[10]!)]).toEqual([written.join("\u2028").slice(2), ""]);
    expect(read()).toEqual(stored);
  });
});

/** The attributes of every toggle the document stores, in the page's order; each must be one that a browser takes. */
function toggles(parent: Y.XmlFragment | Y.XmlElement): Record<string, unknown>[] {
  return parent.toArray().flatMap((child) => {
    if (!(child instanceof Y.XmlElement)) return [];
    const inside = toggles(child);
    if (child.nodeName !== "details") return inside;
    const [title, box, ...more] = child.toArray() as Y.XmlElement[];
    expect([title!.nodeName, box!.nodeName, more]).toEqual(["detailsSummary", "detailsContent", []]);
    expect([title!.getAttributes(), box!.getAttributes()]).toEqual([{}, {}]);
    expect(title!.toArray().every((part) => part instanceof Y.XmlText)).toBe(true);
    expect(box!.toArray().length).toBeGreaterThan(0);
    expect(box!.toArray().every((block) => block instanceof Y.XmlElement)).toBe(true);
    return [child.getAttributes(), ...inside];
  });
}

describe("a toggle is edited in place", () => {
  const read = (doc: Y.Doc) => toggles(doc.getXmlFragment(DOCUMENT_FIELD));
  describe.each([
    ["closed", false],
    ["open", true],
  ] as const)("every one %s", (_state, disclosed) => {
    test.each(Object.keys(LINE))("%s, on every line: each toggle stays one a browser takes, and undo and redo give back the page", (title) => {
      const applied = onEveryLine("toggles", title, read, () => [{}], disclosed);
      const none = ["Tab in code", "Shift-Tab in code", "Shift-Return in code"];
      // Each line of this page stands above a toggle, and nothing is joined to a title.
      if (!disclosed) none.push("forward delete at the end");
      if (none.includes(title)) expect(applied).toHaveLength(0);
      else expect(applied).not.toHaveLength(0);
    });
  });
  test("a toggle the edits do not take away keeps its level, its colour and its ID, however its lines change", () => {
    const { session } = open("toggles");
    const stored = read(session.doc);
    expect(stored.slice(0, 2)).toEqual([
      { level: 1, blockId: "toggle-id" },
      { level: 2, color: "green" },
    ]);
    session.disclose(1);
    const at = (index: number) => start(session.replica.blocks[index]!);
    const steps: (() => Edit)[] = [
      () => ({ type: "insert", at: end(session.replica.blocks[1]!), text: " of prey" }),
      () => ({ type: "split", at: end(session.replica.blocks[1]!) }),
      () => ({ type: "insert", at: at(2), text: "Kite" }),
      () => ({ type: "setBlockType", at: at(2), blockType: "bullet" }),
      () => ({ type: "delete", range: { from: point(session.replica.blocks[1]!.ref, 5), to: point(session.replica.blocks[2]!.ref, 0) } }),
      () => ({ type: "toggleMark", range: all(session.replica.blocks[1]!), mark: { type: "italic" } }),
    ];
    for (const step of steps) expect(session.edit(step())).toMatchObject({ status: "applied" });
    session.verify();
    expect(read(session.doc)).toEqual(stored);
    expect(session.texts().slice(0, 4)).toEqual(["heading level 1", "BirdsKite", "Heron", "heading level 2"]);
  });
});

describe("a card's sheet", () => {
  /** The blocks the editor shows as cards, as the read view draws them on the page, in order and without their keys. */
  const drawn = (blocks: readonly ReadBlock[], kinds: readonly ReadBlock["kind"][]): ReadBlock[] =>
    blocks.flatMap((block) => {
      if (block.kind === "list") return block.items.flatMap((item) => drawn(item.children, kinds));
      return kinds.includes(block.kind) ? [block] : [];
    });
  const keyless = (value: unknown) => JSON.parse(JSON.stringify(value, (key, field: unknown) => (key === "key" ? undefined : field))) as unknown;
  const issuer = "https://notes.example.com";
  /** What each card's sheet draws beside what the read view draws in that place. */
  function sheets(name: Family | (() => Y.Doc), ...kinds: ReadBlock["kind"][]) {
    const { session } = open(name);
    const cards = session.replica.blocks.filter((block) => block.kind === "card");
    const stored = typeof name === "function" ? Y.encodeStateAsUpdate(name()) : bytes(editorFamilies[name]);
    const page = drawn(readBlocks(readReferenceDocument(stored), issuer), kinds);
    expect(cards).toHaveLength(page.length);
    return cards.map((card, index) => ({ sheet: keyless(readCard(session.doc, card.ref, issuer)), page: keyless(page[index]) }));
  }
  test.each(["linkCards", "contents"] as const)("%s: draws what the read view draws in the page", (name) => {
    for (const { sheet, page } of sheets(name, name)) expect(sheet).toEqual(page);
  });
  test.each([
    ["code", strangeCode],
    ["toggle", strangeToggles],
  ] as const)("a %s with an attribute the model does not know: draws what the read view draws in the page", (kind, make) => {
    for (const { sheet, page } of sheets(make, kind)) expect(sheet).toEqual(page);
  });
  test("a contents card shows the page's first headings, and its sheet all that the read view lists", () => {
    const [contents] = sheets("contents", "contents");
    expect(contents!.sheet).toMatchObject({ kind: "contents", headings: [{ text: "Field notes" }, {}, {}, {}, {}] });
    expect(contents!.sheet).toEqual(contents!.page);
    expect(open("contents").session.replica.blocks[1]).toMatchObject({ kind: "card", label: "Table of contents", preview: "Field notes\nMorning\nAfternoon" });
  });
});

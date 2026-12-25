import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { bindDocument, DOCUMENT_FIELD, type Block as ModelBlock } from "../../../src/reuse/document";
import { readCard } from "../../../src/document/edit/describe";
import { content } from "../../../src/document/input/prototypeDocument";
import { blockText, isAtom, type Block, type Edit } from "../../../src/document/input/protocol";
import { readBlocks, type ReadBlock } from "../../../src/document/read/model";
import { readReferenceDocument } from "../../../src/library/document";
import { remember } from "../../runtime/documentFixtures";
import { bytes, contentDocument, editing, editorFamilies, loadDocument, point, range, releasedPeer } from "./helpers";

/**
 * The blocks the editor shows as cards today, one case each, from the bytes the web's own editor writes (generated in
 * `apps/web/test/documentModelFixtures.test.ts`; how each shows in the editor is in `golden/`): what the model reads
 * them as, and that no edit beside one changes a byte of it. A block that becomes editable leaves the first list, and
 * its cases get edits of their own.
 */
const CARDS = ["callouts", "toggles", "code", "linkCards", "contents"] as const;
type Family = keyof typeof editorFamilies;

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
  test("callouts are opaque, also in a list item, and the list around one is known", () => {
    const callout = unknown("callout");
    expect(reading(modelReads("callouts"))).toEqual([
      ...[line, callout, line, callout, line, callout, line, callout],
      ...[line, ["bulletList", ["listItem", line, callout], ["listItem", line]]],
      ...[line, callout, line],
    ]);
  });
  test("toggles are opaque, also in a list item, and the list around one is known", () => {
    const toggle = unknown("details");
    expect(reading(modelReads("toggles"))).toEqual([
      ...[line, toggle, line, toggle, line, toggle, line, toggle, line, toggle, line, toggle],
      ...[line, ["orderedList", ["listItem", line, toggle], ["listItem", line]]],
      ...[line, toggle, line],
    ]);
  });
  test("code blocks are opaque", () => {
    const code = unknown("codeBlock");
    expect(reading(modelReads("code"))).toEqual([line, code, line, code, line, code, line, code, line, code, line, code, line]);
  });
  test("link cards are opaque", () => {
    const cards = unknown("linkCards");
    expect(reading(modelReads("linkCards"))).toEqual([line, cards, line, cards, line, cards, line]);
  });
  test("a table of contents and toggle headings are opaque, the headings around them known", () => {
    expect(reading(modelReads("contents"))).toEqual([
      ...["heading", unknown("tableOfContents"), line, "heading"],
      ...[unknown("details"), unknown("details"), "heading", "heading", line],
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
  const names = ["callout", "details", "codeBlock", "linkCards", "tableOfContents"];
  return parent.toArray().flatMap((child) => {
    if (!(child instanceof Y.XmlElement)) return [];
    return names.includes(child.nodeName) ? [child] : opaqueElements(child);
  });
}

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((stop) => stop()));

function open(name: Family) {
  const session = editing(loadDocument(bytes(editorFamilies[name]), 901), { trailingParagraph: true });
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
  "above: a new quote": above((block) => ({ type: "insertBlock", at: start(block), blockType: "quote" })),
  "above: forward delete at the end": above((block) => ({ type: "joinForward", at: end(block) })),
  "on it: Enter": (blocks, index) => ({ type: "split", at: start(blocks[index]!) }),
  "on it: typing": (blocks, index) => ({ type: "insert", at: start(blocks[index]!), text: "x" }),
  "on it: heading 2": (blocks, index) => ({ type: "setBlockType", at: start(blocks[index]!), blockType: "heading2" }),
  "on it: a new divider": (blocks, index) => ({ type: "insertBlock", at: start(blocks[index]!), blockType: "divider" }),
  "on it: deleted": (blocks, index) => ({ type: "deleteBlock", block: blocks[index]!.ref }),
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
};

/** What each edit beside the card at `index` answers; every one of them, and its undo, must leave every card's bytes. */
function outcomes(name: Family, index: number) {
  const results: Record<string, string> = {};
  for (const [title, beside] of Object.entries(EDITS)) {
    const { session, released } = open(name);
    const opaque = opaqueElements(session.doc.getXmlFragment(DOCUMENT_FIELD));
    expect(opaque.length).toBeGreaterThan(1);
    const stored = opaque.map(remember);
    const unchanged = (when: string) => {
      for (const doc of [session.doc, released.peer]) {
        for (const same of stored) expect(() => same(doc), `${name}, card ${index}, ${title}, ${when}`).not.toThrow();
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
  "above: heading 2": "unsupported",
  "above: to-do": "unsupported",
  "on it: Enter": "unsupported",
  // The next item's line goes to the end of this item, after the card.
  "below: Backspace at the start": "applied",
  "below: heading 2": "unsupported",
  "below: numbers": "unsupported",
  "below: indent": "applied",
};
const without = (table: Record<string, string>, ...places: string[]) =>
  Object.fromEntries(Object.entries(table).filter(([title]) => !places.some((place) => title.startsWith(place))));

describe("an edit beside a block the model does not know leaves its bytes", () => {
  const expected: Record<(typeof CARDS)[number], Record<number, Record<string, string>>> = {
    callouts: { 1: ON_THE_PAGE, 3: ON_THE_PAGE, 5: ON_THE_PAGE, 7: ON_THE_PAGE, 10: IN_AN_ITEM, 13: ON_THE_PAGE },
    toggles: {
      ...Object.fromEntries([1, 3, 5, 7, 9, 11, 17].map((index) => [index, ON_THE_PAGE])),
      // The next item is a number already.
      14: { ...IN_AN_ITEM, "below: numbers": "applied" },
    },
    code: Object.fromEntries([1, 3, 5, 7, 9, 11].map((index) => [index, ON_THE_PAGE])),
    linkCards: { 1: ON_THE_PAGE, 3: ON_THE_PAGE, 5: ON_THE_PAGE },
    // The two toggles stand right below each other.
    contents: { 1: ON_THE_PAGE, 4: without(ON_THE_PAGE, "below"), 5: without(ON_THE_PAGE, "above", "over it") },
  };
  test.each(CARDS)("%s", (name) => {
    const { session } = open(name);
    const cards = session.replica.blocks.flatMap((block, index) => (block.kind === "card" ? [index] : []));
    expect(Object.fromEntries(cards.map((index) => [index, outcomes(name, index)]))).toEqual(expected[name]);
  });

  const line = (index: number) => (blocks: readonly Block[]) => blocks[index]!;
  const [first, second, todo, last] = [0, 1, 2, 3].map(line);
  /** Edits of a group mention's line. The first list leaves the mention where it is stored; the second writes a copy of it. */
  const KEEPING: Record<string, (blocks: readonly Block[]) => Edit> = {
    "typing right before it": (blocks) => ({ type: "insert", at: point(first(blocks).ref, 4), text: "the " }),
    "typing right after it": (blocks) => ({ type: "insert", at: point(first(blocks).ref, 5), text: "s" }),
    "Enter right after it": (blocks) => ({ type: "split", at: point(first(blocks).ref, 5) }),
    "its to-do checked": (blocks) => ({ type: "toggleTask", at: start(todo(blocks)) }),
    "its line in bold": (blocks) => ({ type: "toggleMark", range: all(second(blocks)), mark: { type: "bold" } }),
    "the line below joined to it": (blocks) => ({ type: "joinBackward", at: start(last(blocks)) }),
  };
  const COPYING: Record<string, (blocks: readonly Block[]) => Edit> = {
    "Enter right before it": (blocks) => ({ type: "split", at: point(first(blocks).ref, 4) }),
    "Enter between two mentions": (blocks) => ({ type: "split", at: point(second(blocks).ref, 6) }),
    "its line joined to the one above": (blocks) => ({ type: "joinBackward", at: start(second(blocks)) }),
    "its line made a heading": (blocks) => ({ type: "setBlockType", at: start(second(blocks)), blockType: "heading1" }),
    "its line made a bullet": (blocks) => ({ type: "setBlockType", at: start(first(blocks)), blockType: "bullet" }),
    "its to-do made plain text": (blocks) => ({ type: "setBlockType", at: start(todo(blocks)), blockType: "paragraph" }),
  };
  test("a group mention keeps every attribute through edits of its line, also those that copy it", () => {
    const stored = mentions(modelReads("mentions"));
    expect(stored).toHaveLength(5);
    for (const [title, edit] of Object.entries({ ...KEEPING, ...COPYING })) {
      const { session, released } = open("mentions");
      const read = () => mentions(session.context.binding.project().blocks);
      const before = session.texts();
      expect(session.edit(edit(session.replica.blocks)), title).toMatchObject({ status: "applied" });
      session.verify();
      released.check();
      expect(read(), title).toEqual(stored);
      const after = session.texts();
      // Pinned below: an edit that wrote a copy of the mention cannot be undone.
      const kept = title in KEEPING;
      expect(session.edit({ type: "undo" }), title).toMatchObject(kept ? { status: "applied" } : { status: "refused", reason: "protected" });
      session.verify();
      released.check();
      expect(read(), `${title}, undone`).toEqual(stored);
      expect(session.texts(), title).toEqual(kept ? before : after);
    }
  });
  test("undo of an edit that copied an inline item with attributes is refused, and what was done before cannot be undone either", () => {
    const { node, paragraph } = content;
    const items = {
      person: node("userMention", { id: "m", userId: "u", name: "Ada" }),
      group: node("userMention", { id: "m", groupId: "g", name: "Field team" }),
      "page link": node("pageLink", { pageId: "p", title: "Page" }),
      "link chip": node("linkChip", { href: "https://example.com/page", title: "Chip" }),
      date: node("dateMention", { id: "d", date: "2026-03-08" }),
      formula: node("mathInline", { latex: "x" }),
    };
    for (const [name, inline] of Object.entries(items)) {
      const session = editing(contentDocument([paragraph(null, "First"), paragraph(null, "Ask ", inline, " about")]));
      expect(session.edit({ type: "insert", at: point(session.ref(0), 5), text: "x" }), name).toMatchObject({ status: "applied" });
      // The typing is a step of its own.
      session.context.undoManager.stopCapturing();
      expect(session.edit({ type: "setBlockType", at: point(session.ref(1), 0), blockType: "heading1" }), name).toMatchObject({ status: "applied" });
      expect(session.edit({ type: "undo" }), name).toMatchObject({ status: "refused", reason: "protected" });
      expect(session.edit({ type: "undo" }), name).toMatchObject({ status: "refused", reason: "undo-unavailable" });
      expect(session.texts(), name).toEqual(["Firstx", "Ask \ufffc about"]);
      session.destroy();
    }
  });
  test.fails.each(Object.keys(COPYING))("FAULT: undo takes back an edit that copied a mention: %s", (title) => {
    const { session } = open("mentions");
    session.edit(COPYING[title]!(session.replica.blocks));
    expect(session.edit({ type: "undo" })).toMatchObject({ status: "applied" });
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
    const { at, edit } = page(node("callout", {}, paragraph(null, "Note")));
    expect(edit({ type: "insert", at: point(at("First").ref, 5), text: "x" })).toBe(false);
  });
});

describe("a card's sheet", () => {
  /** The blocks the editor shows as cards, as the read view draws them on the page, in order and without their keys. */
  const drawn = (blocks: readonly ReadBlock[]): ReadBlock[] =>
    blocks.flatMap((block) => {
      if (block.kind === "list") return block.items.flatMap((item) => drawn(item.children));
      return ["callout", "toggle", "code", "linkCards", "contents"].includes(block.kind) ? [block] : [];
    });
  const keyless = (value: unknown) => JSON.parse(JSON.stringify(value, (key, field: unknown) => (key === "key" ? undefined : field))) as unknown;
  const issuer = "https://notes.example.com";
  /** What each card's sheet draws beside what the read view draws in that place. */
  function sheets(name: Family) {
    const { session } = open(name);
    const cards = session.replica.blocks.filter((block) => block.kind === "card");
    const page = drawn(readBlocks(readReferenceDocument(bytes(editorFamilies[name])), issuer));
    expect(cards).toHaveLength(page.length);
    return cards.map((card, index) => ({ sheet: keyless(readCard(session.doc, card.ref, issuer)), page: keyless(page[index]) }));
  }
  test.each(["callouts", "toggles", "code", "linkCards", "contents"] as const)("%s: draws what the read view draws in the page", (name) => {
    for (const { sheet, page } of sheets(name)) expect(sheet).toEqual(page);
  });
  test("a contents card shows the page's first headings, and its sheet all that the read view lists", () => {
    const [contents] = sheets("contents");
    expect(contents!.sheet).toMatchObject({ kind: "contents", headings: [{ text: "Field notes" }, {}, {}, {}, {}] });
    expect(contents!.sheet).toEqual(contents!.page);
    expect(open("contents").session.replica.blocks[1]).toMatchObject({ kind: "card", label: "Table of contents", preview: "Field notes\nMorning\nAfternoon" });
  });
});

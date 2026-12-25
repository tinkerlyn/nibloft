import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { hardBreak, type Acknowledgment, type Edit, type Refusal } from "../../../src/document/input/protocol";
import { COPY_LIMIT } from "../../../src/document/edit/controller";
import { canonicalState, contentDocument, editing, point, range } from "./helpers";

/**
 * Toggles in the editor: which one is open is the view's own and never written, what a closed one holds is not on display,
 * and no edit changes what nobody sees. What each key leaves on the page is the model's decision, held against the web's
 * own editor in `apps/web/test/documentModelToggle.test.ts`.
 */

const { text, paragraph, node } = content;
const p = (value: string, ...rest: (ContentNode | string)[]) => paragraph(null, value, ...rest);
const toggle = (title: string, ...held: ContentNode[]) => leveled(null, title, ...held);
const leveled = (level: number | null, title: string, ...held: ContentNode[]) =>
  node(
    "details",
    level ? { level } : {},
    node("detailsSummary", {}, ...(title ? [text(title)] : [])),
    node("detailsContent", {}, ...(held.length ? held : [p("")])),
  );
const callout = (...lines: ContentNode[]) => node("callout", { emoji: "🧭", color: "blue-bg" }, ...lines);
const quote = (...lines: ContentNode[]) => node("blockquote", {}, ...lines);
const bullets = (...items: ContentNode[][]) => node("bulletList", {}, ...items.map((children) => node("listItem", {}, ...children)));
const code = (value: string) => node("codeBlock", {}, text(value));
const card = node("linkCards");
const mention = node("userMention", { id: "m", userId: "u", name: "Ada" });

let sessions: ReturnType<typeof editing>[] = [];
afterEach(() => {
  for (const session of sessions) session.destroy();
  sessions = [];
});

function open(...body: ContentNode[]) {
  const session = editing(contentDocument(body), { trailingParagraph: true });
  sessions.push(session);
  return session;
}
type Session = ReturnType<typeof open>;

/** What a copy of all these lines puts on the pasteboard. */
function copied(...lines: ContentNode[]) {
  const source = open(...lines, p("not copied"));
  const last = source.replica.blocks.length - 2;
  const { fragment } = source.copied({ from: start(source, 0), to: end(source, last) });
  return {
    text: source
      .texts()
      .slice(0, last + 1)
      .join("\n"),
    fragment: fragment!,
  };
}

/** The page as it shows: "▸" before the title of a closed toggle and "▾" before an open one's, two spaces for each toggle around a line. */
const page = (session: Session) =>
  session.replica.blocks.map(({ kind, toggle, toggles = [], label }, index) => {
    const line = kind === "card" ? `[${label}]` : kind === "divider" ? "---" : session.text(index).replaceAll(hardBreak, "|");
    const depth = toggles.length - (toggle ? 1 : 0);
    return "  ".repeat(depth) + (toggle ? (toggle === "open" ? "▾ " : "▸ ") : "") + line;
  });

/** The blocks the Document stores, with the text of each: what is on display or not. */
function stored(session: Session) {
  const visit = (parent: Y.XmlFragment | Y.XmlElement): unknown[] =>
    parent.toArray().map((child) => {
      if (child instanceof Y.XmlText) return (child.toDelta() as { insert: unknown }[]).map(({ insert }) => insert).join("");
      return child instanceof Y.XmlElement ? [child.nodeName, ...visit(child)] : child;
    });
  return visit(session.doc.getXmlFragment(DOCUMENT_FIELD));
}

function applies(session: Session, edit: Edit) {
  const ack = session.edit(edit);
  expect(ack).toMatchObject({ status: "applied" });
  session.verify();
  return ack as Extract<Acknowledgment, { status: "applied" }>;
}

/** A refusal leaves every item of the Document as it was and releases nothing. */
function refuses(session: Session, edit: Edit, reason: Refusal, name?: string) {
  const before = canonicalState(session.doc);
  const shown = page(session);
  let released = 0;
  const stop = session.context.onUpdate(() => released++);
  const ack = session.edit(edit);
  expect(ack).toMatchObject({ status: "refused", reason });
  expect("name" in ack ? ack.name : undefined).toBe(name);
  stop();
  expect(canonicalState(session.doc)).toEqual(before);
  expect(released).toBe(0);
  expect(page(session)).toEqual(shown);
  session.verify();
}

/** Where the caret is left: the block's place and its offset there. */
function caret(session: Session, { selection }: Extract<Acknowledgment, { status: "applied" }>) {
  expect(selection!.from).toEqual(selection!.to);
  return [session.replica.blocks.findIndex(({ ref }) => ref === selection!.from.block), selection!.from.offset];
}
const start = (session: Session, index: number) => point(session.ref(index), 0);
const end = (session: Session, index: number) => point(session.ref(index), session.text(index).length);
/** A selection from one place to another, each a block's place and an offset in it. */
const over = (session: Session, [from, a]: [number, number], [to, b]: [number, number]) => ({
  from: point(session.ref(from), a),
  to: point(session.ref(to), b),
});

/** The element of a line or a title, by its text. */
function find(session: Session, words: string) {
  const visit = (parent: Y.XmlFragment | Y.XmlElement): Y.XmlElement | undefined => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.toArray().some((part) => part instanceof Y.XmlText && part.toString().includes(words))) return child;
      const inside = visit(child);
      if (inside) return inside;
    }
  };
  const found = visit(session.doc.getXmlFragment(DOCUMENT_FIELD));
  if (!found) throw new Error(`No block with ${words}`);
  return found;
}
/** Someone else's change to the Document. */
const elsewhere = (session: Session, change: () => void) => session.doc.transact(change, "a browser");
/** Someone else types behind a word. */
const typedBehind = (session: Session, words: string, typed: string) =>
  elsewhere(session, () => {
    const line = find(session, words).get(0) as Y.XmlText;
    line.insert(line.toString().indexOf(words) + words.length, typed);
  });

describe("what shows", () => {
  test("every toggle is closed at first; opening one shows what it holds, closing it hides that, and nothing is written", () => {
    const session = open(p("above"), toggle("Trip", p("train"), toggle("Bags", p("boots")), p("ferry")), p("below"));
    const before = canonicalState(session.doc);
    session.verify();
    expect(page(session)).toEqual(["above", "▸ Trip", "below"]);
    session.disclose(1);
    session.verify();
    expect(page(session)).toEqual(["above", "▾ Trip", "  train", "  ▸ Bags", "  ferry", "below"]);
    session.disclose(3);
    session.verify();
    expect(page(session)).toEqual(["above", "▾ Trip", "  train", "  ▾ Bags", "    boots", "  ferry", "below"]);
    // The one inside stays as it was while the one around it is closed.
    session.disclose(1, false);
    session.verify();
    expect(page(session)).toEqual(["above", "▸ Trip", "below"]);
    session.disclose(1);
    session.verify();
    expect(page(session)).toEqual(["above", "▾ Trip", "  train", "  ▾ Bags", "    boots", "  ferry", "below"]);
    expect(canonicalState(session.doc)).toEqual(before);
    expect(session.controller.state()).toEqual({ canUndo: false, canRedo: false });
  });

  test("opening an open one, closing a closed one or naming another block sends nothing", () => {
    const session = open(p("above"), toggle("Trip", p("train")), p("below"));
    session.disclose(1, false);
    session.disclose(0);
    session.controller.receive({ type: "disclose", block: "gone", open: true });
    expect(session.deliveries).toEqual([]);
    session.disclose(1);
    session.disclose(1);
    expect(session.deliveries).toHaveLength(1);
  });

  test("a heading toggle's title shows as that heading, with the colour of the toggle, which what it holds has too", () => {
    const session = open(
      node("details", { level: 2, color: "blue" }, node("detailsSummary", {}, text("Plan")), node("detailsContent", {}, p("one"), code("two"))),
      p("below"),
    );
    session.disclose(0);
    session.verify();
    expect(session.block(0)).toMatchObject({ kind: "heading2", color: "blue", toggle: "open", toggles: [{}] });
    expect(session.block(1)).toMatchObject({ kind: "paragraph", color: "blue", toggles: [{}] });
    expect(session.block(1).toggle).toBeUndefined();
    expect(session.block(2)).toMatchObject({ kind: "codeBlock", toggles: [{}] });
    expect(session.block(3)).toEqual({ ref: session.ref(3), kind: "paragraph", runs: [{ text: "below" }] });
  });

  test("in a quote, a callout, a list item and another toggle, and with those in it: each tells what stands around it", () => {
    const session = open(quote(p("q"), toggle("In a quote", callout(p("a")))), bullets([p("item"), toggle("In an item", bullets([p("inner")]))]), p("below"));
    session.disclose(1);
    session.disclose(4);
    session.verify();
    expect(page(session)).toEqual(["q", "▾ In a quote", "  a", "item", "▾ In an item", "  inner", "below"]);
    expect(session.block(1)).toMatchObject({ quote: 1, toggles: [{ quote: 1 }] });
    // The callout stands in the toggle, so its box begins behind the arrow's column.
    expect(session.block(2)).toMatchObject({ quote: 1, toggles: [{ quote: 1 }], callouts: [{ quote: 1, emoji: "🧭", first: true, last: true }] });
    expect(session.block(4)).toMatchObject({ kind: "paragraph", depth: 0, continuation: true, toggle: "open", toggles: [{}] });
    expect(session.block(5)).toMatchObject({ kind: "bullet", depth: 1, marker: "•", toggles: [{}] });
    const around = open(callout(p("c"), toggle("In a callout", p("b"))), p("below"));
    expect(around.block(1)).toMatchObject({ toggles: [{ callouts: 1 }], callouts: [{ last: true }] });
    around.disclose(1);
    around.verify();
    expect(around.block(1).callouts).toEqual([expect.not.objectContaining({ last: true })]);
    expect(around.block(2)).toMatchObject({ callouts: [{ last: true }] });
  });

  test("one the model does not know in full is a card, and so is a block it does not know inside an open one", () => {
    const session = open(
      node("details", { shape: "round" }, node("detailsSummary", {}, text("Odd")), node("detailsContent", {}, p("x"))),
      toggle("Trip", card),
      p(""),
    );
    expect(session.block(0)).toMatchObject({ kind: "card" });
    session.disclose(1);
    session.verify();
    expect(page(session).slice(1)).toEqual(["▾ Trip", expect.stringMatching(/^ {2}\[.+\]$/), ""]);
    expect(session.block(2)).toMatchObject({ kind: "card", toggles: [{}] });
  });
});

describe("the text for a copy", () => {
  const held = (session: Session, index: number) => session.replica.blocks[index]!.preview;

  test("the title of a closed toggle has all that it holds, as it would be copied if it were open", () => {
    const mixed = [
      p("train", mention, " at nine"),
      node("horizontalRule"),
      code("a\nb"),
      node("table", {}, node("tableRow", {}, node("tableCell", {}, p("berth")))),
      toggle("Bags", p("boots"), toggle("Small", p("socks"))),
      quote(p("said"), callout(p("note"))),
    ];
    const session = open(p("above"), toggle("Trip", ...mixed), p("below"));
    expect(held(session, 1)).toBe("train@Ada at nine\n\na\nb\nberth\nBags\nboots\nSmall\nsocks\nsaid\nnote");
    session.disclose(1);
    expect(held(session, 1)).toBeUndefined();
    // The line, the divider, the code, the table and then the toggle in it, which is closed.
    expect(held(session, 6)).toBe("boots\nSmall\nsocks");
    session.disclose(6);
    expect([held(session, 6), held(session, 8)]).toEqual([undefined, "socks"]);
    session.verify();
  });

  test("there is none in an empty one, and a toggle inside a closed one changes it", () => {
    const session = open(toggle("Empty"), toggle("Trip", toggle("Bags", p("boots"))), p("below"));
    expect(held(session, 0)).toBeUndefined();
    typedBehind(session, "boots", " two");
    session.verify();
    expect(held(session, 1)).toBe("Bags\nboots two");
  });

  test("a refusal names the title alone", () => {
    const session = open(p("above"), toggle("Trip", p("train")), p("below"));
    refuses(session, { type: "delete", range: over(session, [0, 1], [2, 1]) }, "closed", "Trip");
  });
});

describe("someone else's changes", () => {
  test("inside a closed toggle they show once it is open; before, only the title changes, which has the text for a copy", () => {
    const session = open(p("above"), toggle("Trip", p("train")), p("below"));
    typedBehind(session, "train", " at nine");
    expect(session.deliveries).toMatchObject([
      { type: "remote", patch: { operations: [{ type: "attributes", block: session.ref(1), style: { toggle: "closed", preview: "train at nine" } }] } },
    ]);
    session.verify();
    expect(page(session)).toEqual(["above", "▸ Trip", "below"]);
    session.disclose(1);
    session.verify();
    expect(page(session)).toEqual(["above", "▾ Trip", "  train at nine", "below"]);
    typedBehind(session, "nine", " sharp");
    session.verify();
    expect(page(session)[2]).toBe("  train at nine sharp");
  });

  test("a card that changed while its toggle was closed is described again as that opens", () => {
    const session = open(toggle("Trip", node("table", {}, node("tableRow", {}, node("tableCell", {}, p("berth"))))), p("below"));
    session.disclose(0);
    expect(session.block(1).preview).toContain("berth");
    session.disclose(0, false);
    typedBehind(session, "berth", " nine");
    session.disclose(0);
    session.verify();
    expect(session.block(1).preview).toContain("berth nine");
  });

  test("a new toggle of theirs is closed, and one they move stays as open as it was", () => {
    const session = open(p("above"), toggle("Trip", p("train")), p("below"));
    session.disclose(1);
    const root = session.doc.getXmlFragment(DOCUMENT_FIELD);
    elsewhere(session, () => {
      const moved = (root.get(1) as Y.XmlElement).clone();
      root.delete(1, 1);
      root.insert(0, [moved]);
      const other = new Y.XmlElement("details");
      const title = new Y.XmlElement("detailsSummary");
      title.insert(0, [new Y.XmlText("New")]);
      const box = new Y.XmlElement("detailsContent");
      box.insert(0, [new Y.XmlElement("paragraph")]);
      other.insert(0, [title, box]);
      root.insert(1, [other]);
    });
    session.verify();
    expect(page(session)).toEqual(["▾ Trip", "  train", "▸ New", "above", "below"]);
  });
});

describe("typing and the keys", () => {
  test("in a title and in what it holds, with marks", () => {
    const session = open(toggle("Trip", p("train")), p("below"));
    applies(session, { type: "insert", at: end(session, 0), text: " north" });
    session.disclose(0);
    applies(session, { type: "insert", at: end(session, 1), text: " at nine" });
    applies(session, { type: "toggleMark", range: range(session.ref(0), 0, 4), mark: { type: "bold" } });
    expect(page(session)).toEqual(["▾ Trip north", "  train at nine", "below"]);
    expect(session.block(0).runs[0]).toEqual({ text: "Trip", marks: [{ type: "bold" }] });
  });

  test("Return in a title: a line in an open toggle, and one below a closed one", () => {
    const session = open(toggle("Trip", p("train")), p("below"));
    expect(caret(session, applies(session, { type: "split", at: point(session.ref(0), 2) }))).toEqual([1, 0]);
    expect(page(session)).toEqual(["▸ Trip", "", "below"]);
    session.disclose(0);
    expect(caret(session, applies(session, { type: "split", at: end(session, 0) }))).toEqual([1, 0]);
    expect(page(session)).toEqual(["▾ Trip", "  ", "  train", "", "below"]);
  });

  test("Return on the empty last line leaves the toggle", () => {
    const session = open(toggle("Trip", p("train"), p("")), p("below"));
    session.disclose(0);
    expect(caret(session, applies(session, { type: "split", at: start(session, 2) }))).toEqual([2, 0]);
    expect(page(session)).toEqual(["▾ Trip", "  train", "", "below"]);
  });

  test("Backspace at the start of a title takes the toggle away, whether it is open or not; undo brings it back as it was", () => {
    const session = open(p("above"), toggle("Trip", p("train"), toggle("Bags", p("boots"))), p("below"));
    expect(caret(session, applies(session, { type: "joinBackward", at: start(session, 1) }))).toEqual([1, 0]);
    expect(page(session)).toEqual(["above", "Trip", "train", "▸ Bags", "below"]);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["above", "▸ Trip", "below"]);
    session.disclose(1);
    session.disclose(3);
    applies(session, { type: "redo" });
    expect(page(session)).toEqual(["above", "Trip", "train", "▾ Bags", "  boots", "below"]);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["above", "▾ Trip", "  train", "  ▾ Bags", "    boots", "below"]);
  });

  test("Backspace on an empty first line goes to the title, and one with text stays as it is", () => {
    const session = open(toggle("Trip", p(""), p("train")), p("below"));
    session.disclose(0);
    expect(caret(session, applies(session, { type: "joinBackward", at: start(session, 1) }))).toEqual([0, 4]);
    expect(page(session)).toEqual(["▾ Trip", "  train", "below"]);
    refuses(session, { type: "joinBackward", at: start(session, 1) }, "unsupported");
  });

  test("Backspace below a toggle: an empty line goes, and the caret to the last text that shows; one with text stays", () => {
    const session = open(toggle("Trip", p("train")), p(""), p("below"));
    expect(caret(session, applies(session, { type: "joinBackward", at: start(session, 1) }))).toEqual([0, 4]);
    expect(page(session)).toEqual(["▸ Trip", "below"]);
    refuses(session, { type: "joinBackward", at: start(session, 1) }, "unsupported");
    applies(session, { type: "undo" });
    session.disclose(0);
    expect(caret(session, applies(session, { type: "joinBackward", at: start(session, 2) }))).toEqual([1, 5]);
    expect(page(session)).toEqual(["▾ Trip", "  train", "below"]);
  });

  test("forward Delete: an empty line above a toggle goes, and the caret to the title; nothing is joined to a title", () => {
    const session = open(p("above"), p(""), toggle("Trip", p("train")), p("below"));
    expect(caret(session, applies(session, { type: "joinForward", at: start(session, 1) }))).toEqual([1, 0]);
    expect(page(session)).toEqual(["above", "▸ Trip", "below"]);
    refuses(session, { type: "joinForward", at: end(session, 0) }, "unsupported");
    refuses(session, { type: "joinForward", at: end(session, 1) }, "unsupported");
    session.disclose(1);
    refuses(session, { type: "joinForward", at: end(session, 1) }, "unsupported");
  });

  test("an empty line in a list is not taken for one above the toggle that follows the list", () => {
    const session = open(bullets([p("one")], [p("")]), toggle("Trip", p("train")), p("below"));
    refuses(session, { type: "joinForward", at: start(session, 1) }, "unsupported");
  });

  test("a line break: none in a title; pasted there, or typed over text, a space stands for it", () => {
    const session = open(toggle("Trip", p("train")), p("below"));
    refuses(session, { type: "insert", at: end(session, 0), text: hardBreak }, "unsupported");
    applies(session, { type: "insert", at: end(session, 0), text: ` a${hardBreak}b` });
    applies(session, { type: "paste", range: range(session.ref(0), 0), text: `x${hardBreak}y ` });
    expect(page(session)).toEqual(["▸ x y Trip a b", "below"]);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["▸ Trip", "below"]);
  });

  test("several lines pasted into a title: as if Return were pressed between them", () => {
    const session = open(toggle("Trip", p("train")), p("below"));
    applies(session, { type: "paste", range: range(session.ref(0), 4), text: " a\nb\nc" });
    expect(page(session)).toEqual(["▸ Trip a", "b", "c", "below"]);
    applies(session, { type: "undo" });
    session.disclose(0);
    applies(session, { type: "paste", range: range(session.ref(0), 0, 4), text: "\n\na\nb" });
    expect(page(session)).toEqual(["▾ ", "  ", "  a", "  b", "  train", "below"]);
  });

  test("a line that was copied goes into a title with its marks, and a break in it is a space", () => {
    const session = open(toggle("Trip", p("train")), p("below"));
    applies(session, { type: "paste", range: range(session.ref(0), 2), ...copied(p("", text("x", "bold"), "y")) });
    expect(page(session)).toEqual(["▸ Trxyip", "below"]);
    expect(session.block(0).runs.map(({ text, marks }) => [text, marks?.length ?? 0])).toEqual([
      ["Tr", 0],
      ["x", 1],
      ["yip", 0],
    ]);
    applies(session, { type: "undo" });
    applies(session, { type: "paste", range: range(session.ref(0), 4), ...copied(p(" x", node("hardBreak"), "y")) });
    expect(page(session)).toEqual(["▸ Trip x y", "below"]);
  });

  test.each([
    ["lines", [p("x"), p("y")]],
    ["a list", [bullets([p("x")], [p("y")])]],
    ["a quote", [quote(p("x"), p("y"))]],
    ["code", [code("x"), p("y")]],
  ])("%s copied and pasted into a title go in as text: the toggle keeps its title and what it holds", (_, lines) => {
    const session = open(toggle("Trip", p("train")), p("below"));
    applies(session, { type: "paste", range: range(session.ref(0), 4), ...copied(...lines) });
    expect(page(session)).toEqual(["▸ Tripx", "y", "below"]);
    session.disclose(0);
    expect(page(session)).toEqual(["▾ Tripx", "  train", "y", "below"]);
    applies(session, { type: "undo" });
    applies(session, { type: "paste", range: range(session.ref(0), 4), ...copied(...lines) });
    expect(page(session)).toEqual(["▾ Tripx", "  y", "  train", "below"]);
  });

  test("what is copied goes into what a toggle holds as it does into a line anywhere, and all of it is one undo step", () => {
    const [inside, outside] = [open(toggle("Trip", p("ab"), p("train")), p("below")), open(p("ab"), p("train"), p("below"))];
    inside.disclose(0);
    for (const lines of [[p("x")], [p("x"), p("y")], [bullets([p("x")], [p("y")])], [p("x"), quote(p("y"), p("z")), code("c"), p("d")]]) {
      const paste = copied(...lines);
      for (const at of [0, 1, 2]) {
        applies(inside, { type: "paste", range: range(inside.ref(1), at), ...paste });
        applies(outside, { type: "paste", range: range(outside.ref(0), at), ...paste });
        expect(stored(inside)).toEqual([
          ["details", ["detailsSummary", "Trip"], ["detailsContent", ...stored(outside).slice(0, -1)]],
          ["paragraph", "below"],
        ]);
        for (const session of [inside, outside]) applies(session, { type: "undo" });
        expect(page(inside)).toEqual(["▾ Trip", "  ab", "  train", "below"]);
      }
    }
  });

  test("a mention does not go into a title, and a block type but Text does not either", () => {
    const session = open(toggle("Trip @", p("train")), p("below"));
    const inline = JSON.stringify({ name: "userMention", attrs: { id: "m", userId: "u", name: "Ada" } });
    refuses(session, { type: "insertInline", range: range(session.ref(0), 5, 6), expected: "@", inline }, "unsupported");
    for (const blockType of ["heading1", "bullet", "task", "codeBlock"] as const) {
      refuses(session, { type: "setBlockType", at: start(session, 0), blockType }, "unsupported");
    }
    refuses(session, { type: "toggleCallout", at: start(session, 0) }, "unsupported");
    refuses(session, { type: "insertBlock", at: start(session, 0), blockType: "quote" }, "unsupported");
    expect(caret(session, applies(session, { type: "setBlockType", at: point(session.ref(0), 3), blockType: "paragraph" }))).toEqual([0, 3]);
    expect(page(session)).toEqual(["Trip @", "train", "below"]);
  });
});

describe("the menu's Toggle", () => {
  test("makes one of a line, open and with the caret in its title, and a line of a title again", () => {
    const session = open(p("above"), p("Trip"), p("below"));
    expect(caret(session, applies(session, { type: "toggleDetails", at: point(session.ref(1), 2) }))).toEqual([1, 4]);
    expect(page(session)).toEqual(["above", "▾ Trip", "  ", "below"]);
    expect(stored(session)[1]).toEqual(["details", ["detailsSummary", "Trip"], ["detailsContent", ["paragraph"]]]);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["above", "Trip", "below"]);
    applies(session, { type: "redo" });
    expect(page(session)).toEqual(["above", "▾ Trip", "  ", "below"]);
    session.disclose(1, false);
    expect(caret(session, applies(session, { type: "toggleDetails", at: point(session.ref(1), 2) }))).toEqual([1, 2]);
    expect(page(session)).toEqual(["above", "Trip", "below"]);
    // A new one is open, also where a closed one with the same title was before.
    applies(session, { type: "toggleDetails", at: point(session.ref(1), 2) });
    expect(page(session)).toEqual(["above", "▾ Trip", "  ", "below"]);
  });

  test("on an empty page, and inside a toggle, a quote and a callout", () => {
    const empty = open();
    applies(empty, { type: "toggleDetails", at: start(empty, 0) });
    expect(page(empty)).toEqual(["▾ ", "  ", ""]);
    const session = open(toggle("Trip", p("Bags")), quote(p("said")), callout(p("noted")), p("below"));
    session.disclose(0);
    for (const index of [3, 2, 1]) applies(session, { type: "toggleDetails", at: start(session, index) });
    expect(page(session)).toEqual(["▾ Trip", "  ▾ Bags", "    ", "▾ said", "  ", "▾ noted", "  ", "below"]);
  });

  test("refuses a line with a mention, a card and a divider, and a toggle that holds more than an edit may copy", () => {
    const session = open(paragraph(null, "with ", mention), card, node("horizontalRule"), toggle("Trip", p("x".repeat(COPY_LIMIT))), p("below"));
    refuses(session, { type: "toggleDetails", at: start(session, 0) }, "unsupported");
    refuses(session, { type: "toggleDetails", at: start(session, 1) }, "protected");
    refuses(session, { type: "toggleDetails", at: start(session, 2) }, "unsupported");
    refuses(session, { type: "toggleDetails", at: start(session, 3) }, "too-large");
    refuses(session, { type: "joinBackward", at: start(session, 3) }, "too-large");
    // Return and typing copy nothing.
    applies(session, { type: "split", at: start(session, 3) });
  });
});

describe("a selection over a closed toggle", () => {
  const lines = () => open(p("above"), toggle("Trip", p("train")), p("below"));
  const edits: Record<string, (session: Session, range: ReturnType<typeof over>) => Edit> = {
    Delete: (_, range) => ({ type: "delete", range }),
    "a letter typed": (_, range) => ({ type: "replace", range, text: "x" }),
    "a paste": (_, range) => ({ type: "paste", range, text: "x\ny" }),
    "a paste with structure": (_, range) => ({ type: "paste", range, ...copied(bullets([p("x")], [p("y")])) }),
    bold: (_, range) => ({ type: "toggleMark", range, mark: { type: "bold" } }),
    "a link": (_, range) => ({ type: "setLink", range, href: "https://example.com" }),
  };

  test.each(Object.entries(edits))("%s is refused and names it: nobody sees what it holds", (_, edit) => {
    const session = lines();
    refuses(session, edit(session, over(session, [0, 2], [2, 2])), "closed", "Trip");
    refuses(session, edit(session, over(session, [1, 0], [2, 0])), "closed", "Trip");
    // From the very end of its title, too: what it holds comes next.
    refuses(session, edit(session, over(session, [1, 4], [2, 2])), "closed", "Trip");
    session.disclose(1);
    applies(session, edit(session, over(session, [0, 2], [3, 2])));
  });

  test("one without a title has no name to give", () => {
    const session = open(p("above"), toggle("", p("train")), p("below"));
    refuses(session, { type: "delete", range: over(session, [0, 0], [2, 5]) }, "closed");
  });

  test("a selection that ends in its title takes nothing it holds", () => {
    const session = lines();
    applies(session, { type: "delete", range: over(session, [0, 2], [1, 2]) });
    session.disclose(1);
    expect(page(session)).toEqual(["abip", "▾ ", "  train", "below"]);
  });

  test("a closed one inside an open one is in the way as well, and one around the selection is not", () => {
    const session = open(toggle("Trip", p("train"), toggle("Bags", p("boots")), p("ferry")), p("below"));
    session.disclose(0);
    refuses(session, { type: "delete", range: over(session, [1, 0], [3, 2]) }, "closed", "Bags");
    applies(session, { type: "delete", range: over(session, [0, 2], [1, 2]) });
    expect(page(session)).toEqual(["▾ Train", "  ▸ Bags", "  ferry", "below"]);
  });
});

describe("what opens a toggle by itself", () => {
  test("the place of a search result, a link or an entry of the contents: every toggle around it", () => {
    const session = open(toggle("Trip", toggle("Bags", p("boots"))), toggle("Other", p("x")), p("below"));
    const before = canonicalState(session.doc);
    const boots = find(session, "boots");
    const refOf = (element: Y.XmlElement) =>
      Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(element, element.length))).toString("base64");
    session.controller.reveal(["gone", refOf(boots)]);
    session.verify();
    expect(page(session)).toEqual(["▾ Trip", "  ▾ Bags", "    boots", "▸ Other", "below"]);
    // Again, a toggle itself, or a block outside of all: nothing to open.
    const sent = session.deliveries.length;
    session.controller.reveal([refOf(boots)]);
    session.controller.reveal([refOf(find(session, "Other"))]);
    session.controller.reveal([refOf(find(session, "below"))]);
    session.controller.reveal(["gone"]);
    expect(session.deliveries).toHaveLength(sent);
    expect(canonicalState(session.doc)).toEqual(before);
  });

  test("undo and redo of an edit inside one that was closed since: with the caret at the text", () => {
    const session = open(toggle("Trip", toggle("Bags", p("boots"))), p("below"));
    session.disclose(0);
    session.disclose(1);
    applies(session, { type: "insert", at: end(session, 2), text: " x" });
    session.disclose(0, false);
    session.context.history.closeStep();
    applies(session, { type: "insert", at: end(session, 1), text: "!" });
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["▸ Trip", "below"]);
    const undone = applies(session, { type: "undo" });
    expect(page(session)).toEqual(["▾ Trip", "  ▾ Bags", "    boots", "below"]);
    expect(caret(session, undone)).toEqual([2, 5]);
    session.disclose(1, false);
    applies(session, { type: "redo" });
    expect(page(session)).toEqual(["▾ Trip", "  ▾ Bags", "    boots x", "below"]);
  });

  test("Find, while it is open: it searches what the view holds. The one with the match stays open", () => {
    const session = open(toggle("Trip", toggle("Bags", p("boots"))), toggle("Other", p("x")), toggle("Mine", p("y")), p("below"));
    session.disclose(2);
    session.controller.receive({ type: "find", active: true });
    session.verify();
    expect(page(session)).toEqual(["▾ Trip", "  ▾ Bags", "    boots", "▾ Other", "  x", "▾ Mine", "  y", "below"]);
    session.controller.receive({ type: "find", active: false, block: session.ref(2) });
    session.verify();
    expect(page(session)).toEqual(["▾ Trip", "  ▾ Bags", "    boots", "▸ Other", "▾ Mine", "  y", "below"]);
    session.controller.receive({ type: "find", active: true });
    session.controller.receive({ type: "find", active: false, block: session.ref(-1) });
    session.verify();
    expect(page(session)).toEqual(["▾ Trip", "  ▾ Bags", "    boots", "▸ Other", "▾ Mine", "  y", "below"]);
  });
});

describe("a change by someone else that nobody sees here", () => {
  test("survives the edit that takes its toggle away, which the view asks for again once it knows of the change", () => {
    const session = open(toggle("Trip", p("train")), p("below"));
    const { revision } = session.replica;
    typedBehind(session, "train", " at nine");
    // Like any change to the block: an edit asked for before it is refused, and applies to the page as it is now.
    expect(session.batch([{ type: "joinBackward", at: start(session, 0) }], revision)[0]).toMatchObject({ status: "refused", reason: "stale" });
    applies(session, { type: "joinBackward", at: start(session, 0) });
    expect(page(session)).toEqual(["Trip", "train at nine", "below"]);
  });

  test("survives undo of what this iPad did there, as one in plain sight does", () => {
    const [closed, shown] = [true, false].map((hide) => {
      const session = open(toggle("Trip", p("train")), p("below"));
      session.disclose(0);
      applies(session, { type: "insert", at: end(session, 1), text: " mine" });
      if (hide) session.disclose(0, false);
      typedBehind(session, "train", " theirs");
      applies(session, { type: "undo" });
      return stored(session);
    });
    expect(closed).toEqual(shown);
    expect(JSON.stringify(closed)).toContain("train theirs");
  });
});

test("an item with a toggle in it moves with the toggle as open as it was", () => {
  const session = open(bullets([p("one")], [p("two"), toggle("Trip", p("train")), toggle("Bags", p("boots"))]), p("below"));
  session.disclose(2);
  applies(session, { type: "indent", at: start(session, 1) });
  expect(page(session)).toEqual(["one", "two", "▾ Trip", "  train", "▸ Bags", "below"]);
  applies(session, { type: "outdent", at: start(session, 1) });
  expect(page(session)).toEqual(["one", "two", "▾ Trip", "  train", "▸ Bags", "below"]);
});

describe("Move up and Move down", () => {
  const move = (session: Session, from: number, to: number, direction: "up" | "down"): Edit => ({
    type: "moveBlock",
    range: { from: start(session, from), to: end(session, to) },
    direction,
  });

  test("a closed toggle moves whole and stays closed, and a line passes it", () => {
    const session = open(p("above"), toggle("Trip", p("train"), p("nine")), p("below"));
    applies(session, move(session, 1, 1, "up"));
    expect(page(session)).toEqual(["▸ Trip", "above", "below"]);
    applies(session, move(session, 0, 0, "down"));
    applies(session, move(session, 0, 0, "down"));
    expect(page(session)).toEqual(["▸ Trip", "above", "below"]);
    expect(stored(session)[0]).toEqual(["details", ["detailsSummary", "Trip"], ["detailsContent", ["paragraph", "train"], ["paragraph", "nine"]]]);
    applies(session, { type: "undo" });
  });

  test("from a line in an open one the whole toggle moves, still open and with the caret in its line", () => {
    const session = open(p("above"), toggle("Trip", p("train"), toggle("Bags", p("boots"))), p("below"));
    session.disclose(1);
    const ack = applies(session, { type: "moveBlock", range: range(session.ref(2), 3), direction: "down" });
    // As on the web, a line follows a toggle that ends the page.
    expect(page(session)).toEqual(["above", "below", "▾ Trip", "  train", "  ▸ Bags", ""]);
    expect(caret(session, ack)).toEqual([3, 3]);
  });

  test("two of one name keep each their own state, whichever of them is written again", () => {
    for (const direction of ["up", "down"] as const) {
      const session = open(toggle("Trip", p("one")), toggle("Trip", p("two")), p("below"));
      session.disclose(0);
      applies(session, move(session, direction === "up" ? 2 : 0, direction === "up" ? 2 : 1, direction));
      expect(page(session)).toEqual(["▸ Trip", "▾ Trip", "  one", "below"]);
    }
  });

  test("a selection that takes a closed one along moves it whole", () => {
    const session = open(p("above"), toggle("Trip", p("train")), p("below"), p("last"));
    applies(session, move(session, 0, 2, "down"));
    expect(page(session)).toEqual(["last", "above", "▸ Trip", "below"]);
    expect(JSON.stringify(stored(session))).toContain("train");
  });
});

test("a divider deleted below a closed toggle leaves that closed", () => {
  const session = open(toggle("Trip", p("train")), node("horizontalRule"), p("below"));
  applies(session, { type: "deleteBlock", block: session.ref(1) });
  expect(page(session)).toEqual(["▸ Trip", "below"]);
});

test("a read-only page opens and closes its toggles", () => {
  const session = open(toggle("Trip", p("train")), p("below"));
  session.controller.readOnly = true;
  session.disclose(0);
  session.verify();
  expect(page(session)).toEqual(["▾ Trip", "  train", "below"]);
  refuses(session, { type: "insert", at: end(session, 1), text: "x" }, "read-only");
});

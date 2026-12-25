import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { hardBreak, type Acknowledgment, type Edit, type Refusal } from "../../../src/document/input/protocol";
import { COPY_LIMIT, INSERT_LIMIT, PASTE_LINE_LIMIT } from "../../../src/document/edit/controller";
import { canonicalState, contentDocument, editing, point, range } from "./helpers";

/**
 * Editing a code block: its text is plain and its lines are lines of one block. What each edit leaves on the page is the
 * model's decision, held against the web's own editor in `apps/web/test/documentModelCode.test.ts`; here is what the
 * controller makes of the keys, the menus and the pasteboard.
 */

const { text, paragraph, node } = content;
const p = (value: string, ...rest: (ContentNode | string)[]) => paragraph(null, value, ...rest);
const code = (value: string, attributes: ContentNode["attrs"] = {}) => node("codeBlock", attributes, ...(value ? [text(value)] : []));
const callout = (...lines: ContentNode[]) => node("callout", { emoji: "🧭", color: "blue-bg" }, ...lines);
const quote = (...lines: ContentNode[]) => node("blockquote", {}, ...lines);
const bullets = (...items: ContentNode[][]) => node("bulletList", {}, ...items.map((children) => node("listItem", {}, ...children)));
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

/** The lines of a page: `[...]` around code, each line break in it as `|`. */
const page = (session: Session) =>
  session.replica.blocks.map((block, index) => {
    const line = session.text(index).replaceAll(hardBreak, "|");
    return block.kind === "codeBlock" ? `[${line}]` : line;
  });

/** What the document stores as code, in the page's order: strings only, each with its block's attributes. */
function stored(session: Session) {
  const found: { text: string; attributes: Record<string, unknown> }[] = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName !== "codeBlock") visit(child);
      else {
        const parts = child.toArray().flatMap((part) => (part as Y.XmlText).toDelta() as { insert: unknown; attributes?: object }[]);
        for (const part of parts) expect(part).toEqual({ insert: expect.any(String) });
        found.push({ text: parts.map((part) => part.insert).join(""), attributes: child.getAttributes() });
      }
    }
  };
  visit(session.doc.getXmlFragment(DOCUMENT_FIELD));
  return found;
}

function applies(session: Session, edit: Edit) {
  const ack = session.edit(edit);
  expect(ack).toMatchObject({ status: "applied" });
  session.verify();
  return ack as Extract<Acknowledgment, { status: "applied" }>;
}

/** A refusal leaves every item of the Document as it was and releases nothing. */
function refuses(session: Session, edit: Edit, reason: Refusal) {
  const before = canonicalState(session.doc);
  let released = 0;
  const stop = session.context.onUpdate(() => released++);
  expect(session.edit(edit)).toMatchObject({ status: "refused", reason });
  stop();
  expect(canonicalState(session.doc)).toEqual(before);
  expect(released).toBe(0);
  session.verify();
}

/** Where the caret is left: the block's place and its offset there. */
function caret(session: Session, { selection }: Extract<Acknowledgment, { status: "applied" }>) {
  expect(selection!.from).toEqual(selection!.to);
  return [session.replica.blocks.findIndex(({ ref }) => ref === selection!.from.block), selection!.from.offset];
}
const start = (session: Session, index: number) => point(session.ref(index), 0);
const end = (session: Session, index: number) => point(session.ref(index), session.text(index).length);
const whole = (session: Session, index: number) => ({ from: start(session, index), to: end(session, index) });

describe("Return", () => {
  test("adds a line in the block, wherever the caret is; the block stays the same one", () => {
    const session = open(p("above"), code("one two", { language: "python", wrap: true }), p("below"));
    const ref = session.ref(1);
    expect(caret(session, applies(session, { type: "split", at: point(ref, 3) }))).toEqual([1, 4]);
    expect(caret(session, applies(session, { type: "split", at: point(ref, 0) }))).toEqual([1, 1]);
    expect(caret(session, applies(session, { type: "split", at: end(session, 1) }))).toEqual([1, 10]);
    expect(page(session)).toEqual(["above", "[|one| two|]", "below"]);
    expect(session.ref(1)).toBe(ref);
    expect(stored(session)).toEqual([{ text: "\none\n two\n", attributes: { language: "python", wrap: true } }]);
  });

  test("at the end, after two empty lines, goes on below the block without them; one undo brings them back", () => {
    const session = open(p("above"), code("let x\n\n"), p("below"));
    expect(caret(session, applies(session, { type: "split", at: end(session, 1) }))).toEqual([2, 0]);
    expect(page(session)).toEqual(["above", "[let x]", "", "below"]);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["above", "[let x||]", "below"]);
    // Not at the end, or after one empty line only, it adds a line.
    applies(session, { type: "split", at: point(session.ref(1), 6) });
    expect(page(session)).toEqual(["above", "[let x|||]", "below"]);
  });

  test("in empty code, leaves at the third one, and the code stays empty above the new line", () => {
    const session = open(code(""), p("below"));
    for (const lines of ["[|]", "[||]"]) {
      applies(session, { type: "split", at: end(session, 0) });
      expect(page(session)).toEqual([lines, "below"]);
    }
    expect(caret(session, applies(session, { type: "split", at: end(session, 0) }))).toEqual([1, 0]);
    expect(page(session)).toEqual(["[]", "", "below"]);
  });

  test("leaves code in a callout, a quote or a list item for a line in the same one", () => {
    for (const [body, holder] of [
      [callout(code("x\n\n"), p("last")), { callouts: [{ emoji: "🧭" }] }],
      [quote(code("x\n\n"), p("last")), { quote: 1 }],
      [bullets([p("item"), code("x\n\n")]), { continuation: true, depth: 0 }],
    ] as const) {
      const session = open(body, p("below"));
      const index = page(session).indexOf("[x||]");
      expect(session.block(index)).toMatchObject(holder);
      expect(caret(session, applies(session, { type: "split", at: end(session, index) }))).toEqual([index + 1, 0]);
      expect(page(session).slice(index, index + 2)).toEqual(["[x]", ""]);
      expect(session.block(index + 1)).toMatchObject({ kind: "paragraph", ...holder });
    }
  });

  test("over a selection puts one line break in its place, and in code of any length nothing is copied", () => {
    const long = "x".repeat(COPY_LIMIT + 10);
    const session = open(code(long), p("below"));
    applies(session, { type: "split", at: point(session.ref(0), 5) });
    expect(caret(session, applies(session, { type: "replace", range: range(session.ref(0), 2, 9), text: hardBreak }))).toEqual([0, 3]);
    expect(page(session)[0]).toBe(`[xx|${long.slice(8)}]`);
  });

  test("with Shift, starts a line below the block from anywhere in it", () => {
    const session = open(p("above"), code("one\ntwo\n\n"), p("below"));
    expect(caret(session, applies(session, { type: "exitCode", at: point(session.ref(1), 1) }))).toEqual([2, 0]);
    expect(page(session)).toEqual(["above", "[one|two||]", "", "below"]);
    refuses(session, { type: "exitCode", at: start(session, 0) }, "unsupported");
  });
});

describe("Tab", () => {
  test("puts two spaces at the caret, or before each line of a selection, and Shift-Tab takes them away", () => {
    const session = open(code("one\ntwo\n three"));
    const ref = session.ref(0);
    expect(caret(session, applies(session, { type: "indentCode", range: range(ref, 1) }))).toEqual([0, 3]);
    expect(page(session)[0]).toBe("[o  ne|two| three]");
    applies(session, { type: "undo" });
    const all = applies(session, { type: "indentCode", range: whole(session, 0) });
    expect(page(session)[0]).toBe("[  one|  two|   three]");
    expect(all.selection).toEqual(range(ref, 0, 20));
    applies(session, { type: "outdentCode", range: whole(session, 0) });
    applies(session, { type: "outdentCode", range: whole(session, 0) });
    expect(page(session)[0]).toBe("[one|two|three]");
    // Nothing is left to take away, and a caret has only its own line changed.
    applies(session, { type: "outdentCode", range: whole(session, 0) });
    applies(session, { type: "indentCode", range: range(ref, 4) });
    expect(page(session)[0]).toBe("[one|  two|three]");
    expect(caret(session, applies(session, { type: "outdentCode", range: range(ref, 8) }))).toEqual([0, 6]);
    expect(page(session)[0]).toBe("[one|two|three]");
  });

  test("is for code only: in a line of text or a list it is refused, and in code the list's indent is", () => {
    const session = open(p("text"), bullets([p("item"), code("x")], [p("two")]), p("below"));
    for (const index of [0, 1]) {
      refuses(session, { type: "indentCode", range: whole(session, index) }, "unsupported");
      refuses(session, { type: "outdentCode", range: whole(session, index) }, "unsupported");
    }
    refuses(session, { type: "indentCode", range: { from: start(session, 2), to: end(session, 3) } }, "unsupported");
  });
});

describe("text in code is plain", () => {
  test("typing, line breaks and tabs go in as they are, over a selection too", () => {
    const session = open(code("ab", { language: "js" }));
    const ref = session.ref(0);
    applies(session, { type: "insert", at: point(ref, 1), text: "\"--'..." });
    applies(session, { type: "insert", at: point(ref, 0), text: `{${hardBreak}\t` });
    applies(session, { type: "replace", range: range(ref, 3, 4), text: `A${hardBreak}` });
    expect(stored(session)).toEqual([{ text: "{\n\tA\n\"--'...b", attributes: { language: "js" } }]);
  });

  test("no mark, link, mention, date or link chip goes into it", () => {
    const session = open(code("let x"), p("below"));
    const at = point(session.ref(0), 3);
    const over = whole(session, 0);
    refuses(session, { type: "toggleMark", range: over, mark: { type: "bold" } }, "unsupported");
    refuses(session, { type: "toggleMark", range: over, mark: { type: "color", color: "red" } }, "unsupported");
    refuses(session, { type: "setLink", range: over, href: "https://example.com" }, "unsupported");
    refuses(session, { type: "indent", at }, "unsupported");
  });

  test("a paste keeps its line breaks and tabs, however many lines it has", () => {
    const session = open(p("above"), code("ab", { wrap: true }), p("below"));
    const lines = Array.from({ length: PASTE_LINE_LIMIT * 3 }, (_, index) => `\tline ${index}`);
    const pasted = applies(session, { type: "paste", range: range(session.ref(1), 1), text: ["", ...lines, ""].join("\r\n") });
    expect(stored(session)).toEqual([{ text: `a\n${lines.join("\n")}\nb`, attributes: { wrap: true } }]);
    expect(caret(session, pasted)).toEqual([1, session.text(1).length - 1]);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["above", "[ab]", "below"]);
    applies(session, { type: "paste", range: whole(session, 1), text: `x\ny${hardBreak}z` });
    expect(stored(session)[0].text).toBe("x\ny\nz");
    refuses(session, { type: "paste", range: whole(session, 1), text: "x".repeat(INSERT_LIMIT + 1) }, "too-large");
    refuses(session, { type: "paste", range: whole(session, 1), text: "a\uFFFCb" }, "invalid-text");
  });
});

describe("Backspace and Delete at the edges", () => {
  test("at the start of empty code make a line of text of it", () => {
    const session = open(p("above"), code("", { language: "js" }), p("below"));
    expect(caret(session, applies(session, { type: "joinBackward", at: start(session, 1) }))).toEqual([1, 0]);
    expect(page(session)).toEqual(["above", "", "below"]);
  });

  test("at the start of a page's first block make text of the code, its line breaks hard ones", () => {
    const session = open(code("one\ntwo"), p("below"));
    applies(session, { type: "joinBackward", at: start(session, 0) });
    expect(session.replica.blocks[0]).toMatchObject({ kind: "paragraph", runs: [{ text: `one${hardBreak}two` }] });
    expect(session.doc.getXmlFragment(DOCUMENT_FIELD).get(0).toString()).toBe("<paragraph>one<hardbreak></hardbreak>two</paragraph>");
  });

  test("a line below code joins it as plain text, and one with a mention does not", () => {
    const session = open(code("one"), paragraph(null, text("two", "bold"), node("hardBreak"), "three"), p("four ", mention), p("below"));
    applies(session, { type: "joinForward", at: end(session, 0) });
    expect(stored(session)).toEqual([{ text: "onetwo\nthree", attributes: {} }]);
    refuses(session, { type: "joinForward", at: end(session, 0) }, "unsupported");
  });
});

describe("the type menu", () => {
  test("makes code of a line and a line of code; the caret stays where it was", () => {
    const session = open(paragraph(null, text("one", "italic"), node("hardBreak"), "two"), p("below"));
    expect(caret(session, applies(session, { type: "setBlockType", at: point(session.ref(0), 5), blockType: "codeBlock" }))).toEqual([0, 5]);
    expect(page(session)).toEqual(["[one|two]", "below"]);
    expect(stored(session)).toEqual([{ text: "one\ntwo", attributes: { wrap: false } }]);
    applies(session, { type: "setBlockType", at: point(session.ref(0), 5), blockType: "heading2" });
    expect(session.block(0)).toMatchObject({ kind: "heading2", runs: [{ text: `one${hardBreak}two` }] });
    refuses(session, { type: "setBlockType", at: { block: "missing", offset: 0 }, blockType: "codeBlock" }, "invalid-range");
  });

  test("chosen on code it changes nothing: the block keeps its language", () => {
    const session = open(code("x", { language: "rust" }), p("below"));
    applies(session, { type: "setBlockType", at: start(session, 0), blockType: "codeBlock" });
    expect(stored(session)).toEqual([{ text: "x", attributes: { language: "rust" } }]);
    expect(session.block(0).label).toBe("Rust");
  });

  test("a line that holds a mention stays text: code would lose it", () => {
    const session = open(p("ask ", mention), p("below"));
    refuses(session, { type: "setBlockType", at: start(session, 0), blockType: "codeBlock" }, "unsupported");
  });
});

describe("the menu's quote, divider and list kinds", () => {
  const python = { language: "python", wrap: true };
  test("Quote puts code in a quote whole and takes it out again; the caret stays where it was", () => {
    const session = open(p("above"), code("one\n\ttwo", python), p("end"));
    for (const quote of [1, undefined]) {
      const ack = applies(session, { type: "insertBlock", at: point(session.ref(1), 6), blockType: "quote" });
      expect(session.replica.blocks[1]!.quote).toBe(quote);
      expect(caret(session, ack)).toEqual([1, 6]);
      expect(page(session)).toEqual(["above", "[one|\ttwo]", "end"]);
      expect(stored(session)).toMatchObject([{ text: "one\n\ttwo", attributes: python }]);
    }
  });
  test("Divider in code goes below it, and empty code stays, as on the web", () => {
    for (const value of ["one", ""]) {
      const session = open(p("above"), code(value, python), p("end"));
      const ack = applies(session, { type: "insertBlock", at: point(session.ref(1), value.length), blockType: "divider" });
      expect(session.replica.blocks.map(({ kind }) => kind)).toEqual(["paragraph", "codeBlock", "divider", "paragraph"]);
      expect(caret(session, ack)).toEqual([3, 0]);
      expect(stored(session)).toMatchObject([{ text: value, attributes: python }]);
    }
  });
  test("a list made one of another kind keeps the code in its items", () => {
    const session = open(bullets([p("one"), code("a\n  b\n", python)], [p("two")]), p("end"));
    for (const blockType of ["task", "ordered", "bullet"] as const) {
      applies(session, { type: "setBlockType", at: point(session.ref(0), 1), blockType });
      expect(session.replica.blocks[0]!.kind).toBe(blockType);
      expect(page(session)).toEqual(["one", "[a|  b|]", "two", "end"]);
      expect(stored(session)).toMatchObject([{ text: "a\n  b\n", attributes: python }]);
    }
  });
});

describe("over several blocks", () => {
  const three = (...below: ContentNode[]) => open(p("above"), code("one\ntwo\nthree", { language: "go" }), paragraph(null, "below", ...below), p("end"));
  const from = (session: Session, first: number, at: number, last: number, to: number) => ({
    from: point(session.ref(first), at),
    to: point(session.ref(last), to),
  });

  test("what is left of a line below code joins it; lines pasted over go in with their line breaks", () => {
    const session = three();
    expect(caret(session, applies(session, { type: "delete", range: from(session, 1, 4, 2, 3) }))).toEqual([1, 4]);
    expect(page(session)).toEqual(["above", "[one|ow]", "end"]);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(["above", "[one|two|three]", "below", "end"]);
    expect(caret(session, applies(session, { type: "paste", range: from(session, 1, 4, 2, 3), text: "a\nb" }))).toEqual([1, 7]);
    expect(stored(session)).toEqual([{ text: "one\na\nbow", attributes: { language: "go" } }]);
  });

  test("a rest that code cannot hold stays a line below it, as on the web, with the caret in the code", () => {
    const session = three(text(" bold", "bold"));
    expect(caret(session, applies(session, { type: "delete", range: from(session, 1, 4, 2, 3) }))).toEqual([1, 4]);
    expect(page(session)).toEqual(["above", "[one|]", "ow bold", "end"]);
    expect(caret(session, applies(session, { type: "replace", range: from(session, 1, 4, 2, 1), text: "X" }))).toEqual([1, 5]);
    expect(page(session)).toEqual(["above", "[one|X]", "w bold", "end"]);
  });

  test("what is left of code below a line joins it, its line breaks as hard ones", () => {
    const session = three();
    applies(session, { type: "replace", range: from(session, 0, 2, 1, 5), text: "X" });
    expect(page(session)).toEqual(["abXwo|three", "below", "end"]);
    expect(session.doc.getXmlFragment(DOCUMENT_FIELD).get(0).toString()).toBe("<paragraph>abXwo<hardbreak></hardbreak>three</paragraph>");
    applies(session, { type: "undo" });
    applies(session, { type: "delete", range: from(session, 0, 2, 2, 0) });
    expect(page(session)).toEqual(["abbelow", "end"]);
  });

  test.each([
    ["from the start of code to the end of the line below", [1, 0, 2, 5], ["above", "[|a|b]", "end"]],
    ["from the middle of code into the line below", [1, 4, 2, 3], ["above", "[one||a|bow]", "end"]],
    ["from the start of a line to the end of code", [0, 0, 1, 13], ["", "a", "b", "below", "end"]],
    ["from the start of a line into code", [0, 0, 1, 4], ["[|a|btwo|three]", "below", "end"]],
    ["from the middle of a line into code", [0, 2, 1, 4], ["ab", "a", "btwo|three", "below", "end"]],
  ])("a paste that starts with a blank line keeps every line, %s; one undo takes it back", (_where, [first, at, last, to], expected) => {
    const session = three();
    const before = page(session);
    applies(session, { type: "paste", range: from(session, first, at, last, to), text: "\na\nb" });
    expect(page(session)).toEqual(expected);
    applies(session, { type: "undo" });
    expect(page(session)).toEqual(before);
  });
});

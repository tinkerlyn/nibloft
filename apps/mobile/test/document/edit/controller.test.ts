import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { bindDocument, DOCUMENT_FIELD } from "../../../src/reuse/document";
import { content } from "../../../src/document/input/prototypeDocument";
import type { ContentNode } from "../../../src/document/input/prototypeDocument";
import { applyPatch, type Acknowledgment, type Edit, type Point, type Refusal, type Snapshot } from "../../../src/document/input/protocol";
import { normalizeBlock } from "../../../src/document/edit/adapter";
import { createEditingContext } from "../../../src/document/edit/context";
import { DocumentController } from "../../../src/document/edit/controller";
import { documentDescriber } from "../../../src/document/edit/describe";
import { canonicalState, contentDocument, editing, mostLines, pasteSize, point, range } from "./helpers";

const { text, paragraph, heading, node } = content;
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);
const task = (checked: boolean, ...children: ContentNode[]) => node("taskItem", { checked }, ...children);
const p = (value: string, ...rest: (ContentNode | string)[]) => paragraph(null, value, ...rest);

let sessions: ReturnType<typeof editing>[] = [];
afterEach(() => {
  for (const session of sessions) session.destroy();
  sessions = [];
});

function open(body: readonly ContentNode[], options: { trailingParagraph?: boolean } = {}) {
  const session = editing(contentDocument(body), options);
  sessions.push(session);
  return session;
}

/** Applies one edit; a refusal must leave the Document's items as they were and release nothing. */
function apply(session: ReturnType<typeof open>, edit: Edit): Acknowledgment {
  const before = canonicalState(session.doc);
  let released = 0;
  const stop = session.context.onUpdate(() => released++);
  const ack = session.edit(edit);
  stop();
  if (ack.status === "refused") {
    expect(canonicalState(session.doc)).toEqual(before);
    expect(released).toBe(0);
  }
  session.verify();
  return ack;
}

function refuses(session: ReturnType<typeof open>, edit: Edit, reason: Refusal) {
  const ack = apply(session, edit);
  expect(ack).toMatchObject({ status: "refused", reason });
}

function applies(session: ReturnType<typeof open>, edit: Edit) {
  const ack = apply(session, edit);
  expect(ack.status).toBe("applied");
  return ack as Extract<Acknowledgment, { status: "applied" }>;
}

/** The next edit starts an undo step of its own, as after a pause. */
const pause = (session: ReturnType<typeof open>) => session.context.history.group(() => undefined);

const mention = node("userMention", { id: "m", userId: "u", name: "Ada" });
const br = node("hardBreak");

describe("text edits", () => {
  test("typing inserts at the offset the person saw, beside atoms, hard breaks and surrogate pairs", () => {
    const session = open([p("a", mention, "b", br, "😀c")]);
    const ref = session.ref(0);
    expect(session.text(0)).toBe("a\uFFFCb\u2028😀c");
    applies(session, { type: "insert", at: point(ref, 1), text: "X" });
    expect(session.text(0)).toBe("aX\uFFFCb\u2028😀c");
    applies(session, { type: "insert", at: point(ref, 3), text: "Y" });
    expect(session.text(0)).toBe("aX\uFFFCYb\u2028😀c");
    applies(session, { type: "insert", at: point(ref, 5), text: "Z" });
    expect(session.text(0)).toBe("aX\uFFFCYbZ\u2028😀c");
    applies(session, { type: "insert", at: point(ref, 7), text: "W" });
    expect(session.text(0)).toBe("aX\uFFFCYbZ\u2028W😀c");
    applies(session, { type: "insert", at: point(ref, 10), text: "V" });
    expect(session.text(0)).toBe("aX\uFFFCYbZ\u2028W😀Vc");
    // Inside the surrogate pair is not an offset.
    refuses(session, { type: "insert", at: point(ref, 9), text: "!" }, "invalid-range");
    refuses(session, { type: "insert", at: point(ref, 99), text: "!" }, "invalid-range");
  });

  test("the acknowledgment carries the caret after the text, and later batches target the new revision", () => {
    const session = open([p("hello")]);
    const ref = session.ref(0);
    const ack = applies(session, { type: "insert", at: point(ref, 5), text: " world" });
    expect(ack.selection).toEqual(range(ref, 11));
    expect(ack.patch?.revision).toBe(session.controller.revision);
  });

  test("deleting removes text, an inline atom and a hard break as one unit each", () => {
    const session = open([p("a", mention, "b", br, "c")]);
    const ref = session.ref(0);
    applies(session, { type: "delete", range: range(ref, 1, 2) });
    expect(session.text(0)).toBe("ab\u2028c");
    applies(session, { type: "delete", range: range(ref, 2, 3) });
    expect(session.text(0)).toBe("abc");
    applies(session, { type: "delete", range: range(ref, 0, 2) });
    expect(session.text(0)).toBe("c");
  });

  test("a replacement with line breaks inserts hard breaks", () => {
    const session = open([p("teh path")]);
    const ref = session.ref(0);
    applies(session, { type: "replace", range: range(ref, 0, 3), text: "the" });
    expect(session.text(0)).toBe("the path");
    applies(session, { type: "replace", range: range(ref, 3, 4), text: "\u2028" });
    expect(session.text(0)).toBe("the\u2028path");
    applies(session, { type: "insert", at: point(ref, 8), text: "a\u2028\u2028b" });
    expect(session.text(0)).toBe("the\u2028patha\u2028\u2028b");
    expect(session.doc.getXmlFragment(DOCUMENT_FIELD).toJSON()).toContain("<hardbreak></hardbreak><hardbreak></hardbreak>");
  });

  test("text that is not valid is refused", () => {
    const session = open([p("abc")]);
    const ref = session.ref(0);
    refuses(session, { type: "insert", at: point(ref, 1), text: "\uFFFC" }, "invalid-text");
    refuses(session, { type: "insert", at: point(ref, 1), text: "\uD800" }, "invalid-text");
    refuses(session, { type: "insert", at: point(ref, 1), text: "a\nb" }, "invalid-text");
  });

  test("an insertion over the size cap is refused as too large", () => {
    const session = open([p("abc")]);
    const ref = session.ref(0);
    refuses(session, { type: "insert", at: point(ref, 1), text: "x".repeat(24_001) }, "too-large");
    applies(session, { type: "insert", at: point(ref, 1), text: "x".repeat(24_000) });
  });

  test("protected content refuses edits that touch it", () => {
    const session = open([p("left ", node("futureInline", { payload: "kept" }), " right")]);
    const ref = session.ref(0);
    expect(session.replica.blocks[0].protected).toEqual([{ from: 5, to: 6 }]);
    refuses(session, { type: "delete", range: range(ref, 5, 6) }, "protected");
    refuses(session, { type: "delete", range: range(ref, 4, 7) }, "protected");
    refuses(session, { type: "insert", at: point(ref, 2), text: "\u2028" }, "protected");
    applies(session, { type: "insert", at: point(ref, 2), text: "x" });
    expect(session.text(0)).toBe("lexft \uFFFC right");
  });

  test("an empty Document's placeholder takes the first text as a new paragraph", () => {
    const session = open([]);
    expect(session.replica.blocks).toEqual([{ ref: "nibloft:empty", kind: "paragraph", runs: [] }]);
    const ack = applies(session, { type: "insert", at: point("nibloft:empty", 0), text: "First" });
    expect(session.texts()).toEqual(["First"]);
    expect(ack.selection?.from.offset).toBe(5);
    refuses(session, { type: "split", at: point("nibloft:empty", 0) }, "invalid-range");
  });
});

describe("paste", () => {
  test("lines become blocks as if Enter were pressed between them, in one undo step", () => {
    const session = open([p("start end")]);
    const ref = session.ref(0);
    const ack = applies(session, { type: "paste", range: range(ref, 6, 6), text: "one\ntwo\r\nthree " });
    expect(session.texts()).toEqual(["start one", "two", "three end"]);
    expect(ack.selection).toEqual(range(session.ref(2), 6));
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["start end"]);
  });

  test("paste in a list item adds items", () => {
    const session = open([node("bulletList", {}, item(p("first")))]);
    applies(session, { type: "paste", range: range(session.ref(0), 5, 5), text: "\nsecond\nthird" });
    expect(session.texts()).toEqual(["first", "second", "third"]);
    expect(session.replica.blocks.map((block) => block.kind)).toEqual(["bullet", "bullet", "bullet"]);
  });

  test("a blank line of a pasted text stays in the quote it is pasted into", () => {
    const session = open([node("blockquote", {}, p("")), p("end")]);
    applies(session, { type: "paste", range: range(session.ref(0), 0, 0), text: "\none\n\ntwo" });
    expect(session.texts()).toEqual(["", "one", "", "two", "end"]);
    expect(session.replica.blocks.map((block) => block.quote ?? 0)).toEqual([1, 1, 1, 1, 0]);
  });

  test("paste over the caps, with an object replacement character or into protected text is refused", () => {
    const session = open([p("abc"), p("left ", node("futureInline", {}), " right")]);
    const ref = session.ref(0);
    // The line budget of a short Document (see the limits tests for how it shrinks with the Document).
    const limit = mostLines(pasteSize(session.context, ref));
    refuses(session, { type: "paste", range: range(ref, 1, 1), text: Array.from({ length: limit + 1 }, () => "l").join("\n") }, "too-large");
    refuses(session, { type: "paste", range: range(ref, 1, 1), text: "y".repeat(24_001) }, "too-large");
    refuses(session, { type: "paste", range: range(ref, 1, 1), text: "a\uFFFCb" }, "invalid-text");
    refuses(session, { type: "paste", range: range(session.ref(1), 1, 1), text: "a\nb" }, "protected");
    applies(session, { type: "paste", range: range(ref, 1, 1), text: Array.from({ length: limit }, () => "l").join("\n") });
    expect(session.replica.blocks.length).toBe(limit + 1);
  });
});

describe("structure", () => {
  test("Enter splits a paragraph, a heading and a list item; on a card or divider it adds a paragraph after it", () => {
    const session = open([
      p("onetwo"),
      heading("h", 2, "Title"),
      node("bulletList", {}, item(p("item"))),
      node("futureBlock", {}, p("payload")),
      node("horizontalRule"),
      p("end"),
    ]);
    const ack = applies(session, { type: "split", at: point(session.ref(0), 3) });
    expect(session.texts()).toEqual(["one", "two", "Title", "item", "[Block not shown on iPad]", "---", "end"]);
    expect(ack.selection).toEqual(range(session.ref(1), 0));
    applies(session, { type: "split", at: point(session.ref(2), 5) });
    expect(session.replica.blocks[3]).toMatchObject({ kind: "paragraph", runs: [] });
    applies(session, { type: "split", at: point(session.ref(4), 2) });
    expect(session.replica.blocks.slice(4, 6).map((block) => [block.kind, block.runs.map((run) => run.text).join("")])).toEqual([
      ["bullet", "it"],
      ["bullet", "em"],
    ]);
    applies(session, { type: "split", at: point(session.ref(6), 1) });
    expect(session.replica.blocks[7]).toMatchObject({ kind: "paragraph", runs: [] });
    applies(session, { type: "split", at: point(session.ref(8), 0) });
    expect(session.replica.blocks[9]).toMatchObject({ kind: "paragraph", runs: [] });
    expect(session.texts().at(-1)).toBe("end");
  });

  test("Enter on an empty quoted line takes it out of the quote, as on the web", () => {
    const quote = (...lines: string[]) => node("blockquote", {}, ...lines.map((line) => p(line)));
    const lines = (session: ReturnType<typeof open>) => session.replica.blocks.map((block, i) => (block.quote ? "> " : "") + session.text(i));
    for (const [body, at, after] of [
      [[quote("one", ""), p("end")], 1, ["> one", "", "end"]],
      [[quote("one", ""), p("")], 1, ["> one", "", ""]],
      [[p("start"), quote(""), p("end")], 1, ["start", "", "end"]],
      [[quote("", "two"), p("end")], 0, ["", "> two", "end"]],
    ] as const) {
      const session = open(body, { trailingParagraph: true });
      const before = lines(session);
      const { selection } = applies(session, { type: "split", at: point(session.ref(at), 0) });
      expect(lines(session)).toEqual(after);
      expect(session.block(at)).toMatchObject({ kind: "paragraph", runs: [] });
      expect(selection).toEqual(range(session.ref(at), 0));
      pause(session);
      applies(session, { type: "insert", at: selection!.from, text: "typed" });
      expect(lines(session)[at]).toBe("typed");
      applies(session, { type: "undo" });
      expect(lines(session)).toEqual(after);
      applies(session, { type: "undo" });
      expect(lines(session)).toEqual(before);
    }
    // Typed as a person does: a line, Enter for the next one, Enter again to go on below the quote.
    const session = open([quote("one"), p("")], { trailingParagraph: true });
    const next = applies(session, { type: "split", at: point(session.ref(0), 3) });
    expect(lines(session)).toEqual(["> one", "> ", ""]);
    applies(session, { type: "split", at: next.selection!.from });
    expect(lines(session)).toEqual(["> one", "", ""]);
  });

  test("Enter on an empty line between quoted ones splits the quote, and a second one takes the line out", () => {
    const session = open([node("blockquote", {}, p("one"), p(""), p("three")), p("end")]);
    const shape = () => session.context.binding.project().blocks.map((block) => (block.kind === "block" ? block.children.length : "line"));
    const first = applies(session, { type: "split", at: point(session.ref(1), 0) });
    expect(shape()).toEqual([1, 2, "line"]);
    expect(first.selection).toEqual(range(session.ref(1), 0));
    pause(session);
    applies(session, { type: "split", at: first.selection!.from });
    expect(shape()).toEqual([1, "line", 1, "line"]);
    expect(session.texts()).toEqual(["one", "", "three", "end"]);
    applies(session, { type: "undo" });
    applies(session, { type: "undo" });
    expect(shape()).toEqual([3, "line"]);
  });

  test("Enter leaves a quote of any length from its last line; between two lines it copies, and keeps to the limit", () => {
    const long = () => p("x".repeat(13_000));
    const last = open([node("blockquote", {}, long(), long(), p("")), p("end")]);
    applies(last, { type: "split", at: point(last.ref(2), 0) });
    expect(last.replica.blocks.map((block) => block.quote ?? 0)).toEqual([1, 1, 0, 0]);
    const between = open([node("blockquote", {}, long(), p(""), long()), p("end")]);
    refuses(between, { type: "split", at: point(between.ref(1), 0) }, "too-large");
  });

  test("Enter on an empty list item or to-do ends the list, or goes one level out of a nested one", () => {
    for (const [list, entry, kind] of [
      ["bulletList", item, "bullet"],
      ["orderedList", item, "ordered"],
      ["taskList", (child: ContentNode) => task(false, child), "task"],
    ] as const) {
      const session = open([node(list, {}, entry(p("one")), entry(p(""))), p("end")]);
      const { selection } = applies(session, { type: "split", at: point(session.ref(1), 0) });
      expect(session.replica.blocks.map((block) => block.kind)).toEqual([kind, "paragraph", "paragraph"]);
      expect(selection).toEqual(range(session.ref(1), 0));
      applies(session, { type: "undo" });
      expect(session.replica.blocks.map((block) => block.kind)).toEqual([kind, kind, "paragraph"]);
    }
    const nested = open([node("bulletList", {}, item(p("one"), node("bulletList", {}, item(p("inner")), item(p("")))))]);
    applies(nested, { type: "split", at: point(nested.ref(2), 0) });
    expect(nested.replica.blocks.map(({ kind, depth }) => [kind, depth])).toEqual([
      ["bullet", 0],
      ["bullet", 1],
      ["bullet", 0],
    ]);
  });

  test("Enter refuses protected blocks, cards inside containers and offsets inside a surrogate pair", () => {
    const session = open([p("😀 ", node("futureInline", {})), node("bulletList", {}, item(p("x"), node("futureBlock", {}, p("payload"))))]);
    refuses(session, { type: "split", at: point(session.ref(0), 1) }, "invalid-range");
    refuses(session, { type: "split", at: point(session.ref(0), 2) }, "protected");
    refuses(session, { type: "split", at: point(session.ref(2), 0) }, "unsupported");
  });

  test("Backspace at a block start joins it to the block before, or lifts a list item or quoted line", () => {
    const session = open([p("one"), p("two"), node("bulletList", {}, item(p("item"))), node("blockquote", {}, p("quoted"))]);
    applies(session, { type: "joinBackward", at: point(session.ref(1), 0) });
    expect(session.texts()).toEqual(["one" + "two", "item", "quoted"]);
    applies(session, { type: "joinBackward", at: point(session.ref(1), 0) });
    expect(session.replica.blocks[1]).toMatchObject({ kind: "paragraph" });
    applies(session, { type: "joinBackward", at: point(session.ref(2), 0) });
    expect(session.replica.blocks[2].quote).toBeUndefined();
    refuses(session, { type: "joinBackward", at: point(session.ref(2), 1) }, "invalid-range");
  });

  test("Backspace after a card is refused as protected", () => {
    const session = open([node("futureBlock", {}, p("payload")), p("after")]);
    refuses(session, { type: "joinBackward", at: point(session.ref(1), 0) }, "protected");
  });

  test("forward delete at a block end joins the next block; before a card it is refused", () => {
    const session = open([p("one"), p("two"), node("futureBlock", {}, p("payload"))]);
    applies(session, { type: "joinForward", at: point(session.ref(0), 3) });
    expect(session.texts()).toEqual(["onetwo", "[Block not shown on iPad]"]);
    refuses(session, { type: "joinForward", at: point(session.ref(0), 6) }, "protected");
    refuses(session, { type: "joinForward", at: point(session.ref(0), 2) }, "invalid-range");
  });

  test("indent and outdent move the item holding the text and keep the caret where it was", () => {
    const session = open([node("bulletList", {}, item(p("first")), item(p("second"))), p("plain")]);
    refuses(session, { type: "indent", at: point(session.ref(0), 2) }, "unsupported");
    const indented = applies(session, { type: "indent", at: point(session.ref(1), 3) });
    expect(session.replica.blocks[1]).toMatchObject({ kind: "bullet", depth: 1 });
    expect(indented.selection).toEqual(range(session.ref(1), 3));
    const outdented = applies(session, { type: "outdent", at: point(session.ref(1), 4) });
    expect(session.replica.blocks[1]).toMatchObject({ kind: "bullet", depth: 0 });
    expect(outdented.selection).toEqual(range(session.ref(1), 4));
    refuses(session, { type: "indent", at: point(session.ref(2), 0) }, "unsupported");
  });

  test("a continuation paragraph indents its whole item", () => {
    const session = open([node("bulletList", {}, item(p("first")), item(p("second"), p("more")))]);
    applies(session, { type: "indent", at: point(session.ref(2), 1) });
    expect(session.replica.blocks.map((block) => [block.depth, block.continuation ?? false])).toEqual([
      [0, false],
      [1, false],
      [1, true],
    ]);
  });

  test("toggleTask checks and unchecks the item's to-do; elsewhere it is unsupported", () => {
    const session = open([node("taskList", {}, task(false, p("todo"), p("more"))), p("plain")]);
    applies(session, { type: "toggleTask", at: point(session.ref(0), 0) });
    expect(session.replica.blocks[0].checked).toBe(true);
    applies(session, { type: "toggleTask", at: point(session.ref(1), 2) });
    expect(session.replica.blocks[0].checked).toBe(false);
    refuses(session, { type: "toggleTask", at: point(session.ref(2), 0) }, "unsupported");
  });

  describe("a repeating to-do", () => {
    // As the web's editor on the same day, in apps/web/test/taskRepeat.test.ts.
    beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 10, 11, 10) }));
    afterEach(() => void vi.useRealTimers());
    const date = (value: string) => node("dateMention", { id: "d", date: value });
    const repeating = (attrs: object, line: ContentNode, ...rest: ContentNode[]) =>
      open([node("taskList", {}, node("taskItem", { checked: false, ...attrs }, line, ...rest))]);
    const stored = (session: ReturnType<typeof open>) =>
      ((session.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlElement).getAttributes() as Record<string, unknown>;
    const tick = (session: ReturnType<typeof open>) => applies(session, { type: "toggleTask", at: point(session.ref(0), 0) });

    test.each<[rule: string, line: ContentNode, day: string]>([
      ["1d", p("Stretch"), "2026-11-12"],
      ["1m:10", p("Send money"), "2026-12-10"],
      ["1w", p("Bins ", date("2026-11-13")), "2026-11-20"],
      ["1w", p("Bins ", date("2026-11-13T09:00"), date("2026-11-30")), "2026-11-20"],
      ["1w", p("Bins ", date("2026-11-02")), "2026-11-18"],
      ["1w", p("Bins ", date("soon"), date("2026-11-13")), "2026-11-20"],
    ])("%s is stored with the day it unchecks, and without one once it is unchecked", (repeat, line, day) => {
      const session = repeating({ repeat }, line);
      tick(session);
      expect(stored(session)).toEqual({ checked: true, repeat, repeatAt: day });
      tick(session);
      expect(stored(session)).toEqual({ checked: false, repeat });
    });

    test("goes by the date in its own line, not by one in a to-do inside it", () => {
      const inside = node("taskList", {}, node("taskItem", { checked: false, repeat: "1w" }, p("Sub ", date("2026-11-20"))));
      const session = repeating({ repeat: "1w" }, p("Bins"), inside);
      tick(session);
      expect(stored(session)).toEqual({ checked: true, repeat: "1w", repeatAt: "2026-11-18" });
    });

    test("checked again, it has a new day, not the one a browser gave it before", () => {
      const session = repeating({ checked: true, repeat: "1d", repeatAt: "2026-11-05" }, p("Stretch"));
      tick(session);
      expect(stored(session)).toEqual({ checked: false, repeat: "1d" });
      tick(session);
      expect(stored(session)).toEqual({ checked: true, repeat: "1d", repeatAt: "2026-11-12" });
    });

    test("one undo takes the check and its day back, and one redo makes both again", () => {
      const session = repeating({ checked: true, repeat: "1d", repeatAt: "2026-11-05" }, p("Stretch"));
      tick(session);
      applies(session, { type: "undo" });
      expect(stored(session)).toEqual({ checked: true, repeat: "1d", repeatAt: "2026-11-05" });
      applies(session, { type: "redo" });
      expect(stored(session)).toEqual({ checked: false, repeat: "1d" });
    });

    test("a to-do that does not repeat is checked, and nothing else about it changes", () => {
      const session = repeating({ repeatAt: "2026-11-05", color: "red" }, p("Once ", date("2026-11-13")));
      tick(session);
      expect(stored(session)).toEqual({ checked: true, repeatAt: "2026-11-05", color: "red" });
    });
  });

  test("block types: headings and lists from a paragraph, Text lifts a list item, a list's type cannot change", () => {
    const session = open([p("words"), node("bulletList", {}, item(p("outer"), node("bulletList", {}, item(p("inner"))))), node("futureBlock", {}, p("x"))]);
    const ref = () => session.ref(0);
    for (const [blockType, kind] of [
      ["heading1", "heading1"],
      ["heading3", "heading3"],
      ["paragraph", "paragraph"],
      ["task", "task"],
      ["paragraph", "paragraph"],
      ["ordered", "ordered"],
    ] as const) {
      const ack = applies(session, { type: "setBlockType", at: point(ref(), 2), blockType });
      expect(session.replica.blocks[0].kind).toBe(kind);
      // A retyped block is a new element: the caret keeps its offset there. A heading level change keeps the element.
      expect(ack.selection ?? range(ref(), 2)).toEqual(range(ref(), 2));
    }
    applies(session, { type: "setBlockType", at: point(ref(), 2), blockType: "ordered" });
    refuses(session, { type: "setBlockType", at: point(session.ref(2), 0), blockType: "paragraph" }, "unsupported");
    refuses(session, { type: "setBlockType", at: point(session.ref(1), 0), blockType: "heading1" }, "unsupported");
    refuses(session, { type: "setBlockType", at: point(session.ref(3), 0), blockType: "heading1" }, "protected");
    applies(session, { type: "setBlockType", at: point(session.ref(1), 0), blockType: "paragraph" });
    expect(session.replica.blocks[1]).toMatchObject({ kind: "paragraph" });
  });

  test("another list kind changes the whole list, in one step, with the caret where it was", () => {
    const task = (checked: boolean, ...children: ContentNode[]) => node("taskItem", { checked }, ...children);
    const shown = (session: ReturnType<typeof open>) =>
      session.replica.blocks.map(
        (block, i) =>
          `${"  ".repeat(block.depth ?? 0)}${block.continuation ? "+" : block.kind === "task" ? (block.checked ? "[x]" : "[ ]") : block.marker} ${session.text(i)}`,
      );
    const nested = node("bulletList", {}, item(p("one"), p("more")), item(p("two"), node("bulletList", {}, item(p("deep")))), item(p("three")));
    const tasks = node("taskList", {}, task(true, p("done")), task(false, p("open"), node("taskList", {}, task(true, p("in")))));
    for (const [body, at, blockType, after] of [
      [[nested], 2, "ordered", ["1. one", "+ more", "2. two", "  • deep", "3. three"]],
      [[nested], 1, "task", ["[ ] one", "+ more", "[ ] two", "  [ ] deep", "[ ] three"]],
      // On a line of the nested list, that one alone.
      [[nested], 3, "ordered", ["• one", "+ more", "• two", "  1. deep", "• three"]],
      [[tasks], 0, "bullet", ["• done", "• open", "  • in"]],
      [[tasks], 2, "ordered", ["[x] done", "[ ] open", "  1. in"]],
      // One of the new kind right above or below it takes the items in.
      [[node("orderedList", { start: 3 }, item(p("a"))), nested], 1, "ordered", ["3. a", "4. one", "+ more", "5. two", "  • deep", "6. three"]],
      [[tasks, nested], 0, "bullet", ["• done", "• open", "  • in", "• one", "+ more", "• two", "  • deep", "• three"]],
    ] as const) {
      const session = open([...body, p("end")], { trailingParagraph: true });
      const before = session.replica.blocks.map(({ ref: _, ...block }) => block);
      const { selection } = applies(session, { type: "setBlockType", at: point(session.ref(at), 2), blockType });
      expect(shown(session).slice(0, -1)).toEqual(after);
      expect(selection).toEqual(range(session.ref(at), 2));
      applies(session, { type: "undo" });
      expect(session.replica.blocks.map(({ ref: _, ...block }) => block)).toEqual(before);
    }
  });

  test("another list kind: refused with a card in the list and where it would copy too much, a new list in an item's quote", () => {
    const session = open([
      node("bulletList", {}, item(p("one"), node("futureBlock", {}, p("x"))), item(p("two"))),
      p("between"),
      node("bulletList", {}, item(p("w".repeat(13_000))), item(p("w".repeat(13_000)))),
      p("between"),
      node("bulletList", {}, item(p("three"), node("blockquote", {}, p("said")))),
    ]);
    const at = (text: string) => session.replica.blocks.findIndex((_, i) => session.text(i).startsWith(text));
    refuses(session, { type: "setBlockType", at: point(session.ref(at("two")), 0), blockType: "ordered" }, "protected");
    refuses(session, { type: "setBlockType", at: point(session.ref(at("www")), 0), blockType: "ordered" }, "too-large");
    applies(session, { type: "setBlockType", at: point(session.ref(at("said")), 0), blockType: "ordered" });
    expect(session.block(at("said"))).toMatchObject({ kind: "ordered", quote: 1, depth: 1 });
    expect(session.block(at("three"))).toMatchObject({ kind: "bullet", depth: 0 });
  });

  test("a divider goes after the root block holding the caret, a quote around its line, and the page never ends with either", () => {
    const session = open([node("bulletList", {}, item(p("in list"))), p("last")], { trailingParagraph: true });
    applies(session, { type: "insertBlock", at: point(session.ref(0), 1), blockType: "divider" });
    expect(session.texts()).toEqual(["in list", "---", "last"]);
    applies(session, { type: "insertBlock", at: point(session.ref(2), 1), blockType: "quote" });
    expect(session.replica.blocks.slice(2).map((block) => [block.kind, block.quote])).toEqual([
      ["paragraph", 1],
      ["paragraph", undefined],
    ]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["in list", "---", "last"]);
  });

  test("a divider puts the caret below it: at the start of the text after it, or in an empty paragraph made there", () => {
    const list = node("bulletList", {}, item(p("item")));
    for (const [body, at, texts, caret] of [
      [[p("above"), p("below")], 0, ["above", "---", "below"], 2],
      [[p("above"), heading("h", 2, "below")], 0, ["above", "---", "below"], 2],
      [[p("above")], 0, ["above", "---", ""], 2],
      // An empty line of the page gives its place to the divider.
      [[p("first"), p("")], 1, ["first", "---", ""], 2],
      [[p("first"), p(""), p("below")], 1, ["first", "---", "below"], 2],
      [[p(""), heading("h", 2, "below")], 0, ["---", "below"], 1],
      [[p("first"), heading("h", 2, "")], 1, ["first", "---", ""], 2],
      [[p("")], 0, ["---", ""], 1],
      [[p("first"), p(""), list, p("end")], 1, ["first", "---", "", "item", "end"], 2],
      // One in a list or a quote stays, below which the divider goes.
      [[node("bulletList", {}, item(p("item")), item(p(""))), p("end")], 1, ["item", "", "---", "end"], 3],
      [[p("above"), list, p("end")], 0, ["above", "---", "", "item", "end"], 2],
      [[p("above"), node("futureBlock", {}, p("payload"))], 0, ["above", "---", "", "[Block not shown on iPad]"], 2],
      [[list, p("end")], 0, ["item", "---", "end"], 2],
      [[], 0, ["---", ""], 1],
    ] as const) {
      const session = open(body, { trailingParagraph: true });
      const before = session.texts();
      const { selection } = applies(session, { type: "insertBlock", at: point(session.ref(at), 0), blockType: "divider" });
      expect(session.texts()).toEqual(texts);
      expect(selection).toEqual(range(session.ref(caret), 0));
      // What is typed next goes below the line, and the divider is one step to undo.
      applies(session, { type: "insert", at: selection!.from, text: "typed " });
      expect(session.texts()[caret]).toBe(`typed ${texts[caret]}`);
      applies(session, { type: "undo" });
      expect(session.texts()).toEqual(texts);
      applies(session, { type: "undo" });
      expect(session.texts()).toEqual(before);
    }
  });

  test("a quote chosen on an empty line takes that line in, with the caret in it", () => {
    const quoted = (session: ReturnType<typeof open>) => session.replica.blocks.map((block, i) => (block.quote ? "> " : "") + session.text(i));
    for (const [body, at, after] of [
      [[p("above"), p(""), p("below")], 1, ["above", "> ", "below"]],
      [[p(""), p("below")], 0, ["> ", "below"]],
      // The page never ends with a quote: the last line stays free below it, as in the web editor.
      [[p("above"), p("")], 1, ["above", "> ", ""]],
      [[p("")], 0, ["> ", ""]],
      [[], 0, ["> ", ""]],
    ] as const) {
      const session = open(body, { trailingParagraph: true });
      const before = quoted(session);
      const { selection } = applies(session, { type: "insertBlock", at: point(session.ref(at), 0), blockType: "quote" });
      expect(quoted(session)).toEqual(after);
      expect(selection).toEqual(range(session.ref(at), 0));
      applies(session, { type: "insert", at: selection!.from, text: "typed" });
      expect(quoted(session)[at]).toBe("> typed");
      applies(session, { type: "undo" });
      expect(quoted(session)).toEqual(after);
      applies(session, { type: "undo" });
      expect(quoted(session)).toEqual(before);
    }
    // The line keeps what it is: an empty heading becomes a heading in the quote.
    const session = open([heading("h", 2, ""), p("below")]);
    applies(session, { type: "insertBlock", at: point(session.ref(0), 0), blockType: "quote" });
    expect(session.block(0)).toMatchObject({ kind: "heading2", quote: 1 });
  });

  test("Quote puts a line with text in a quote, and chosen again takes it out, each in one step, with the caret where it was", () => {
    const quoted = (session: ReturnType<typeof open>) => session.replica.blocks.map((block, i) => (block.quote ? "> " : "") + session.text(i));
    const quote = node("blockquote", {}, p("one"), p("two"), p("three"));
    const list = node("bulletList", {}, item(p("first")), item(p("second")));
    for (const [body, at, after] of [
      [[p("above"), p("bold ", text("words", "bold")), p("below")], 1, ["above", "> bold words", "below"]],
      [[p("above"), p("last")], 1, ["above", "> last", ""]],
      [[quote, p("below")], 0, ["one", "> two", "> three", "below"]],
      [[quote, p("below")], 1, ["> one", "two", "> three", "below"]],
      [[quote, p("below")], 2, ["> one", "> two", "three", "below"]],
      [[node("blockquote", {}, p("only")), p("below")], 0, ["only", "below"]],
      [[node("callout", { emoji: "🧭", color: "blue-bg" }, p("one"), p("two")), p("below")], 1, ["one", "> two", "below"]],
      // A second paragraph of an item goes into a quote inside the item.
      [[node("bulletList", {}, item(p("item"), p("more"))), p("below")], 1, ["item", "> more", "below"]],
      // As on the web, a line of a list in a quote leaves its list first.
      [[node("blockquote", {}, list), p("below")], 0, ["> first", "> second", "below"]],
    ] as const) {
      const session = open(body, { trailingParagraph: true });
      const before = session.replica.blocks.map(({ ref: _, ...block }) => block);
      const { selection } = applies(session, { type: "insertBlock", at: point(session.ref(at), 2), blockType: "quote" });
      expect(quoted(session)).toEqual(after);
      expect(selection).toEqual(range(session.ref(at), 2));
      applies(session, { type: "undo" });
      expect(session.replica.blocks.map(({ ref: _, ...block }) => block)).toEqual(before);
    }
    // Marks and mentions stay.
    const session = open([p("above"), p("see ", text("words", "bold"), mention), p("below")]);
    const { runs } = session.block(1);
    for (const count of [1, undefined, 1]) {
      applies(session, { type: "insertBlock", at: point(session.ref(1), 4), blockType: "quote" });
      expect(session.block(1).quote).toBe(count);
      expect(session.block(1).runs).toEqual(runs);
      applies(session, { type: "undo" });
      expect(session.block(1).quote).toBe(count === 1 ? undefined : 1);
      expect(session.block(1).runs).toEqual(runs);
      applies(session, { type: "redo" });
    }
  });

  test("Quote is refused where the web's does nothing, on a line this version does not know whole, and where it would copy too much", () => {
    const session = open([
      node("bulletList", {}, item(p("item"))),
      p("known ", text("unknown", { type: "futureMark", attrs: {} })),
      node("blockquote", {}, p("one"), ...["a", "b", "c"].map((name) => p(name.repeat(9_000)))),
      p("w".repeat(24_000)),
    ]);
    refuses(session, { type: "insertBlock", at: point(session.ref(0), 1), blockType: "quote" }, "unsupported");
    refuses(session, { type: "insertBlock", at: point(session.ref(1), 1), blockType: "quote" }, "protected");
    refuses(session, { type: "insertBlock", at: point(session.ref(2), 1), blockType: "quote" }, "too-large");
    refuses(session, { type: "insertBlock", at: point(session.ref(6), 1), blockType: "quote" }, "too-large");
    // The last line leaves the others where they are.
    applies(session, { type: "insertBlock", at: point(session.ref(5), 1), blockType: "quote" });
    // An empty first line: Enter takes it out as well.
    const enter = open([p("above"), node("blockquote", {}, p(""), ...["a", "b", "c"].map((name) => p(name.repeat(9_000)))), p("below")]);
    refuses(enter, { type: "split", at: point(enter.ref(1), 0) }, "too-large");
  });

  /** Each line of the display as its text and the emoji of the callouts around it, `^` and `_` at their first and last line. */
  const inCallouts = (session: ReturnType<typeof open>) =>
    session.replica.blocks.map((block, index) => {
      const around = block.callouts?.map(({ emoji, first, last }) => `${first ? "^" : ""}${emoji}${last ? "_" : ""}`) ?? [];
      return [...around, session.texts()[index]].join(" ");
    });

  test("the callout command wraps the line and unwraps it again, and the caret stays where it was", () => {
    const session = open([p("one"), p("two"), node("bulletList", {}, item(p("item"), p("more"))), p("end")]);
    const wrapped = applies(session, { type: "toggleCallout", at: point(session.ref(1), 2) });
    expect(wrapped.selection).toEqual(range(session.ref(1), 2));
    expect(inCallouts(session)).toEqual(["one", "^💡_ two", "item", "more", "end"]);
    expect(session.replica.blocks[1].callouts![0]).toEqual({ ref: expect.any(String), emoji: "💡", first: true, last: true });
    const unwrapped = applies(session, { type: "toggleCallout", at: point(session.ref(1), 1) });
    expect(unwrapped.selection).toEqual(range(session.ref(1), 1));
    expect(inCallouts(session)).toEqual(["one", "two", "item", "more", "end"]);
    // In a list item, the line below the item's first one can go into a callout; the first cannot, as on the web.
    applies(session, { type: "toggleCallout", at: point(session.ref(3), 1) });
    expect(inCallouts(session)).toEqual(["one", "two", "item", "^💡_ more", "end"]);
    expect(session.replica.blocks[3]).toMatchObject({ continuation: true, depth: 0, callouts: [{ depth: 0 }] });
    refuses(session, { type: "toggleCallout", at: point(session.ref(2), 1) }, "unsupported");
    refuses(session, { type: "toggleCallout", at: point("missing", 0) }, "invalid-range");
    // The three commands came right after each other: one undo step, as on the web.
    applies(session, { type: "undo" });
    expect(inCallouts(session)).toEqual(["one", "two", "item", "more", "end"]);
  });

  test("a line taken out of the middle of a callout leaves one above it and one below it, both with its emoji and colour", () => {
    const session = open([node("callout", { emoji: "🧭", color: "red-bg", blockId: "b" }, p("a"), p("b"), p("c")), p("end")]);
    applies(session, { type: "toggleCallout", at: point(session.ref(1), 0) });
    expect(inCallouts(session)).toEqual(["^🧭_ a", "b", "^🧭_ c", "end"]);
    expect(session.replica.blocks.map((block) => block.callouts?.[0]?.background)).toEqual(["red", undefined, "red", undefined]);
    applies(session, { type: "undo" });
    expect(inCallouts(session)).toEqual(["^🧭 a", "🧭 b", "🧭_ c", "end"]);
  });

  test("Enter and Backspace at a callout's edges", () => {
    const session = open([p("above"), node("callout", { emoji: "🧭" }, p("first"), p("last")), p("below")]);
    // Enter at the end of the last line adds one in the callout.
    applies(session, { type: "split", at: point(session.ref(2), 4) });
    expect(inCallouts(session)).toEqual(["above", "^🧭 first", "🧭 last", "🧭_ ", "below"]);
    // Enter on that empty line ends the callout, as on the web.
    const below = applies(session, { type: "split", at: point(session.ref(3), 0) });
    expect(inCallouts(session)).toEqual(["above", "^🧭 first", "🧭_ last", "", "below"]);
    expect(below.selection).toEqual(range(session.ref(3), 0));
    // Backspace takes it back in, and there joins it to the line before; on the callout's first line it takes that line out.
    applies(session, { type: "joinBackward", at: point(session.ref(3), 0) });
    expect(inCallouts(session)).toEqual(["above", "^🧭 first", "🧭 last", "🧭_ ", "below"]);
    applies(session, { type: "joinBackward", at: point(session.ref(3), 0) });
    applies(session, { type: "joinBackward", at: point(session.ref(1), 0) });
    expect(inCallouts(session)).toEqual(["above", "first", "^🧭_ last", "below"]);
    // Backspace on the line below goes into the callout, and the page ends with an empty line.
    applies(session, { type: "joinBackward", at: point(session.ref(3), 0) });
    expect(inCallouts(session)).toEqual(["above", "first", "^🧭 last", "🧭_ below", ""]);
  });

  test("Enter on an empty line between others splits a callout, and both keep its emoji and colour; a card is never copied", () => {
    const callout = (...lines: ContentNode[]) => node("callout", { emoji: "🧭", color: "red-bg" }, ...lines);
    const session = open([callout(p("one"), p(""), p("three")), p("end")]);
    const first = applies(session, { type: "split", at: point(session.ref(1), 0) });
    expect(inCallouts(session)).toEqual(["^🧭_ one", "^🧭 ", "🧭_ three", "end"]);
    applies(session, { type: "split", at: first.selection!.from });
    expect(inCallouts(session)).toEqual(["^🧭_ one", "", "^🧭_ three", "end"]);
    expect(session.replica.blocks.map((block) => block.callouts?.[0]?.background)).toEqual(["red", undefined, "red", undefined]);

    const card = node("futureBlock", {}, p("x"));
    const above = open([callout(card, p("")), p("end")]);
    applies(above, { type: "split", at: point(above.ref(1), 0) });
    expect(inCallouts(above)).toEqual(["^🧭_ [Block not shown on iPad]", "", "end"]);
    const between = open([callout(p("one"), p(""), card), p("end")]);
    refuses(between, { type: "split", at: point(between.ref(1), 0) }, "protected");
    // Without a card below, a pasted blank line stays in the callout.
    const pasted = open([callout(p("one")), p("end")]);
    applies(pasted, { type: "paste", range: range(pasted.ref(0), 3, 3), text: "\n\ntwo" });
    expect(inCallouts(pasted)).toEqual(["^🧭 one", "🧭 ", "🧭_ two", "end"]);
  });

  test("a divider in a callout can be deleted; a card in one stays, and a line beside it leaves only where the card is not copied", () => {
    const divided = open([p("a"), node("callout", { emoji: "🧭" }, p("b"), node("horizontalRule"), p("c")), p("d")]);
    applies(divided, { type: "deleteBlock", block: divided.ref(2) });
    expect(inCallouts(divided)).toEqual(["a", "^🧭 b", "🧭_ c", "d"]);

    const card = node("futureBlock", {}, p("x"));
    const session = open([p("a"), node("callout", { emoji: "🧭" }, card, p("b"), card, p("c")), p("d")]);
    const shown = ["a", "^🧭 [Block not shown on iPad]", "🧭 b", "🧭 [Block not shown on iPad]", "🧭_ c", "d"];
    expect(inCallouts(session)).toEqual(shown);
    refuses(session, { type: "deleteBlock", block: session.ref(1) }, "protected");
    // A card on both sides: one of them would have to be copied into the second callout.
    refuses(session, { type: "toggleCallout", at: point(session.ref(2), 0) }, "protected");
    applies(session, { type: "insert", at: point(session.ref(2), 1), text: "!" });
    applies(session, { type: "toggleCallout", at: point(session.ref(4), 0) });
    expect(inCallouts(session)).toEqual(["a", "^🧭 [Block not shown on iPad]", "🧭 b!", "🧭_ [Block not shown on iPad]", "c", "d"]);
  });

  test("an empty Document's placeholder becomes a callout with an empty line", () => {
    const session = open([]);
    applies(session, { type: "toggleCallout", at: point(session.ref(0), 0) });
    expect(inCallouts(session)).toEqual(["^💡_ ", ""]);
    applies(session, { type: "undo" });
    expect(inCallouts(session)).toEqual([""]);
  });

  test("deleteBlock removes a divider; a card is protected and other blocks are unsupported", () => {
    const session = open([p("a"), node("horizontalRule"), node("futureBlock", {}, p("x")), p("b")]);
    refuses(session, { type: "deleteBlock", block: session.ref(2) }, "protected");
    refuses(session, { type: "deleteBlock", block: session.ref(0) }, "unsupported");
    refuses(session, { type: "deleteBlock", block: "missing" }, "invalid-range");
    applies(session, { type: "deleteBlock", block: session.ref(1) });
    expect(session.texts()).toEqual(["a", "[Block not shown on iPad]", "b"]);
  });
});

describe("marks and links", () => {
  test("marks toggle on a range; colours map to the model's text colour and highlight", () => {
    const session = open([p("alpha beta")]);
    const ref = session.ref(0);
    applies(session, { type: "toggleMark", range: range(ref, 0, 5), mark: { type: "bold" } });
    expect(session.block(0).runs[0]).toEqual({ text: "alpha", marks: [{ type: "bold" }] });
    applies(session, { type: "toggleMark", range: range(ref, 0, 5), mark: { type: "bold" } });
    expect(session.block(0).runs).toEqual([{ text: "alpha beta" }]);
    applies(session, { type: "toggleMark", range: range(ref, 6, 10), mark: { type: "color", color: "red" } });
    applies(session, { type: "toggleMark", range: range(ref, 6, 10), mark: { type: "highlight", color: "yellow" } });
    expect(session.block(0).runs[1]).toEqual({
      text: "beta",
      marks: [
        { type: "color", color: "red" },
        { type: "highlight", color: "yellow" },
      ],
    });
    refuses(session, { type: "toggleMark", range: range(ref, 2, 2), mark: { type: "bold" } }, "unsupported");
  });

  test("a mark over protected content is refused", () => {
    const session = open([p("one"), p("two ", node("futureInline", {}), " x")]);
    refuses(session, { type: "toggleMark", range: range(session.ref(0), 0, 6, session.ref(1)), mark: { type: "bold" } }, "protected");
    refuses(session, { type: "toggleMark", range: range(session.ref(1), 2, 6), mark: { type: "bold" } }, "protected");
  });

  test("setLink adds, replaces and removes a link in one undo step", () => {
    const session = open([p("see ", text("map", { type: "link", attrs: { href: "https://old.example" } }), " here")]);
    const ref = session.ref(0);
    applies(session, { type: "setLink", range: range(ref, 0, 7), href: "example.com" });
    expect(session.block(0).runs).toEqual([{ text: "see map", marks: [{ type: "link", href: "https://example.com" }] }, { text: " here" }]);
    applies(session, { type: "undo" });
    expect(session.block(0).runs[1]).toEqual({ text: "map", marks: [{ type: "link", href: "https://old.example" }] });
    applies(session, { type: "setLink", range: range(ref, 4, 7), href: null });
    expect(session.block(0).runs).toEqual([{ text: "see map here" }]);
    applies(session, { type: "setLink", range: range(ref, 0, 7), href: "https://example.com" });
    const link = session.block(0).runs[0];
    applies(session, { type: "setLink", range: range(ref, 0, 7), href: "example.com" });
    expect(session.block(0).runs[0]).toEqual(link);
    applies(session, { type: "undo" });
    expect(session.block(0).runs).toEqual([{ text: "see map here" }]);
    refuses(session, { type: "setLink", range: range(ref, 0, 3), href: "javascript:alert(1)" }, "invalid-text");
    refuses(session, { type: "setLink", range: range(ref, 3, 3), href: "https://example.com" }, "unsupported");
  });
});

describe("undo and redo", () => {
  test("undo restores the text and the selection the step started from, redo the text and the caret its edit left", () => {
    const session = open([p("hello")]);
    const ref = session.ref(0);
    refuses(session, { type: "undo" }, "undo-unavailable");
    applies(session, { type: "insert", at: point(ref, 5), text: "!" });
    const undone = applies(session, { type: "undo" });
    expect(session.text(0)).toBe("hello");
    expect(undone.selection).toEqual(range(ref, 5));
    const redone = applies(session, { type: "redo" });
    expect(session.text(0)).toBe("hello!");
    expect(redone.selection).toEqual(range(ref, 6));
    refuses(session, { type: "redo" }, "undo-unavailable");
  });

  test("a step of several edits: undo restores the selection before the first, redo the caret after the last", () => {
    const session = open([p("hello"), p("other")]);
    const [ref, other] = [session.ref(0), session.ref(1)];
    applies(session, { type: "delete", range: range(ref, 1, 4) });
    for (const [index, letter] of [..."abc"].entries()) applies(session, { type: "insert", at: point(ref, 1 + index), text: letter });
    pause(session);
    applies(session, { type: "insert", at: point(other, 0), text: "!" });
    applies(session, { type: "undo" });
    expect(applies(session, { type: "undo" }).selection).toEqual(range(ref, 1, 4));
    expect(session.texts()).toEqual(["hello", "other"]);
    expect(applies(session, { type: "redo" }).selection).toEqual(range(ref, 4));
    expect(applies(session, { type: "redo" }).selection).toEqual(range(other, 1));
    expect(session.texts()).toEqual(["habco", "!other"]);
  });

  const todo = node("taskList", {}, task(false, p("one two")));
  const items = node("bulletList", {}, item(p("before")), item(p("one two")));
  const STEPS: [string, ContentNode[], (ref: string) => Edit][] = [
    ["typing", [p("one two")], (ref) => ({ type: "insert", at: point(ref, 3), text: "X" })],
    ["typing over a word", [p("one two")], (ref) => ({ type: "replace", range: range(ref, 4, 7), text: "X" })],
    ["a soft break", [p("one two")], (ref) => ({ type: "insert", at: point(ref, 3), text: "\u2028" })],
    ["deleting a word", [p("one two")], (ref) => ({ type: "delete", range: range(ref, 1, 4) })],
    ["Return", [p("one two")], (ref) => ({ type: "split", at: point(ref, 3) })],
    ["Return at the start", [p("one two")], (ref) => ({ type: "split", at: point(ref, 0) })],
    ["Backspace at the start", [p("before"), p("one two")], (ref) => ({ type: "joinBackward", at: point(ref, 0) })],
    ["pasting lines over a word", [p("one two")], (ref) => ({ type: "paste", range: range(ref, 1, 4), text: "A\nB\nC" })],
    ["pasting lines over all of the text", [p("one two")], (ref) => ({ type: "paste", range: range(ref, 0, 7), text: "A\nB" })],
    ["pasting lines into code", [node("codeBlock", {}, text("one two"))], (ref) => ({ type: "paste", range: range(ref, 1, 4), text: "A\nB" })],
    ["Tab in code", [node("codeBlock", {}, text("one two"))], (ref) => ({ type: "indentCode", range: range(ref, 3, 3) })],
    ["bold on a word", [p("one two")], (ref) => ({ type: "toggleMark", range: range(ref, 1, 4), mark: { type: "bold" } })],
    ["a link on a word", [p("one two")], (ref) => ({ type: "setLink", range: range(ref, 1, 4), href: "https://example.com" })],
    ["a heading", [p("one two")], (ref) => ({ type: "setBlockType", at: point(ref, 3), blockType: "heading2" })],
    ["a list", [p("one two")], (ref) => ({ type: "setBlockType", at: point(ref, 3), blockType: "bullet" })],
    ["a quote", [p("one two")], (ref) => ({ type: "insertBlock", at: point(ref, 3), blockType: "quote" })],
    ["a callout", [p("one two")], (ref) => ({ type: "toggleCallout", at: point(ref, 3) })],
    ["code", [p("one two")], (ref) => ({ type: "setBlockType", at: point(ref, 3), blockType: "codeBlock" })],
    ["indenting", [items], (ref) => ({ type: "indent", at: point(ref, 3) })],
    ["outdenting", [items], (ref) => ({ type: "outdent", at: point(ref, 3) })],
    ["a checked to-do", [todo], (ref) => ({ type: "toggleTask", at: point(ref, 3) })],
    ["moving up", [p("before"), p("one two")], (ref) => ({ type: "moveBlock", range: range(ref, 1, 4), direction: "up" })],
    ["moving down", [p("one two")], (ref) => ({ type: "moveBlock", range: range(ref, 3), direction: "down" })],
  ];
  test.each(STEPS)("%s: undo restores the selection, redo a caret, and a letter typed then is all that changes", (_name, body, edit) => {
    const session = open([...body, p("below")]);
    const lines = () => session.replica.blocks.map(({ kind }, index) => `${kind}:${session.text(index)}`);
    const place = ({ block, offset }: Point) => [session.replica.blocks.findIndex(({ ref }) => ref === block), offset];
    const asked = edit(session.ref(-2));
    const before = "range" in asked ? asked.range : { from: (asked as { at: Point }).at, to: (asked as { at: Point }).at };
    const [page, from, to] = [lines(), place(before.from), place(before.to)];
    const left = applies(session, asked).selection?.to;
    const after = lines();
    const caret = left ? place(left) : to;
    const undone = applies(session, { type: "undo" });
    expect(lines()).toEqual(page);
    expect([place(undone.selection!.from), place(undone.selection!.to)]).toEqual([from, to]);
    const redone = applies(session, { type: "redo" });
    expect(lines()).toEqual(after);
    expect(redone.selection!.from).toEqual(redone.selection!.to);
    expect(place(redone.selection!.from)).toEqual(caret);
    applies(session, { type: "insert", at: redone.selection!.from, text: "¤" });
    expect(lines()).toEqual(
      after.map((line, index) => {
        const at = line.indexOf(":") + 1 + caret[1];
        return index === caret[0] ? `${line.slice(0, at)}¤${line.slice(at)}` : line;
      }),
    );
  });

  test("availability is published when it changes", () => {
    const session = open([p("hello")]);
    const states = () => session.deliveries.filter((delivery) => delivery.type === "state");
    applies(session, { type: "insert", at: point(session.ref(0), 5), text: "!" });
    expect(states()).toEqual([{ type: "state", canUndo: true, canRedo: false }]);
    applies(session, { type: "insert", at: point(session.ref(0), 6), text: "!" });
    expect(states()).toHaveLength(1);
    applies(session, { type: "undo" });
    expect(states().at(-1)).toEqual({ type: "state", canUndo: false, canRedo: true });
  });

  test("someone else's typing keeps a step of typing, in the same block and elsewhere", () => {
    const session = open([p("mine"), p("theirs")]);
    applies(session, { type: "insert", at: point(session.ref(0), 4), text: "!" });
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(session.doc));
    const peerBinding = bindDocument(peer.getXmlFragment(DOCUMENT_FIELD));
    const remote = (index: number, value: string) => {
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(session.doc, Y.encodeStateVector(peer)));
      const ref = session.ref(index);
      expect(peerBinding.apply({ type: "replaceText", range: range(ref, 0), text: value }, peerBinding.project().revision)).toMatchObject({ ok: true });
      Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(session.doc)), "remote");
      session.verify();
    };
    remote(1, "R");
    expect(session.controller.state()).toEqual({ canUndo: true, canRedo: false });
    remote(0, "R");
    expect(session.controller.state()).toEqual({ canUndo: true, canRedo: false });
    expect(session.deliveries.filter((delivery) => delivery.type === "remote")).toHaveLength(2);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["Rmine", "Rtheirs"]);
    peerBinding.destroy();
    peer.destroy();
  });
});

describe("batches", () => {
  test("typing in one batch is one model edit; the members before the last are acknowledged without patches", () => {
    const session = open([p("ab")]);
    const ref = session.ref(0);
    const acks = session.batch([..."xyz"].map((letter, index) => ({ type: "insert", at: point(ref, 2 + index), text: letter }) as Edit));
    expect(acks.map((ack) => ack.status)).toEqual(["applied", "applied", "applied"]);
    expect(acks.slice(0, 2).every((ack) => ack.status === "applied" && !ack.patch)).toBe(true);
    expect(session.text(0)).toBe("abxyz");
    session.verify();
    // Backspaces coalesce too.
    session.batch([
      { type: "delete", range: range(ref, 4, 5) },
      { type: "delete", range: range(ref, 3, 4) },
    ]);
    expect(session.text(0)).toBe("abx");
    session.verify();
  });

  test("a stale batch is refused whole; a refused member leaves the rest stale", () => {
    const session = open([p("ab"), node("futureBlock", {}, p("x"))]);
    const ref = session.ref(0);
    const before = canonicalState(session.doc);
    expect(session.batch([{ type: "insert", at: point(ref, 0), text: "x" }], session.replica.revision + 1)).toEqual([
      { sequence: expect.any(Number), status: "refused", reason: "stale" },
    ]);
    expect(canonicalState(session.doc)).toEqual(before);
    const acks = session.batch([
      { type: "insert", at: point(ref, 2), text: "c" },
      { type: "insert", at: point(ref, 9), text: "d" },
      { type: "insert", at: point(ref, 10), text: "e" },
    ]);
    expect(acks.map((ack) => (ack.status === "refused" ? ack.reason : ack.status))).toEqual(["applied", "invalid-range", "stale"]);
    expect(session.text(0)).toBe("abc");
    session.verify();
  });

  test("an edit other than text before the last member is unsupported", () => {
    const session = open([p("ab")]);
    const ref = session.ref(0);
    const acks = session.batch([
      { type: "split", at: point(ref, 1) },
      { type: "insert", at: point(ref, 0), text: "x" },
    ]);
    expect(acks.map((ack) => (ack.status === "refused" ? ack.reason : ack.status))).toEqual(["unsupported", "stale"]);
  });

  test("a read-only controller refuses edits as read-only", () => {
    const session = open([p("ab")]);
    session.controller.readOnly = true;
    const acks = session.batch([
      { type: "insert", at: point(session.ref(0), 0), text: "x" },
      { type: "insert", at: point(session.ref(0), 1), text: "y" },
    ]);
    expect(acks.map((ack) => (ack.status === "refused" ? ack.reason : ack.status))).toEqual(["read-only", "stale"]);
  });

  test("a batch that arrives while the document is in a transaction is refused as stale", () => {
    const session = open([p("ab")]);
    let acks: Acknowledgment[] = [];
    session.doc.transact(() => {
      acks = session.batch([{ type: "insert", at: point(session.ref(0), 0), text: "x" }]);
    });
    expect(acks).toMatchObject([{ status: "refused", reason: "stale" }]);
    session.verify();
  });

  test("resync answers with a snapshot of the current display", () => {
    const session = open([p("ab")]);
    session.controller.receive({ type: "resync" });
    expect(session.deliveries.at(-1)).toEqual({ type: "snapshot", snapshot: session.controller.snapshot() });
  });
});

describe("size caps on structural edits", () => {
  const long = "w".repeat(12_000);
  test("an edit that would copy more than the cap is refused as too large", () => {
    const session = open([node("bulletList", {}, item(p("first")), item(p(long), p(long))), p(long + long)]);
    refuses(session, { type: "indent", at: point(session.ref(1), 0) }, "too-large");
    refuses(session, { type: "split", at: point(session.ref(1), 10) }, "too-large");
    refuses(session, { type: "setBlockType", at: point(session.ref(3), 0), blockType: "heading1" }, "too-large");
    applies(session, { type: "insert", at: point(session.ref(3), 0), text: "fine" });
  });
  test("so are a line too long to go into a callout, and a callout too long to take a line out of", () => {
    const session = open([p(long + long), node("callout", { emoji: "🧭" }, p(long), p(long))]);
    refuses(session, { type: "toggleCallout", at: point(session.ref(0), 0) }, "too-large");
    refuses(session, { type: "toggleCallout", at: point(session.ref(2), 0) }, "too-large");
    refuses(session, { type: "joinBackward", at: point(session.ref(1), 0) }, "too-large");
    applies(session, { type: "insert", at: point(session.ref(1), 0), text: "fine" });
  });
});

describe("labels that depend on the day or the catalog", () => {
  test("follow the day and the catalog's version, not a cache of the first label", () => {
    let now = new Date("2026-03-08T12:00:00");
    let version = 1;
    const titles = new Map([["page-1", "Old title"]]);
    const doc = contentDocument([
      p("due ", node("dateMention", { date: "2026-03-09" }), " see ", node("pageLink", { pageId: "page-1", title: "Stored title" })),
      p("other"),
    ]);
    const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD));
    let replica: Snapshot | undefined;
    const controller = new DocumentController(context, {
      describe: documentDescriber(() => context.doc, {
        locale: "en",
        dateOrder: "mdy",
        now: () => now,
        pageTitle: (id) => titles.get(id),
        version: () => version,
      }),
      schedule: () => () => {},
      send(delivery) {
        if (delivery.type === "remote" && replica) replica = applyPatch(replica, delivery.patch);
        if (delivery.type === "acks" && replica)
          for (const ack of delivery.acks) if (ack.status === "applied" && ack.patch) replica = applyPatch(replica, ack.patch);
      },
    });
    replica = controller.snapshot();
    const labels = () => replica!.blocks[0].runs.flatMap((run) => (run.atom ? [run.atom.label] : []));
    try {
      expect(labels()).toEqual(["@Tomorrow", "Old title"]);
      // Nothing changes in the Document; the day turns.
      now = new Date("2026-03-09T00:05:00");
      controller.refreshLabels();
      expect(labels()).toEqual(["@Today", "Old title"]);
      // The page is renamed: the catalog's version says so.
      titles.set("page-1", "New title");
      version++;
      controller.refreshLabels();
      expect(labels()).toEqual(["@Today", "New title"]);
      // Any other change to the display checks the labels too.
      now = new Date("2026-03-10T09:00:00");
      const ref = replica.blocks[1].ref;
      controller.applyBatch({ revision: replica.revision, edits: [{ sequence: 1, edit: { type: "insert", at: point(ref, 5), text: "!" } }] });
      expect(labels()).toEqual(["@Yesterday", "New title"]);
      expect(replica.blocks.map(normalizeBlock)).toEqual(controller.snapshot().blocks.map(normalizeBlock));
    } finally {
      controller.destroy();
      context.destroy();
      doc.destroy();
    }
  });
});

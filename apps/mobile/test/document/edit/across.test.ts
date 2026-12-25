import { afterEach, describe, expect, test } from "vitest";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { type Acknowledgment, type Edit, type Refused } from "../../../src/document/input/protocol";
import { CAPTURE_WINDOW_MS, UPDATE_LIMIT } from "../../../src/document/edit/context";
import { COPY_LIMIT, INSERT_LIMIT, PASTE_LINE_LIMIT } from "../../../src/document/edit/controller";
import { canonicalState, contentDocument, editing, point, releasedPeer } from "./helpers";

/**
 * Edits over a selection that spans several blocks, as the input sends them: delete, type over, paste over and Return
 * over. What the page looks like after each is the model's decision, held against the web's own editor in
 * `apps/web/test/documentModelRanges.test.ts`; here is what the controller makes of it.
 */

const { text, paragraph, heading, node } = content;
const p = (value: string, ...rest: (ContentNode | string)[]) => paragraph(null, value, ...rest);
const list = (type: string, item: string, ...items: ContentNode[][]) =>
  node(type, {}, ...items.map((children) => node(item, item === "taskItem" ? { checked: false } : {}, ...children)));
const bullets = (...items: ContentNode[][]) => list("bulletList", "listItem", ...items);
const callout = (...lines: ContentNode[]) => node("callout", { emoji: "🧭", color: "blue-bg" }, ...lines);
const divider = node("horizontalRule");
/** A block the iPad shows as a card. */
const table = node("table", {}, node("tableRow", {}, node("tableCell", {}, p("cell"))));
const mention = node("userMention", { id: "m", userId: "u", name: "Ada" });
const br = node("hardBreak");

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

/** From an offset in the display block at `first` to one in the block at `last`; negative places count from the end. */
const range = (session: Session, first: number, from: number, last: number, to: number) => ({
  from: point(session.ref(first), from),
  to: point(session.ref(last), to),
});

function applies(session: Session, edit: Edit) {
  const ack = session.edit(edit);
  expect(ack).toMatchObject({ status: "applied" });
  session.verify();
  return ack as Extract<Acknowledgment, { status: "applied" }>;
}

/** A refusal leaves every item of the Document as it was, releases nothing and keeps what can be undone. */
function refuses(session: Session, edit: Edit, refused: Refused) {
  const before = canonicalState(session.doc);
  const steps = session.context.undoManager.undoStack.length;
  let released = 0;
  const stop = session.context.onUpdate(() => released++);
  const { sequence: _sequence, ...ack } = session.edit(edit);
  stop();
  expect(ack).toEqual({ status: "refused", ...refused });
  expect(canonicalState(session.doc)).toEqual(before);
  expect(released).toBe(0);
  expect(session.context.undoManager.undoStack.length).toBe(steps);
  session.verify();
}

/** The caret an acknowledgment leaves, by the text before it. */
function caret(session: Session, ack: Extract<Acknowledgment, { status: "applied" }>) {
  const { from, to } = ack.selection!;
  expect(from).toEqual(to);
  const index = session.replica.blocks.findIndex(({ ref }) => ref === from.block);
  return [index, session.text(index).slice(0, from.offset)];
}

const kinds = (session: Session) => session.replica.blocks.map(({ kind }) => kind);

/** Four lines of a family, as the page holds them, and their kind on the iPad. */
const LINES = ["one 1", "two 2", "three 3", "four 4"];
const FAMILIES: Record<string, { body: ContentNode[]; kind: string }> = {
  paragraphs: { body: LINES.map((line) => p(line)), kind: "paragraph" },
  "headings 2": { body: LINES.map((line, index) => heading(`h${index}`, 2, line)), kind: "heading2" },
  bullets: { body: [bullets(...LINES.map((line) => [p(line)]))], kind: "bullet" },
  numbers: { body: [list("orderedList", "listItem", ...LINES.map((line) => [p(line)]))], kind: "ordered" },
  "to-dos": { body: [list("taskList", "taskItem", ...LINES.map((line) => [p(line)]))], kind: "task" },
  quote: { body: [node("blockquote", {}, ...LINES.map((line) => p(line)))], kind: "paragraph" },
  callout: { body: [callout(...LINES.map((line) => p(line)))], kind: "paragraph" },
};

describe.each(Object.entries(FAMILIES))("over lines of %s", (_name, { body, kind }) => {
  const page = () => open(p("above"), ...body, p("below"));

  test.each([
    [2, ["one", "three 3", "four 4"], " 2"],
    [4, ["one"], " 4"],
  ])("deleting from the first line into line %i joins what is left; one undo brings it all back, selected", (last, left, rest) => {
    const session = page();
    const selection = range(session, 1, 3, last, session.text(last).length - 2);
    const lines = ["above", left[0] + rest, ...left.slice(1), "below"];
    expect(caret(session, applies(session, { type: "delete", range: selection }))).toEqual([1, "one"]);
    expect(session.texts()).toEqual(lines);
    expect(session.replica.blocks[1].kind).toBe(kind);
    const undone = applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["above", ...LINES, "below"]);
    expect(undone.selection).toEqual(range(session, 1, 3, last, session.text(last).length - 2));
    applies(session, { type: "redo" });
    expect(session.texts()).toEqual(lines);
  });

  test("typing over puts the text in the first line's place, in the same undo step", () => {
    const session = page();
    expect(caret(session, applies(session, { type: "replace", range: range(session, 1, 3, 3, 5), text: "X" }))).toEqual([1, "oneX"]);
    expect(session.texts()).toEqual(["above", "oneX 3", "four 4", "below"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["above", ...LINES, "below"]);
    expect(session.controller.state().canUndo).toBe(false);
  });

  test("pasting three lines over makes a line of each, as Enter does; so does Return with none", () => {
    const session = page();
    expect(caret(session, applies(session, { type: "paste", range: range(session, 1, 3, 3, 5), text: "A\nB\nC" })).at(1)).toBe("C");
    expect(session.texts()).toEqual(["above", "oneA", "B", "C 3", "four 4", "below"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["above", ...LINES, "below"]);
    expect(caret(session, applies(session, { type: "paste", range: range(session, 1, 3, 3, 5), text: "\n" }))).toEqual([2, ""]);
    expect(session.texts()).toEqual(["above", "one", " 3", "four 4", "below"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["above", ...LINES, "below"]);
    expect(session.controller.state().canUndo).toBe(false);
  });

  test.each([
    ["two lines", 2, 3],
    ["all lines", 1, 4],
  ])("a paste over %s that starts with a blank line keeps it, and the next line is of their kind", (_which, first, last) => {
    const session = page();
    for (const [pasted, blank] of [
      ["\nB", 1],
      ["\n\nB\u2028b\nC\n", 2],
    ] as const) {
      const ack = applies(session, { type: "paste", range: range(session, first, 0, last, session.text(last).length), text: pasted });
      const lines = pasted.split("\n");
      expect(session.texts()).toEqual(["above", ...LINES.slice(0, first - 1), ...lines, ...LINES.slice(last), "below"]);
      expect(session.replica.blocks[first + blank].kind).toBe(kind);
      expect(caret(session, ack)).toEqual([first + lines.length - 1, lines.at(-1)]);
      applies(session, { type: "undo" });
      expect(session.texts()).toEqual(["above", ...LINES, "below"]);
      expect(session.controller.state().canUndo).toBe(false);
    }
  });
});

describe("over several blocks", () => {
  test("a paste that starts with a blank line, from the end of a heading on, leaves the heading and makes paragraphs, as Enter does", () => {
    const session = open(heading("h", 2, "Title"), heading("i", 2, "gone"), p("below"));
    applies(session, { type: "paste", range: range(session, 0, 5, 1, 4), text: "\nB" });
    expect([session.texts(), kinds(session)]).toEqual([
      ["Title", "B", "below"],
      ["heading2", "paragraph", "paragraph"],
    ]);
  });

  test("a paste that starts with a blank line, over lists inside something else, leaves the line below alone", () => {
    const nested = open(bullets([p("one"), bullets([p("two")], [p("three")])], [p("four")]), p("below"));
    applies(nested, { type: "paste", range: range(nested, 1, 0, 2, 5), text: "\nB" });
    expect(nested.texts()).toEqual(["one", "", "B", "four", "below"]);
    const quoted = open(p("above"), node("blockquote", {}, p("one"), bullets([p("two")], [p("three")])), p("below"));
    applies(quoted, { type: "paste", range: range(quoted, 1, 0, 3, 5), text: "\nB" });
    expect(quoted.texts()).toEqual(["above", "", "B", "below"]);
  });

  test("one line pasted over is typed over; a line break over is a hard break", () => {
    const session = open(p("one"), p("two"), p("three"));
    applies(session, { type: "paste", range: range(session, 0, 1, 1, 2), text: "XY" });
    expect(session.texts()).toEqual(["oXYo", "three"]);
    expect(caret(session, applies(session, { type: "replace", range: range(session, 0, 1, 1, 2), text: "\u2028" }))).toEqual([0, "o\u2028"]);
    expect(session.texts()).toEqual(["o\u2028ree"]);
    applies(session, { type: "undo" });
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["one", "two", "three"]);
  });

  test("pasted lines with hard breaks in the first, a middle and the last one", () => {
    const session = open(p("one"), p("two"), p("three"));
    const ack = applies(session, { type: "paste", range: range(session, 0, 1, 2, 2), text: "\u2028a\nb\u2028c\nd\u2028" });
    expect(session.texts()).toEqual(["o\u2028a", "b\u2028c", "d\u2028ree"]);
    expect(caret(session, ack)).toEqual([2, "d\u2028"]);
  });

  test("the whole page: one empty line is left, and lines pasted over it are paragraphs", () => {
    const session = open(p("Title"), bullets([p("item")]), p("end"));
    const whole = () => range(session, 0, 0, session.replica.blocks.length - 1, session.text(-1).length);
    applies(session, { type: "delete", range: whole() });
    expect([session.texts(), kinds(session)]).toEqual([[""], ["paragraph"]]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["Title", "item", "end"]);
    applies(session, { type: "paste", range: whole(), text: "a\nb" });
    expect(session.texts()).toEqual(["a", "b"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["Title", "item", "end"]);
  });

  test("only the break between two lines selected: they are joined", () => {
    const session = open(p("one"), p("two"));
    applies(session, { type: "delete", range: range(session, 0, 3, 1, 0) });
    expect(session.texts()).toEqual(["onetwo"]);
  });

  test("marks, mentions and line breaks of the lines the range cuts through stay with their text", () => {
    const session = open(p("a ", text("bold", "bold"), " x"), p("gone"), p("y", mention, text("slant", "italic"), br, "z"));
    applies(session, { type: "delete", range: range(session, 0, 6, 2, 1) });
    expect(session.block(0).runs).toMatchObject([
      { text: "a " },
      { text: "bold", marks: [{ type: "bold" }] },
      { atom: { label: "@Ada" } },
      { text: "slant", marks: [{ type: "italic" }] },
      { text: "\u2028z" },
    ]);
  });

  test("a deletion is an undo step of its own between typing just before and just after it", () => {
    const session = open(p("one"), p("two"), p("three"));
    applies(session, { type: "insert", at: point(session.ref(0), 3), text: "!" });
    applies(session, { type: "delete", range: range(session, 0, 2, 1, 1) });
    applies(session, { type: "insert", at: point(session.ref(0), 2), text: "?" });
    expect(session.texts()).toEqual(["on?wo", "three"]);
    applies(session, { type: "delete", range: range(session, 0, 1, 1, 1) });
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["on?wo", "three"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["onwo", "three"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["one!", "two", "three"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["one", "two", "three"]);
  });

  test("keys typed right after the first one over a range are in its undo step, those after a pause in one of their own", async () => {
    const session = open(p("one"), p("two"), p("three"));
    applies(session, { type: "insert", at: point(session.ref(0), 3), text: "!" });
    applies(session, { type: "replace", range: range(session, 0, 2, 1, 1), text: "a" });
    const type = (offset: number, text: string) => applies(session, { type: "insert", at: point(session.ref(0), offset), text });
    type(3, "b");
    type(4, "c");
    // Yjs keeps the time by itself: a real pause.
    await new Promise((resolve) => setTimeout(resolve, CAPTURE_WINDOW_MS + 20));
    type(5, "d");
    expect(session.texts()).toEqual(["onabcdwo", "three"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["onabcwo", "three"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["one!", "two", "three"]);
    applies(session, { type: "redo" });
    expect(session.texts()).toEqual(["onabcwo", "three"]);
  });

  test("what undo of a large range brings back is a step of its own, which typing cannot take past the limit", () => {
    const line = "雨".repeat(9_000);
    const session = open(p(line), p(line), p("end"));
    applies(session, { type: "replace", range: range(session, 0, 0, 1, 9_000), text: "a" });
    applies(session, { type: "insert", at: point(session.ref(0), 1), text: "b" });
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual(["a", "end"]);
    applies(session, { type: "undo" });
    expect(session.texts()).toEqual([line, line, "end"]);
  });

  test("in a batch it follows typing in one line, and is refused as stale after a refused member", () => {
    const session = open(p("one"), p("two"), p("three"));
    const [first, second] = [session.ref(0), session.ref(1)];
    const acks = session.batch([
      { type: "insert", at: point(first, 0), text: "x" },
      { type: "delete", range: { from: point(first, 2), to: point(second, 1) } },
    ]);
    expect(acks.map(({ status }) => status)).toEqual(["applied", "applied"]);
    expect(session.texts()).toEqual(["xowo", "three"]);
    session.verify();
    const refused = session.batch([
      { type: "insert", at: point(first, 99), text: "x" },
      { type: "delete", range: { from: point(first, 2), to: point(session.ref(1), 1) } },
    ]);
    expect(refused).toMatchObject([{ reason: "invalid-range" }, { reason: "stale" }]);
    expect(session.texts()).toEqual(["xowo", "three"]);
  });

  test("what leaves the iPad for one edit is what another device needs for it, and for its undo", () => {
    const session = open(p("one"), bullets([p("two")], [p("three")]), p("four"));
    const peer = releasedPeer(session.context);
    applies(session, { type: "paste", range: range(session, 0, 1, 2, 2), text: "a\nb\u2028c\nd" });
    peer.check();
    applies(session, { type: "undo" });
    peer.check();
    expect(session.texts()).toEqual(["one", "two", "three", "four"]);
  });
});

describe("dividers and cards", () => {
  test("a divider between the lines goes with them", () => {
    const session = open(p("one"), divider, p("two"));
    applies(session, { type: "delete", range: range(session, 0, 1, 2, 1) });
    expect(session.texts()).toEqual(["owo"]);
  });

  test("a divider at either end goes when it is selected and stays when the range only touches it", () => {
    const page = () => open(p("top"), divider, p("one"), p("two"), divider, p("end"));
    const cases: [from: [number, number], to: [number, number], left: string[]][] = [
      [
        [1, 0],
        [3, 1],
        ["top", "wo", "---", "end"],
      ],
      [
        [1, 1],
        [3, 1],
        ["top", "---", "wo", "---", "end"],
      ],
      [
        [2, 1],
        [4, 1],
        ["top", "---", "o", "end"],
      ],
      [
        [2, 1],
        [4, 0],
        ["top", "---", "o", "---", "end"],
      ],
      [
        [1, 0],
        [4, 1],
        ["top", "", "end"],
      ],
      [
        [0, 3],
        [1, 1],
        ["top", "one", "two", "---", "end"],
      ],
      [
        [1, 0],
        [2, 0],
        ["top", "one", "two", "---", "end"],
      ],
    ];
    for (const [from, to, left] of cases) {
      const session = page();
      applies(session, { type: "delete", range: range(session, ...from, ...to) });
      expect(session.texts(), `${from} to ${to}`).toEqual(left);
      applies(session, { type: "undo" });
      expect(session.texts(), `${from} to ${to}, undone`).toEqual(["top", "---", "one", "two", "---", "end"]);
    }
    const session = page();
    expect(caret(session, applies(session, { type: "replace", range: range(session, 1, 0, 4, 1), text: "X" }))).toEqual([1, "X"]);
    expect(session.texts()).toEqual(["top", "X", "end"]);
  });

  test("nothing but dividers: they go, and there is no line to type in", () => {
    const session = open(p("top"), divider, divider, p("end"));
    refuses(session, { type: "replace", range: range(session, 1, 0, 2, 1), text: "X" }, { reason: "unsupported" });
    applies(session, { type: "delete", range: range(session, 1, 0, 2, 1) });
    expect(session.texts()).toEqual(["top", "end"]);
  });

  test("a card in the range refuses every edit and is named; one that it only touches is not in it", () => {
    const session = open(p("top"), table, p("one"), p("two"), table, p("end"));
    applies(session, { type: "insert", at: point(session.ref(0), 0), text: "x" });
    const over = range(session, 0, 1, 2, 1);
    const card = { reason: "protected", name: session.replica.blocks[1].label } as const;
    expect(card.name).toBe("Table");
    refuses(session, { type: "delete", range: over }, card);
    refuses(session, { type: "replace", range: over, text: "X" }, card);
    refuses(session, { type: "paste", range: over, text: "X\nY" }, card);
    refuses(session, { type: "delete", range: range(session, 1, 0, 3, 1) }, card);
    refuses(session, { type: "delete", range: range(session, 3, 1, 4, 1) }, card);
    applies(session, { type: "delete", range: range(session, 1, 1, 4, 0) });
    expect(session.texts()).toEqual(["xtop", "[Table]", "", "[Table]", "end"]);
  });

  test("a line holding something the iPad does not know refuses the edit, by how its text starts", () => {
    const session = open(p("top"), p("before ", node("futureInline", { a: 1 }), " after"), p("end"));
    refuses(
      session,
      { type: "delete", range: range(session, 0, 1, 2, 1) },
      { reason: "protected", name: expect.stringMatching(/^before /) as unknown as string },
    );
    refuses(
      session,
      { type: "delete", range: range(session, 0, 1, 1, 2) },
      { reason: "protected", name: expect.stringMatching(/^before /) as unknown as string },
    );
  });
});

describe("callouts", () => {
  /** The lines, each with the emoji of the callout it is in. */
  const boxes = (session: Session) =>
    session.replica.blocks.map(({ callouts }, index) => (callouts ?? []).map(({ emoji }) => emoji).join("") + session.text(index));
  const page = () => open(p("one"), callout(p("two"), p("three"), p("four")), p("five"), p("six"));

  test("one that lies whole in the range goes with it", () => {
    const session = page();
    applies(session, { type: "delete", range: range(session, 0, 1, 4, 1) });
    expect(boxes(session)).toEqual(["oive", "six"]);
    applies(session, { type: "undo" });
    expect(boxes(session)).toEqual(["one", "🧭two", "🧭three", "🧭four", "five", "six"]);
    applies(session, { type: "replace", range: range(session, 0, 3, 4, 0), text: "X" });
    expect(boxes(session)).toEqual(["oneXfive", "six"]);
  });

  test("one that the range starts or ends in keeps its box, its emoji and colour, and loses the lines in the range", () => {
    const cases: [from: [number, number], to: [number, number], left: string[]][] = [
      [
        [0, 1],
        [2, 2],
        ["oree", "🧭four", "five", "six"],
      ],
      [
        [2, 2],
        [4, 1],
        ["one", "🧭two", "🧭thive", "six"],
      ],
      [
        [1, 1],
        [3, 1],
        ["one", "🧭tour", "five", "six"],
      ],
    ];
    for (const [from, to, left] of cases) {
      const session = page();
      const { ref, background } = session.replica.blocks[1].callouts![0];
      applies(session, { type: "delete", range: range(session, ...from, ...to) });
      expect(boxes(session), `${from} to ${to}`).toEqual(left);
      expect(session.replica.blocks.find(({ callouts }) => callouts)!.callouts).toMatchObject([{ ref, background, first: true }]);
      applies(session, { type: "undo" });
      expect(boxes(session), `${from} to ${to}, undone`).toEqual(["one", "🧭two", "🧭three", "🧭four", "five", "six"]);
    }
  });

  test("one with an attribute of a later version refuses the edit, by name", () => {
    const session = open(p("one"), node("callout", { emoji: "🧭", futureData: "1" }, p("two")), p("three"));
    const card = { reason: "protected", name: session.replica.blocks[1].label } as const;
    expect(card.name).toBe("Highlighted block");
    for (const edit of [
      { type: "delete", range: range(session, 0, 1, 2, 1) },
      { type: "replace", range: range(session, 0, 1, 2, 1), text: "X" },
      { type: "paste", range: range(session, 0, 1, 2, 1), text: "X\nY" },
    ] as const)
      refuses(session, edit, card);
  });
});

describe("refusals", () => {
  test("ranges that are none, text that is not valid, formatting", () => {
    const session = open(p("one"), p("two 😀"));
    const [first, second] = [session.ref(0), session.ref(1)];
    refuses(session, { type: "delete", range: { from: point(second, 1), to: point(first, 1) } }, { reason: "invalid-range" });
    refuses(session, { type: "delete", range: { from: point(first, 1), to: point(second, 5) } }, { reason: "invalid-range" });
    refuses(session, { type: "delete", range: { from: point(first, 1), to: point("gone", 1) } }, { reason: "invalid-range" });
    refuses(session, { type: "replace", range: range(session, 0, 1, 1, 1), text: "\uFFFC" }, { reason: "invalid-text" });
    refuses(session, { type: "toggleMark", range: range(session, 0, 1, 1, 1), mark: { type: "bold" } }, { reason: "unsupported" });
  });

  test("a deletion that undo could not bring back", () => {
    const line = "lorem ipsum ".repeat(100);
    const session = open(p("top"), ...Array.from({ length: Math.ceil((1.2 * UPDATE_LIMIT) / line.length) }, () => p(line)), p("end"));
    const last = session.replica.blocks.length - 1;
    applies(session, { type: "insert", at: point(session.ref(0), 0), text: "x" });
    for (const edit of [
      { type: "delete", range: range(session, 0, 1, last, 1) },
      { type: "replace", range: range(session, 0, 1, last, 1), text: "X" },
      { type: "paste", range: range(session, 0, 1, last, 1), text: "X\nY" },
    ] as const)
      refuses(session, edit, { reason: "range-too-large" });
    // The half of it can go, and come back.
    applies(session, { type: "delete", range: range(session, 0, 1, Math.floor(last / 2), 1) });
    applies(session, { type: "undo" });
    expect(session.replica.blocks.length).toBe(last + 1);
  });

  test("a paste over a range that undo could not bring back with what its lines moved", () => {
    // The range alone fits, and so does what an empty line in a list copies: the items after it. Both together do not.
    const long = "lorem ipsum ".repeat(100);
    const gone = Array.from({ length: Math.floor((0.7 * UPDATE_LIMIT) / long.length) }, () => [p(long)]);
    const rest = Array.from({ length: 17 }, () => [p("漢字".repeat(500))]);
    const session = open(bullets([p("first")], ...gone, [p("last")], ...rest), p("end"));
    const last = 1 + gone.length;
    applies(session, { type: "delete", range: range(session, 0, 1, last, 4) });
    applies(session, { type: "undo" });
    applies(session, { type: "paste", range: range(session, last, 4, last, 4), text: "\n\n" });
    applies(session, { type: "undo" });
    expect(session.edit({ type: "paste", range: range(session, 0, 1, last, 4), text: "\n\n" })).toMatchObject({ status: "refused", reason: "range-too-large" });
    session.verify();
    expect(session.replica.blocks.length).toBe(last + 1 + rest.length + 1);
  });

  test("more than one edit may write or copy", () => {
    const session = open(p("one"), p("two"), p("x".repeat(COPY_LIMIT + 10)), p("end"));
    const over = range(session, 0, 1, 1, 1);
    refuses(session, { type: "replace", range: over, text: "x".repeat(INSERT_LIMIT + 1) }, { reason: "too-large" });
    refuses(session, { type: "paste", range: over, text: "x\n".repeat(PASTE_LINE_LIMIT) }, { reason: "too-large" });
    // What is left of the last line moves into the first one.
    refuses(session, { type: "delete", range: range(session, 0, 1, 2, 1) }, { reason: "too-large" });
    applies(session, { type: "delete", range: range(session, 0, 1, 2, COPY_LIMIT) });
    expect(session.texts()).toEqual([`o${"x".repeat(10)}`, "end"]);
  });
});

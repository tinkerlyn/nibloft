import { afterEach, describe, expect, test } from "vitest";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { type Acknowledgment, type BlockFormat, type BlockKind, type Edit, type Refused, type Selection } from "../../../src/document/input/protocol";
import { CAPTURE_WINDOW_MS, UPDATE_LIMIT } from "../../../src/document/edit/context";
import { COPY_LIMIT, INSERT_LIMIT, PASTE_LINE_LIMIT } from "../../../src/document/edit/controller";
import { canonicalState, contentDocument, editing, point, releasedPeer } from "./helpers";

/**
 * Edits over a selection that spans several blocks, as the input sends them: delete, type over, paste over and Return
 * over, marks and links, block types, quotes, callouts and depth. What the page looks like after each is the model's
 * decision, held against the web's own editor in `apps/web/test/documentModelRanges.test.ts`, `documentModelMarks.test.ts`
 * and `documentModelFormatBlocks.test.ts`; here is what the controller makes of it.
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

describe("marks and links", () => {
  /** Each line with its marks: `*b*` bold, `[l]` a link, `{c}` a colour, `<k>` code, `_i_` another. */
  const SIGNS: Record<string, [string, string]> = { bold: ["*", "*"], link: ["[", "]"], color: ["{", "}"], highlight: ["(", ")"], code: ["<", ">"] };
  const shown = (session: Session) =>
    session.replica.blocks.map(({ runs, kind }) =>
      kind === "card" || kind === "divider"
        ? `#${kind}`
        : runs
            .map((run) => (run.marks ?? []).reduce((value, { type }) => (SIGNS[type] ?? ["_", "_"]).join(value), run.atom ? run.atom.label : run.text))
            .join("")
            .replaceAll("**", ""),
    );
  const bold = (selection: Selection): Edit => ({ type: "toggleMark", range: selection, mark: { type: "bold" } });

  test.each(Object.entries(FAMILIES))("bold over two and four lines of %s, and off again; each is one undo step", (_name, { body }) => {
    const session = open(p("above"), ...body, p("below"));
    const plain = ["above", ...LINES, "below"];
    for (const [last, lines] of [
      [2, ["one* 1*", "*two* 2", "three 3", "four 4"]],
      [4, ["one* 1*", "*two 2*", "*three 3*", "*fou*r 4"]],
    ] as const) {
      const over = range(session, 1, 3, last, 3);
      const refs = session.replica.blocks.map(({ ref }) => ref);
      expect(applies(session, bold(over)).selection).toEqual(over);
      expect(shown(session)).toEqual(["above", ...lines, "below"]);
      expect(session.replica.blocks.map(({ ref }) => ref)).toEqual(refs);
      expect(applies(session, bold(over)).selection).toEqual(over);
      expect(shown(session)).toEqual(plain);
      expect(applies(session, { type: "undo" }).selection).toEqual(over);
      expect(shown(session)).toEqual(["above", ...lines, "below"]);
      applies(session, { type: "undo" });
      expect([shown(session), session.controller.state().canUndo]).toEqual([plain, false]);
      applies(session, { type: "redo" });
      expect(shown(session)).toEqual(["above", ...lines, "below"]);
      applies(session, { type: "undo" });
    }
  });

  test("on where only some of the text has it, off where all has it; colours, highlight and code too", () => {
    const session = open(p("a", text("b", "bold")), p("", text("c", "bold")), p("d"));
    applies(session, bold(range(session, 0, 1, 1, 1)));
    expect(shown(session)).toEqual(["ab", "c", "d"]);
    applies(session, { type: "undo" });
    applies(session, bold(range(session, 0, 0, 1, 1)));
    expect(shown(session)).toEqual(["*ab*", "*c*", "d"]);
    for (const mark of [
      { type: "color", color: "red" },
      { type: "highlight", color: "yellow" },
    ] as const) {
      applies(session, { type: "toggleMark", range: range(session, 1, 0, 2, 1), mark });
      expect(session.block(2).runs).toEqual([{ text: "d", marks: [mark] }]);
      applies(session, { type: "toggleMark", range: range(session, 1, 0, 2, 1), mark });
      expect(shown(session)).toEqual(["*ab*", "*c*", "d"]);
    }
    applies(session, { type: "toggleMark", range: range(session, 0, 1, 2, 1), mark: { type: "code" } });
    expect(shown(session)).toEqual(["*a*<b>", "<c>", "<d>"]);
    // Code takes no other mark, and so counts as having it.
    applies(session, bold(range(session, 0, 0, 2, 1)));
    expect(shown(session)).toEqual(["a<b>", "<c>", "<d>"]);
  });

  test("a link over several lines is set, replaced and taken off, each in one step", () => {
    const session = open(p("see ", text("map", { type: "link", attrs: { href: "https://old.example/" } })), bullets([p("two")]), p("end"));
    const over = range(session, 0, 2, 2, 2);
    const links = () =>
      session.replica.blocks.map(({ runs }) => runs.flatMap(({ marks }) => marks ?? []).map((mark) => (mark.type === "link" ? mark.href : "")));
    applies(session, { type: "setLink", range: over, href: "example.com" });
    expect(shown(session)).toEqual(["se[e map]", "[two]", "[en]d"]);
    expect(links()).toEqual(Array(3).fill(["https://example.com"]));
    applies(session, { type: "undo" });
    expect([shown(session), links()]).toEqual([
      ["see [map]", "two", "end"],
      [["https://old.example/"], [], []],
    ]);
    applies(session, { type: "redo" });
    expect(applies(session, { type: "setLink", range: over, href: null }).selection).toEqual(over);
    expect(shown(session)).toEqual(["see map", "two", "end"]);
    refuses(session, { type: "setLink", range: over, href: "javascript:alert(1)" }, { reason: "invalid-text" });
  });

  test("dividers, empty lines, code and cards without text to mark are passed over, also at the ends of the range", () => {
    const equation = node("mathBlock", { latex: "x^2" });
    const code = node("codeBlock", { language: "ts" }, text("let a"));
    const session = open(p("one"), divider, equation, p(""), p("two"), divider, code, p("end"));
    applies(session, bold(range(session, 0, 1, 4, 1)));
    expect(shown(session)).toEqual(["o*ne*", "#divider", "#card", "", "*t*wo", "#divider", "let a", "end"]);
    applies(session, { type: "undo" });
    applies(session, bold(range(session, 1, 0, 6, 3)));
    expect(shown(session)).toEqual(["one", "#divider", "#card", "", "*two*", "#divider", "let a", "end"]);
    applies(session, { type: "undo" });
    const over = range(session, 4, 0, 7, 3);
    applies(session, bold(over));
    applies(session, { type: "setLink", range: over, href: "https://example.com" });
    expect(shown(session).slice(4)).toEqual(["*[two]*", "#divider", "let a", "*[end]*"]);
    // All that can be bold is: the same command takes it off.
    applies(session, bold(over));
    expect(shown(session).slice(4)).toEqual(["[two]", "#divider", "let a", "[end]"]);
    applies(session, { type: "undo" });
    applies(session, { type: "undo" });
    applies(session, { type: "undo" });
    // Nothing in it to mark.
    applies(session, bold(range(session, 1, 0, 3, 0)));
    expect(session.controller.state().canUndo).toBe(false);
  });

  test("text in a card and text the iPad does not know refuse the whole edit, by name; at the edge they are not in it", () => {
    const table = node("table", {}, node("tableRow", {}, node("tableCell", {}, p("cell"))));
    const session = open(p("one"), table, p("before ", node("futureInline", { a: 1 }), " after"), p("end"));
    const card = { reason: "protected", name: session.replica.blocks[1].label } as const;
    expect(card.name).toBe("Table");
    refuses(session, bold(range(session, 0, 1, 2, 1)), card);
    refuses(session, bold(range(session, 1, 0, 2, 1)), card);
    refuses(session, { type: "setLink", range: range(session, 0, 1, 2, 1), href: "https://example.com" }, card);
    refuses(session, bold(range(session, 2, 1, 3, 1)), { reason: "protected", name: expect.stringMatching(/^before /) as unknown as string });
    applies(session, bold(range(session, 1, 1, 2, 3)));
    applies(session, bold(range(session, 2, 9, 3, 1)));
    expect(shown(session)[2]).toMatch(/^\*bef\*ore .+ \*after\*$/);
  });

  test("bold and italics typed one after the other, and in a batch after typing in one of the lines", () => {
    const session = open(p("one"), p("two"));
    const over = range(session, 0, 1, 1, 2);
    applies(session, bold(over));
    applies(session, { type: "toggleMark", range: over, mark: { type: "italic" } });
    expect(session.block(1).runs[0]).toEqual({ text: "tw", marks: [{ type: "bold" }, { type: "italic" }] });
    applies(session, { type: "undo" });
    expect(shown(session)).toEqual(["o*ne*", "*tw*o"]);
    applies(session, { type: "undo" });
    session.batch([{ type: "insert", at: over.from, text: "x" }, bold({ from: point(over.from.block, 2), to: over.to })]);
    expect(shown(session)).toEqual(["ox*ne*", "*tw*o"]);
    applies(session, { type: "undo" });
    expect(shown(session)).toEqual(["oxne", "two"]);
    session.verify();
  });

  test("what leaves the iPad is what another device needs for it", () => {
    const session = open(p("one"), bullets([p("two")], [p("three")]), p("four"));
    const peer = releasedPeer(session.context);
    applies(session, bold(range(session, 0, 1, 3, 2)));
    applies(session, { type: "setLink", range: range(session, 1, 1, 3, 2), href: "https://example.com" });
    peer.check();
    applies(session, { type: "undo" });
    peer.check();
    expect(shown(session)).toEqual(["o*ne*", "*two*", "*three*", "*fo*ur"]);
  });

  test("a long page can be marked whole; more links than one update may hold are refused, also to take off", () => {
    const session = open(...Array.from({ length: 1_000 }, (_, index) => p(`line ${index}`)));
    const whole = range(session, 0, 0, 999, 4);
    applies(session, bold(whole));
    applies(session, { type: "undo" });
    const href = `https://example.com/${"a".repeat(1_000)}`;
    refuses(session, { type: "setLink", range: whole, href }, { reason: "too-large" });
    const linked = open(...Array.from({ length: 100 }, (_, index) => p("", text(`line ${index}`, { type: "link", attrs: { href } }))));
    refuses(linked, { type: "setLink", range: range(linked, 0, 0, 99, 4), href: null }, { reason: "range-too-large" });
  });
});

describe("block types, quotes, callouts and depth", () => {
  const SIGNS: Partial<Record<BlockKind, string>> = { heading1: "# ", heading2: "## ", heading3: "### ", bullet: "- ", task: "[] ", codeBlock: "` " };
  /** Each block as Markdown would write it, `!` for a callout. */
  const drawn = (session: Session) =>
    session.replica.blocks.map((block, index) => {
      const { kind, quote = 0, depth = 0, callouts = [], marker, label, continuation } = block;
      const text = kind === "card" ? `#${label}` : kind === "divider" ? "---" : session.text(index);
      return `${"!".repeat(callouts.length)}${">".repeat(quote)}${"  ".repeat(depth)}${continuation ? "+ " : ""}${kind === "ordered" ? `${marker} ` : (SIGNS[kind] ?? "")}${text}`;
    });
  const as = (format: BlockFormat, selection: Selection): Edit => ({ type: "formatBlocks", range: selection, format });
  /** From the middle of one line to the middle of another, by the words they start with. */
  const over = (session: Session, first: string, last: string) => {
    const place = (word: string) => session.replica.blocks.findIndex((_, index) => session.text(index).startsWith(word));
    return range(session, place(first), 1, place(last), 2);
  };

  /** What each format makes of "one 1" to "three 3" of the four lines of a family. */
  const MADE: Record<string, Partial<Record<BlockFormat, string[]>>> = {
    paragraphs: {
      heading1: ["# one 1", "# two 2", "# three 3", "four 4"],
      bullet: ["- one 1", "- two 2", "- three 3", "four 4"],
      ordered: ["1. one 1", "2. two 2", "3. three 3", "four 4"],
      task: ["[] one 1", "[] two 2", "[] three 3", "four 4"],
      quote: [">one 1", ">two 2", ">three 3", "four 4"],
      callout: ["!one 1", "!two 2", "!three 3", "four 4"],
    },
    "headings 2": {
      paragraph: ["one 1", "two 2", "three 3", "## four 4"],
      heading3: ["### one 1", "### two 2", "### three 3", "## four 4"],
      bullet: ["- one 1", "- two 2", "- three 3", "## four 4"],
      quote: [">## one 1", ">## two 2", ">## three 3", "## four 4"],
    },
    bullets: {
      paragraph: ["one 1", "two 2", "three 3", "- four 4"],
      heading1: ["# one 1", "# two 2", "# three 3", "- four 4"],
      bullet: ["one 1", "two 2", "three 3", "- four 4"],
      ordered: ["1. one 1", "2. two 2", "3. three 3", "4. four 4"],
      task: ["[] one 1", "[] two 2", "[] three 3", "[] four 4"],
      outdent: ["one 1", "two 2", "three 3", "- four 4"],
    },
    numbers: { ordered: ["one 1", "two 2", "three 3", "1. four 4"], bullet: ["- one 1", "- two 2", "- three 3", "- four 4"] },
    "to-dos": { task: ["one 1", "two 2", "three 3", "[] four 4"], paragraph: ["one 1", "two 2", "three 3", "[] four 4"] },
    quote: {
      heading1: ["># one 1", "># two 2", "># three 3", ">four 4"],
      quote: ["one 1", "two 2", "three 3", ">four 4"],
      bullet: [">- one 1", ">- two 2", ">- three 3", ">four 4"],
      callout: ["!>one 1", "!>two 2", "!>three 3", ">four 4"],
    },
    callout: {
      callout: ["one 1", "two 2", "three 3", "!four 4"],
      heading1: ["!# one 1", "!# two 2", "!# three 3", "!four 4"],
      quote: ["!>one 1", "!>two 2", "!>three 3", "!four 4"],
    },
  };

  test.each(
    Object.entries(MADE).flatMap(([family, formats]) => Object.entries(formats).map(([format, lines]) => [format as BlockFormat, family, lines] as const)),
  )("%s over three lines of %s: one undo step, and the selection stays over the same text", (format, family, lines) => {
    const session = open(p("above"), ...FAMILIES[family].body, p("below"));
    const peer = releasedPeer(session.context);
    const before = drawn(session);
    const selected = over(session, "one", "three");
    const ack = applies(session, as(format, selected));
    expect(drawn(session)).toEqual(["above", ...lines, "below"]);
    expect(ack.selection).toEqual(over(session, "one", "three"));
    expect(applies(session, { type: "undo" }).selection).toEqual(over(session, "one", "three"));
    expect([drawn(session), session.controller.state().canUndo]).toEqual([before, false]);
    // A caret, so that the next letter is typed into the last line and takes nothing away.
    const { to } = over(session, "one", "three");
    const redone = applies(session, { type: "redo" });
    expect(drawn(session)).toEqual(["above", ...lines, "below"]);
    const last = over(session, "one", "three").to;
    expect([redone.selection, last.offset]).toEqual([{ from: last, to: last }, to.offset]);
    applies(session, { type: "insert", at: last, text: "x" });
    expect(drawn(session)).toEqual(["above", ...lines.map((line) => line.replace("three", "thxree")), "below"]);
    peer.check();
  });

  test("items go under the one before them and back, with what is under them; the first of a list cannot, nor can lines outside one", () => {
    const session = open(bullets([p("one")], [p("two")], [p("three"), bullets([p("four")])], [p("five")]), p("six"));
    applies(session, as("indent", over(session, "two", "three")));
    expect(drawn(session)).toEqual(["- one", "  - two", "  - three", "    - four", "- five", "six"]);
    applies(session, as("outdent", over(session, "two", "four")));
    expect(drawn(session)).toEqual(["- one", "- two", "- three", "  - four", "- five", "six"]);
    refuses(session, as("indent", over(session, "one", "two")), { reason: "unsupported" });
    refuses(session, as("indent", over(session, "five", "six")), { reason: "unsupported" });
    refuses(session, as("outdent", over(session, "five", "six")), { reason: "unsupported" });
  });

  test("lines become one list with the lists of that kind around them, and one list changes its kind whole", () => {
    const session = open(bullets([p("one")]), p("two"), p("three"), bullets([p("four")]), list("orderedList", "listItem", [p("five")]), p("end"));
    applies(session, as("bullet", over(session, "two", "three")));
    expect(drawn(session)).toEqual(["- one", "- two", "- three", "- four", "1. five", "end"]);
    applies(session, as("ordered", over(session, "two", "three")));
    expect(drawn(session)).toEqual(["1. one", "2. two", "3. three", "4. four", "5. five", "end"]);
  });

  test("Text and headings leave alone what is no line; anything else moves a divider along and refuses a card, by name", () => {
    const session = open(
      p("one"),
      divider,
      node("mathBlock", { latex: "x^2" }),
      node("codeBlock", { language: "ts" }, text("let a")),
      p("two"),
      p("below"),
      p("end"),
    );
    const label = session.replica.blocks[2].label;
    applies(session, as("heading2", over(session, "one", "two")));
    expect(drawn(session)).toEqual(["## one", "---", `#${label}`, "` let a", "## two", "below", "end"]);
    applies(session, as("paragraph", over(session, "one", "two")));
    expect(drawn(session)).toEqual(["one", "---", `#${label}`, "` let a", "two", "below", "end"]);
    for (const format of ["quote", "callout", "bullet"] as const)
      refuses(session, as(format, over(session, "one", "two")), { reason: "protected", name: label });
    // Selected at an end it is in the way as well; touched there it is not.
    refuses(session, as("quote", range(session, 2, 0, 5, 1)), { reason: "protected", name: label });
    const { selection } = applies(session, as("quote", range(session, 2, 1, 5, 1)));
    expect(drawn(session)).toEqual(["one", "---", `#${label}`, ">` let a", ">two", ">below", "end"]);
    expect(selection).toEqual(range(session, 3, 0, 5, 1));
    applies(session, as("quote", range(session, 0, 0, 1, 1)));
    expect(drawn(session).slice(0, 2)).toEqual([">one", "---"]);
  });

  test("code among the lines keeps all of its own: as code, or as one line of text with line breaks where it has to start an item", () => {
    const code = () => node("codeBlock", { language: "ts" }, text("let a\n\tlet b"));
    const session = open(p("one"), code(), p("two"), code(), p("end"));
    const code2 = "let a\u2028\tlet b";
    const before = ["one", `\` ${code2}`, "two", `\` ${code2}`, "end"];
    expect(drawn(session)).toEqual(before);
    for (const [format, first, last, lines] of [
      ["heading1", 0, 2, ["# one", `\` ${code2}`, "# two", `\` ${code2}`, "end"]],
      ["quote", 0, 2, [">one", `>\` ${code2}`, ">two", `\` ${code2}`, "end"]],
      ["bullet", 1, 3, ["one", `- ${code2}`, "- two", `- ${code2}`, "end"]],
    ] as const) {
      applies(session, as(format, range(session, first, 1, last, 2)));
      expect(drawn(session)).toEqual(lines);
      applies(session, { type: "undo" });
      expect(drawn(session)).toEqual(before);
    }
  });

  test("a card that holds lines refuses a heading too, and so does a line the iPad does not know", () => {
    const session = open(p("one"), table, p("before ", node("futureInline", { a: 1 })), p("end"));
    const name = session.replica.blocks[1].label;
    for (const format of ["heading1", "quote"] as const) {
      refuses(session, as(format, over(session, "one", "before")), { reason: "protected", name });
      refuses(session, as(format, over(session, "before", "end")), { reason: "protected", name: expect.stringMatching(/^before /) as unknown as string });
    }
  });

  describe("a toggle among the lines", () => {
    const toggle = node(
      "details",
      {},
      node("detailsSummary", {}, text("title")),
      node("detailsContent", {}, heading("h", 2, "held"), node("blockquote", {}, p("quoted"))),
    );

    test("open: its lines change with the others, its title does not", () => {
      const session = open(p("one"), toggle, p("two"), p("end"));
      session.disclose(1);
      applies(session, as("heading1", over(session, "one", "two")));
      expect(drawn(session)).toEqual(["# one", "title", "# held", "># quoted", "# two", "end"]);
      applies(session, as("bullet", over(session, "held", "quoted")));
      expect(drawn(session)).toEqual(["# one", "title", "- held", "- quoted", "# two", "end"]);
    });

    test("closed: it goes whole into a quote, a callout or a list, and stays closed", () => {
      const session = open(p("one"), toggle, p("two"), p("end"));
      for (const [format, lines] of [
        ["quote", [">one", ">title", ">two", "end"]],
        ["callout", ["!one", "!title", "!two", "end"]],
        ["bullet", ["- one", "+ title", "- two", "end"]],
      ] as const) {
        applies(session, as(format, over(session, "one", "two")));
        expect(drawn(session)).toEqual(lines);
        expect(session.block(1)).toMatchObject({ toggle: "closed", preview: "held\nquoted" });
        applies(session, { type: "undo" });
        expect(drawn(session)).toEqual(["one", "title", "two", "end"]);
      }
      session.disclose(1);
      expect(drawn(session)).toEqual(["one", "title", "## held", ">quoted", "two", "end"]);
    });

    test("closed: refused by name where what it holds would change, which nobody sees", () => {
      const closed = { reason: "closed", name: "title" } as const;
      const session = open(p("one"), toggle, p("two"), p("end"));
      for (const format of ["paragraph", "heading1"] as const) refuses(session, as(format, over(session, "one", "two")), closed);
      // A range that ends in the title does not reach what is behind it.
      applies(session, as("heading1", over(session, "one", "title")));
      expect(drawn(session)).toEqual(["# one", "title", "two", "end"]);
      // A heading cannot start an item, so the web takes every line of the selection out of what holds it and makes text of it.
      for (const format of ["bullet", "ordered", "task"] as const) refuses(session, as(format, over(session, "one", "two")), closed);
      session.disclose(1);
      applies(session, as("bullet", over(session, "one", "two")));
      expect(drawn(session)).toEqual(["- one", "+ title", "+ held", "+ quoted", "- two", "end"]);
    });
  });

  test("what the lines are already is no change", () => {
    const session = open(p("one"), p("two"), heading("h", 2, "three"), heading("i", 2, "four"));
    const before = canonicalState(session.doc);
    expect(applies(session, as("paragraph", over(session, "one", "two"))).selection).toEqual(over(session, "one", "two"));
    applies(session, as("heading2", over(session, "three", "four")));
    expect(canonicalState(session.doc)).toEqual(before);
    expect(session.controller.state().canUndo).toBe(false);
  });

  test("dividers alone have no line to change", () => {
    const session = open(p("one"), divider, divider, p("two"));
    refuses(session, as("bullet", range(session, 1, 0, 2, 1)), { reason: "unsupported" });
  });

  test("a type right after typing in one of the lines, and typing right after a type: each its own undo step", () => {
    const session = open(p("one"), p("two"), p("end"));
    const { from, to } = over(session, "one", "two");
    session.batch([{ type: "insert", at: from, text: "x" }, as("task", { from: point(from.block, 2), to })]);
    expect(drawn(session)).toEqual(["[] oxne", "[] two", "end"]);
    applies(session, { type: "insert", at: point(session.ref(1), 3), text: "!" });
    applies(session, { type: "undo" });
    expect(drawn(session)).toEqual(["[] oxne", "[] two", "end"]);
    applies(session, { type: "undo" });
    expect(drawn(session)).toEqual(["oxne", "two", "end"]);
    applies(session, { type: "undo" });
    expect(drawn(session)).toEqual(["one", "two", "end"]);
  });

  test("a page of many lines can be changed whole, one that holds more text than an edit may copy is refused", () => {
    const session = open(...Array.from({ length: 300 }, (_, index) => p(`line ${index}`)));
    const whole = (of: Session) => range(of, 0, 0, of.replica.blocks.length - 1, 1);
    applies(session, as("bullet", whole(session)));
    // And the line a page always ends with.
    expect(kinds(session)).toEqual([...Array(300).fill("bullet"), "paragraph"]);
    applies(session, { type: "undo" });
    applies(session, as("heading1", whole(session)));
    // By its length, and by what it takes to write it: three bytes for each of these characters.
    for (const line of ["x".repeat(1_000), "漢".repeat(400)]) {
      const long = open(...Array.from({ length: 100 }, () => p(line)));
      for (const format of ["heading1", "bullet", "quote", "callout"] as const) refuses(long, as(format, whole(long)), { reason: "range-too-large" });
    }
  });
});

describe("refusals", () => {
  test("ranges that are none, text that is not valid", () => {
    const session = open(p("one"), p("two 😀"));
    const [first, second] = [session.ref(0), session.ref(1)];
    refuses(session, { type: "delete", range: { from: point(second, 1), to: point(first, 1) } }, { reason: "invalid-range" });
    refuses(session, { type: "delete", range: { from: point(first, 1), to: point(second, 5) } }, { reason: "invalid-range" });
    refuses(session, { type: "delete", range: { from: point(first, 1), to: point("gone", 1) } }, { reason: "invalid-range" });
    refuses(session, { type: "replace", range: range(session, 0, 1, 1, 1), text: "\uFFFC" }, { reason: "invalid-text" });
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

describe("redo leaves a caret, so the next key takes nothing away", () => {
  const code = (value: string) => node("codeBlock", { language: "python" }, text(value));
  /** Pages by what the selection goes over: from "Alpha |paragraph", the second line, into the line before the last. */
  const PAGES: Record<string, ContentNode[]> = {
    "two paragraphs": [p("Alpha paragraph"), p("Bravo paragraph")],
    "a list": [p("Alpha paragraph"), bullets([p("Charlie item")], [p("Delta item")])],
    "a quote": [p("Alpha paragraph"), node("blockquote", {}, p("Echo quote"), p("Second quote"))],
    "a callout": [p("Alpha paragraph"), callout(p("Foxtrot callout"), p("Second callout"))],
    code: [p("Alpha paragraph"), code("golf = 1\nhotel = 2")],
    "a list, a quote, a callout and code": [
      p("Alpha paragraph"),
      bullets([p("Charlie item")]),
      node("blockquote", {}, p("Echo quote")),
      callout(p("Foxtrot callout")),
      code("golf = 1\nhotel = 2"),
    ],
    "code to a paragraph": [code("alpha = 1\nbravo = 2"), p("Charlie paragraph")],
    "inside one callout": [callout(p("Foxtrot callout"), p("Second callout"))],
  };
  const EDITS: Record<string, (over: Selection) => Edit> = {
    Delete: (over) => ({ type: "delete", range: over }),
    "type over": (over) => ({ type: "replace", range: over, text: "typed" }),
    "paste over": (over) => ({ type: "paste", range: over, text: "A\nB" }),
    "Return over": (over) => ({ type: "paste", range: over, text: "\n" }),
    bold: (over) => ({ type: "toggleMark", range: over, mark: { type: "bold" } }),
    "a link": (over) => ({ type: "setLink", range: over, href: "https://example.com" }),
  };
  const lines = (session: Session) => session.replica.blocks.map(({ kind }, index) => `${kind}:${session.text(index)}`);

  describe.each(Object.entries(PAGES))("over %s", (_page, body) => {
    // A cut is a Delete by the time it leaves the view.
    test.each(Object.entries(EDITS))("%s, undo, redo, then a letter: the letter is all that changes", (name, edit) => {
      const session = open(p("above"), ...body, p("below"));
      const [page, last] = [lines(session), session.replica.blocks.length - 2];
      const over = range(session, 1, 6, last, 6);
      const places = (selection: Selection | undefined) =>
        [selection!.from, selection!.to].map(({ block, offset }) => [session.replica.blocks.findIndex(({ ref }) => ref === block), offset]);
      const [, left] = places(applies(session, edit(over)).selection);
      const edited = lines(session);

      expect(places(applies(session, { type: "undo" }).selection)).toEqual([
        [1, 6],
        [last, 6],
      ]);
      expect(lines(session)).toEqual(page);

      const { selection } = applies(session, { type: "redo" });
      expect(lines(session)).toEqual(edited);
      // Where the edit left it; a mark left its range selected, and redone leaves the caret at the end of it.
      expect(places(selection)).toEqual([left, left]);
      if (name === "bold" || name === "a link") expect(left).toEqual([last, 6]);

      applies(session, { type: "insert", at: selection!.from, text: "X" });
      const [index, offset] = left;
      const at = edited[index].indexOf(":") + 1 + offset;
      expect(lines(session)).toEqual(edited.with(index, `${edited[index].slice(0, at)}X${edited[index].slice(at)}`));
    });
  });

  test("twice over: undo selects the range each time, redo never does", () => {
    const session = open(p("Alpha paragraph"), p("Bravo paragraph"), bullets([p("Charlie item")]));
    applies(session, { type: "delete", range: range(session, 0, 6, 1, 6) });
    for (let round = 0; round < 3; round++) {
      expect(applies(session, { type: "undo" }).selection).toEqual(range(session, 0, 6, 1, 6));
      expect(applies(session, { type: "redo" }).selection).toEqual(range(session, 0, 6, 0, 6));
      expect(session.texts().slice(0, 2)).toEqual(["Alpha paragraph", "Charlie item"]);
    }
  });
});

import { afterEach, describe, expect, test } from "vitest";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { blockText, hardBreak, type Acknowledgment, type Block, type Selection } from "../../../src/document/input/protocol";
import { canonicalState, contentDocument, editing, point } from "./helpers";

/** Move up and Move down: what moves is the model's (`packages/document-model`); here, what the view is told of it. */

const { paragraph, node, text } = content;
const p = (value: string, ...rest: (ContentNode | string)[]) => paragraph(null, value, ...rest);
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);
const list = (...items: ContentNode[]) => node("bulletList", {}, ...items);
const card = () => node("futureBlock", {}, p("payload"));
const CARD = "[Block not shown on iPad]";
const code = (value: string) => node("codeBlock", { language: "python", wrap: true }, ...(value ? [text(value)] : []));

type Session = ReturnType<typeof editing>;
let sessions: Session[] = [];
afterEach(() => {
  for (const session of sessions) session.destroy();
  sessions = [];
});

function open(...body: ContentNode[]) {
  const session = editing(contentDocument(body), { trailingParagraph: true });
  sessions.push(session);
  return session;
}

/** From one line and offset to another, by the lines' positions. */
const lines = (session: Session, from: [line: number, offset: number], to = from): Selection => ({
  from: point(session.ref(from[0]), from[1]),
  to: point(session.ref(to[0]), to[1]),
});
function move(session: Session, direction: "up" | "down", range: Selection): Acknowledgment {
  const before = canonicalState(session.doc);
  const ack = session.edit({ type: "moveBlock", range, direction });
  if (ack.status === "refused") expect(canonicalState(session.doc)).toEqual(before);
  session.verify();
  return ack;
}
/** Where a selection is, by the lines' positions in the display. */
function places(session: Session, selection: Selection | undefined) {
  const line = (ref: string) => session.replica.blocks.findIndex((block) => block.ref === ref);
  return selection && [line(selection.from.block), selection.from.offset, line(selection.to.block), selection.to.offset];
}
function moved(session: Session, direction: "up" | "down", range: Selection) {
  const ack = move(session, direction, range);
  expect(ack.status).toBe("applied");
  return places(session, ack.status === "applied" ? ack.selection : undefined);
}

describe("the caret's line", () => {
  test("goes past the one above or below it, with the caret where it was; undo and redo are one step each", () => {
    const session = open(p("one"), p("two two"), p("three"));
    expect(moved(session, "up", lines(session, [1, 4]))).toEqual([0, 4, 0, 4]);
    expect(session.texts()).toEqual(["two two", "one", "three"]);
    const undone = session.edit({ type: "undo" });
    expect(session.texts()).toEqual(["one", "two two", "three"]);
    expect(places(session, undone.status === "applied" ? undone.selection : undefined)).toEqual([1, 4, 1, 4]);
    expect(session.controller.state()).toEqual({ canUndo: false, canRedo: true });
    const redone = session.edit({ type: "redo" });
    expect(session.texts()).toEqual(["two two", "one", "three"]);
    expect(places(session, redone.status === "applied" ? redone.selection : undefined)).toEqual([0, 4, 0, 4]);
    expect(moved(session, "down", lines(session, [0, 7]))).toEqual([1, 7, 1, 7]);
    expect(moved(session, "down", lines(session, [1, 7]))).toEqual([2, 7, 2, 7]);
    expect(session.texts()).toEqual(["one", "three", "two two"]);
    session.verify();
  });

  test("stays at the page's edges, and nothing is written", () => {
    const session = open(p("one"), p("two"));
    const released: Uint8Array[] = [];
    session.context.onUpdate((update) => released.push(update));
    expect(moved(session, "up", lines(session, [0, 2]))).toEqual([0, 2, 0, 2]);
    expect(moved(session, "down", lines(session, [1, 0]))).toEqual([1, 0, 1, 0]);
    expect([session.texts(), released, session.controller.state().canUndo]).toEqual([["one", "two"], [], false]);
  });

  test("a line in a list moves its item with all it holds, a line in a quote or a callout the whole box", () => {
    const nested = list(item(p("a")), item(p("b"), p("more"), list(item(p("inner")), item(p("last")))), item(p("c")));
    const session = open(nested, node("blockquote", {}, p("q1"), p("q2")), node("callout", { emoji: "🧭" }, p("c1"), p("c2")), p("end"));
    // From the item's second line, then from a line of the list inside it, which has two of its own.
    expect(moved(session, "up", lines(session, [2, 3]))).toEqual([1, 3, 1, 3]);
    expect(session.texts().slice(0, 6)).toEqual(["b", "more", "inner", "last", "a", "c"]);
    expect(moved(session, "down", lines(session, [2, 5]))).toEqual([3, 5, 3, 5]);
    expect(session.texts().slice(0, 6)).toEqual(["b", "more", "last", "inner", "a", "c"]);
    expect(moved(session, "down", lines(session, [3, 0]))).toEqual([3, 0, 3, 0]);
    expect(moved(session, "down", lines(session, [7, 1]))).toEqual([9, 1, 9, 1]);
    expect(session.texts().slice(6)).toEqual(["c1", "c2", "q1", "q2", "end"]);
  });

  test("a card or a divider moves with the caret beside it, and a line past one", () => {
    const session = open(p("one"), card(), node("horizontalRule"), p("two"));
    expect(moved(session, "up", lines(session, [1, 1]))).toEqual([0, 1, 0, 1]);
    expect(session.texts()).toEqual([CARD, "one", "---", "two"]);
    expect(moved(session, "up", lines(session, [2, 0]))).toEqual([1, 0, 1, 0]);
    expect(moved(session, "up", lines(session, [2, 3]))).toEqual([1, 3, 1, 3]);
    expect(moved(session, "up", lines(session, [1, 3]))).toEqual([0, 3, 0, 3]);
    expect(session.texts()).toEqual(["one", CARD, "---", "two"]);
    // The last line of a page is a paragraph: one is added under what goes there.
    expect(moved(session, "up", lines(session, [3, 0]))).toEqual([2, 0, 2, 0]);
    expect(session.texts()).toEqual(["one", CARD, "two", "---", ""]);
  });

  describe("code is one block of several lines", () => {
    const SOURCE = "def add(a, b):\n\n\treturn a + b\n";
    const STORED = `<codeblock language="python" wrap="true">${SOURCE}</codeblock>`;
    const page = (session: Session) => session.doc.getXmlFragment(DOCUMENT_FIELD).toString();
    /** In the view the code's line breaks are U+2028. */
    const shown = (session: Session, line: number) => {
      const block = session.replica.blocks[line];
      expect([block.kind, session.text(line)]).toEqual(["codeBlock", SOURCE.replaceAll("\n", hardBreak)]);
      return block;
    };

    test("it moves whole, from any of its lines: the same code in its box, with its line breaks", () => {
      const session = open(p("one"), code(SOURCE), p("two"));
      const [before, box] = [page(session), shown(session, 1)];
      // The caret in its third line, which stays there.
      expect(moved(session, "up", lines(session, [1, 20]))).toEqual([0, 20, 0, 20]);
      expect({ ...shown(session, 0), ref: box.ref }).toEqual(box);
      expect(page(session)).toBe(`${STORED}<paragraph>one</paragraph><paragraph>two</paragraph>`);
      session.edit({ type: "undo" });
      expect(page(session)).toBe(before);
      // Down to the end of the page, where a line of text goes under it, with two of its lines selected.
      expect(moved(session, "down", lines(session, [1, 3], [1, 20]))).toEqual([2, 3, 2, 20]);
      shown(session, 2);
      expect(page(session)).toBe(`<paragraph>one</paragraph><paragraph>two</paragraph>${STORED}<paragraph></paragraph>`);
      session.edit({ type: "undo" });
      expect(page(session)).toBe(before);
    });

    test("a line goes past all of it, and the code stays as it is", () => {
      const session = open(p("one"), code(SOURCE), p("two"));
      const [before, box] = [page(session), shown(session, 1)];
      expect(moved(session, "down", lines(session, [0, 2]))).toEqual([1, 2, 1, 2]);
      expect(shown(session, 0)).toEqual(box);
      expect(page(session)).toBe(`${STORED}<paragraph>one</paragraph><paragraph>two</paragraph>`);
      expect(moved(session, "up", lines(session, [1, 2]))).toEqual([0, 2, 0, 2]);
      expect(page(session)).toBe(before);
      expect(moved(session, "up", lines(session, [2, 0]))).toEqual([1, 0, 1, 0]);
      expect(shown(session, 2)).toEqual(box);
      expect(page(session)).toBe(`<paragraph>one</paragraph><paragraph>two</paragraph>${STORED}<paragraph></paragraph>`);
    });
  });

  test("a line that starts with something the iPad does not know keeps its caret, too", () => {
    const strange = p("", node("futureInline", {}), " text");
    const session = open(p("one"), strange, p("two"));
    expect(moved(session, "up", lines(session, [1, 3]))).toEqual([0, 3, 0, 3]);
    expect(moved(session, "down", lines(session, [0, 0]))).toEqual([1, 0, 1, 0]);
    expect(moved(session, "down", lines(session, [1, 6]))).toEqual([2, 6, 2, 6]);
    expect(session.texts().slice(0, 2)).toEqual(["one", "two"]);
  });

  test("typing before a move is in it, and an empty page has nothing to move", () => {
    const session = open(p("one"), p("two"));
    const ref = session.ref(1);
    const acks = session.batch([
      { type: "insert", at: point(ref, 3), text: "x" },
      { type: "moveBlock", range: { from: point(ref, 4), to: point(ref, 4) }, direction: "up" },
    ]);
    expect(acks.map((ack) => ack.status)).toEqual(["applied", "applied"]);
    expect(session.texts()).toEqual(["twox", "one"]);
    expect(places(session, acks[1].status === "applied" ? acks[1].selection : undefined)).toEqual([0, 4, 0, 4]);
    const empty = open();
    expect(move(empty, "up", lines(empty, [0, 0]))).toEqual({ sequence: 1, status: "applied" });
  });
});

describe("several selected blocks", () => {
  test("move together and stay selected", () => {
    const session = open(p("one"), p("two"), p("three"), p("four"));
    expect(moved(session, "down", lines(session, [0, 1], [1, 2]))).toEqual([1, 1, 2, 2]);
    expect(session.texts()).toEqual(["three", "one", "two", "four"]);
    expect(moved(session, "up", lines(session, [1, 1], [3, 1]))).toEqual([0, 1, 2, 1]);
    expect(session.texts()).toEqual(["one", "two", "four", "three"]);
    session.edit({ type: "undo" });
    expect(session.texts()).toEqual(["one", "two", "three", "four"]);
  });

  test("a line that the selection only touches at its edge stays", () => {
    const session = open(p("one"), p("two"), p("three"), p("four"), p("five"));
    // As Shift and the down arrow select whole lines, to the start of the next.
    expect(moved(session, "down", lines(session, [0, 0], [2, 0]))).toEqual([1, 0, 2, 3]);
    expect(session.texts()).toEqual(["three", "one", "two", "four", "five"]);
    expect(moved(session, "down", lines(session, [0, 5], [2, 3]))).toEqual([2, 0, 3, 3]);
    expect(session.texts()).toEqual(["three", "four", "one", "two", "five"]);
    // Over nothing but the break between two lines, the first one moves; an empty first line is one of those selected.
    expect(moved(session, "up", lines(session, [1, 4], [2, 0]))).toEqual([0, 4, 0, 4]);
    const empty = open(p("one"), p(""), p("two"));
    expect(moved(empty, "up", lines(empty, [1, 0], [2, 2]))).toEqual([0, 0, 1, 2]);
    expect(empty.texts().slice(0, 3)).toEqual(["", "two", "one"]);
  });

  test("items of one list move in it; from a list to a line outside it, the whole list goes", () => {
    const session = open(list(item(p("a")), item(p("b"), list(item(p("inner")))), item(p("c"))), p("line"), p("end"));
    expect(moved(session, "up", lines(session, [2, 1], [3, 1]))).toEqual([1, 1, 2, 1]);
    expect(session.texts()).toEqual(["b", "inner", "c", "a", "line", "end"]);
    expect(moved(session, "down", lines(session, [3, 0], [4, 2]))).toEqual([4, 0, 5, 2]);
    expect(session.texts().slice(0, 6)).toEqual(["end", "b", "inner", "c", "a", "line"]);
  });
});

describe("refused, with nothing written", () => {
  test("two cards side by side, and more text on both sides than one edit may copy", () => {
    const session = open(p("one"), card(), card(), p("two"));
    expect(move(session, "down", lines(session, [1, 0]))).toEqual({ sequence: 1, status: "refused", reason: "protected" });
    expect(move(session, "up", lines(session, [2, 0], [3, 1]))).toMatchObject({ status: "refused", reason: "protected" });
    const long = "x".repeat(24_001);
    const large = open(p(long), p(long), p("short"));
    expect(move(large, "down", lines(large, [0, 0]))).toEqual({ sequence: 1, status: "refused", reason: "too-large" });
    expect(moved(large, "down", lines(large, [1, 9]))).toEqual([2, 9, 2, 9]);
  });

  test("a place that is not there, a range the wrong way round, and a page that cannot be edited", () => {
    const session = open(p("one"), p("two"));
    const ends = lines(session, [0, 1], [1, 1]);
    const missing = { block: "missing", offset: 0 };
    for (const range of [{ from: missing, to: missing }, { from: ends.from, to: missing }, lines(session, [0, 4]), { from: ends.to, to: ends.from }])
      expect(move(session, "down", range)).toMatchObject({ status: "refused", reason: "invalid-range" });
    session.controller.readOnly = true;
    expect(move(session, "down", ends)).toMatchObject({ status: "refused", reason: "read-only" });
  });
});

test("any selection on random pages: every line keeps its text and style, the selection its lines, and undo brings the page back", () => {
  let state = 5;
  const below = (count: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return Math.floor((state / 4294967296) * count);
  };
  let word = 0;
  const line = () => p(below(8) ? `word ${word++}` : "");
  const items = (depth: number): ContentNode =>
    list(...Array.from({ length: 1 + below(3) }, () => item(line(), ...(below(3) ? [] : [line()]), ...(depth < 2 && !below(3) ? [items(depth + 1)] : []))));
  const block = (): ContentNode =>
    [
      line,
      line,
      () => items(0),
      () => node("blockquote", {}, line(), items(1)),
      () => node("callout", { emoji: "🧭" }, line(), line()),
      card,
      card,
      () => node("horizontalRule"),
      () => code(below(4) ? `code ${word++}\n\n  more` : ""),
    ][below(9)]();
  const count = { moved: 0, stayed: 0, refused: 0 };
  for (let page = 0; page < 60; page++) {
    const session = open(...Array.from({ length: 2 + below(6) }, block), p("end"));
    for (let step = 0; step < 6; step++) {
      const { blocks } = session.replica;
      const place = () => {
        const at = below(blocks.length);
        return [at, below(blockText(blocks[at]).length + 1)] as [number, number];
      };
      const ends = [place(), place()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const selected = below(2) ? lines(session, ends[0]) : lines(session, ends[0], ends[1]);
      const before = session.texts();
      const start = places(session, selected);
      const ack = move(session, below(2) ? "up" : "down", selected);
      if (ack.status === "refused") {
        expect(ack.reason).toBe("protected");
        count.refused++;
        continue;
      }
      const after = session.texts();
      const own = ({ marker: _marker, ref: _ref, callouts: _callouts, ...rest }: Block) => JSON.stringify(rest);
      if (after.join("\n") === before.join("\n") && !ack.patch) count.stayed++;
      else {
        count.moved++;
        const padded = after.length - before.length;
        expect(session.replica.blocks.slice(0, before.length).map(own).sort()).toEqual(blocks.map(own).sort());
        expect(padded === 0 || (padded === 1 && after.at(-1) === "")).toBe(true);
      }
      // The selection's ends are in the lines they were in, but for those it only touched.
      const text = (ref: string, from: readonly Block[]) => own(from.find((block) => block.ref === ref)!);
      const { selection } = ack;
      for (const end of ["from", "to"] as const) {
        const length = blockText(blocks.find((block) => block.ref === selected[end].block)!).length;
        const touched = end === "to" ? selected.to.offset === 0 : length > 0 && selected.from.offset === length;
        if (touched && selected.from.block !== selected.to.block) continue;
        expect(text(selection![end].block, session.replica.blocks)).toBe(text(selected[end].block, blocks));
        expect(selection![end].offset).toBe(selected[end].offset);
      }
      if (ack.patch) {
        // Each move an undo step of its own.
        session.context.history.group(() => undefined);
        // A place beside a card or a divider cannot be remembered.
        const known = ([at]: readonly number[]) => !["card", "divider"].includes(session.replica.blocks[at].kind);
        const [a, b, c, d] = places(session, selection)!;
        const caret = [[c, d], [a, b]].find(known);
        const undone = session.edit({ type: "undo" });
        expect(session.texts()).toEqual(before);
        expect(places(session, undone.status === "applied" ? undone.selection : undefined)).toEqual(
          known(start!) && known(start!.slice(2)) ? start : undefined,
        );
        // Redo leaves a caret at the end of the lines that were selected, or at their start.
        const redone = session.edit({ type: "redo" });
        expect(session.texts()).toEqual(after);
        const redo = places(session, redone.status === "applied" ? redone.selection : undefined);
        if (caret) expect(redo).toEqual([...caret, ...caret]);
        else expect(redo?.slice(0, 2)).toEqual(redo?.slice(2));
        session.verify();
        session.context.history.group(() => undefined);
      }
    }
  }
  expect(count.moved).toBeGreaterThan(150);
  expect(count.stayed).toBeGreaterThan(20);
  expect(count.refused).toBeGreaterThan(3);
});

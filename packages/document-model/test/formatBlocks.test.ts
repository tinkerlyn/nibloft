import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type EditIntent, type TextRange, type Written } from "../src/index";
import { COPY_LIMIT } from "../src/weight";
import { meet, ORDERS, type Edit } from "./meet-fixture";
import {
  body,
  bullets,
  callout,
  code,
  divider,
  element,
  heading,
  item,
  lineOf,
  numbers,
  open,
  p,
  pageOf,
  quote,
  stored,
  textBlocks,
  toDo,
  toDos,
  type Node,
} from "./ranges-fixture";
import { flat, units } from "./written-fixture";

/**
 * A block type, a list, a quote, a callout or a depth for the lines of several blocks. That the page ends up as the web's own
 * commands leave it is compared in `apps/web/test/documentModelFormatBlocks.test.ts`; here is what is written, what stays
 * where it is, what is refused, and what becomes of typing nobody had seen.
 */

type Format = Extract<EditIntent, { type: "formatBlocks" }>;
type How = Format extends infer F ? (F extends unknown ? Omit<F, "type" | "range"> : never) : never;
const HOW: How[] = [
  { format: "paragraph" },
  { format: "heading", level: 1 },
  { format: "bulletList" },
  { format: "orderedList" },
  { format: "taskList" },
  { format: "blockquote" },
  { format: "callout" },
  { format: "indent" },
  { format: "outdent" },
];
const nameOf = (how: How) => how.format;

function scene(...nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const model = bindDocument(body(doc));
  const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const wrote: (Written | undefined)[] = [];
  doc.on("afterTransaction", (transaction: Y.Transaction) => void wrote.push(writtenBy(body(doc), transaction)));
  const refs = () => flat(model.project().blocks);
  const line = (text: string) => textBlocks(model).find((block) => lineOf(block) === text)!;
  return {
    doc,
    model,
    history,
    wrote,
    page: () => stored(body(doc)),
    line,
    /** From an offset in one line to one in another, by their text. */
    over: (first: string, start: number, last: string, end: number): TextRange => ({
      from: { block: line(first).ref, offset: start },
      to: { block: line(last).ref, offset: end },
    }),
    /** The same, both counted among all blocks of the page. */
    range: (first: number, start: number, last: number, end: number): TextRange => ({
      from: { block: refs()[first]!.ref, offset: start },
      to: { block: refs()[last]!.ref, offset: end },
    }),
    apply: (range: TextRange, how: How) => model.apply({ type: "formatBlocks", range, ...how } as EditIntent, model.project().revision),
  };
}

/** Three lines in every kind of block that holds some, and one on either side. */
const PAGES: Record<string, Node[]> = {
  paragraphs: [p("alpha"), p("middle"), p("omega")],
  headings: [heading("alpha"), p("middle"), heading("omega")],
  "one list": [bullets(item(p("first")), item(p("alpha")), item(p("middle")), item(p("omega")), item(p("last")))],
  "a list in a list": [numbers(item(p("first")), item(p("alpha"), bullets(item(p("middle")))), item(p("omega")))],
  "to-dos": [toDos(toDo(true, p("alpha")), toDo(false, p("middle")), toDo(true, p("omega")))],
  "a list and a line": [bullets(item(p("alpha")), item(p("middle"))), p("omega")],
  "a quote": [quote(p("alpha"), p("middle"), p("omega"), p("last"))],
  "a callout": [callout(p("alpha"), p("middle"), p("omega"))],
};

describe.each(Object.entries(PAGES))("%s", (_, nodes) => {
  it.each(HOW.map((how) => [nameOf(how), how] as const))("%s: no letter is typed or goes, one step to undo, and the same text is selected", (_, how) => {
    const { doc, model, history, wrote, page, over, apply } = scene(p("before"), ...nodes, p("after"));
    const before = page();
    const lines = textBlocks(model).map(lineOf);
    const shows = () => [...units(doc).values()].join("");
    const text = shows();
    const range = over("alpha", 2, "omega", 3);
    const result = apply(range, how);
    if (!result.ok) {
      // As on the web, what nothing comes of: a depth outside a list, or a first item that would go deeper.
      expect(["indent", "outdent", "blockquote", "callout"]).toContain(how.format);
      expect(result).toEqual({ ok: false, reason: "unsupported-structure" });
      expect([page(), wrote]).toEqual([before, []]);
      return;
    }
    expect(textBlocks(model).map(lineOf)).toEqual(lines);
    expect(shows()).toBe(text);
    expect(result.selection && model.resolveSelection(result.selection)).toEqual(over("alpha", 2, "omega", 3));
    if (JSON.stringify(page()) === JSON.stringify(before)) return expect(wrote).toEqual([]);
    expect(wrote).toHaveLength(1);
    expect(wrote[0]).toMatchObject({ typed: [], undone: false });
    const after = page();
    history.undo();
    expect([page(), history.undoStack.length]).toEqual([before, 0]);
    history.redo();
    expect(page()).toEqual(after);
  });
});

describe("what lines keep", () => {
  const coloured: Node = ["paragraph", { color: "red", textAlign: "center", blockId: "id-red" }, "alpha", { text: "bold", marks: { bold: {} } }];

  it("a heading keeps the colour, the alignment and the links to the line, and its other attributes as text again", () => {
    const { page, over, apply } = scene(coloured, p("omega"));
    expect(apply(over("alphabold", 0, "omega", 5), { format: "heading", level: 3 })).toMatchObject({ ok: true });
    expect(page()).toEqual([
      ["heading", { color: "red", textAlign: "center", blockId: "id-red", level: 3 }, "alpha", { text: "bold", marks: { bold: {} } }],
      ["heading", { level: 3 }, "omega"],
    ]);
    expect(apply(over("alphabold", 0, "omega", 5), { format: "paragraph" })).toMatchObject({ ok: true });
    expect(page()).toEqual([coloured, p("omega")]);
  });

  it("Text takes list lines out of their lists as they are, and lines that are text already stay the same blocks", () => {
    const { page, over, apply, line } = scene(p("start"), bullets(item(coloured), item(p("omega")), item(p("last"))));
    const start = line("start").ref;
    expect(apply(over("start", 0, "omega", 5), { format: "paragraph" })).toMatchObject({ ok: true });
    expect(page()).toEqual([p("start"), coloured, p("omega"), bullets(item(p("last")))]);
    expect(line("start").ref).toBe(start);
    // All of them text outside a list: nothing to do.
    const before = page();
    expect(apply(over("start", 0, "omega", 5), { format: "paragraph" })).toMatchObject({ ok: true });
    expect(page()).toEqual(before);
  });

  it("a callout chosen again is taken off, whole or in part, and the rest keeps its emoji and colour", () => {
    const { page, over, apply } = scene(callout(p("alpha"), p("middle"), p("omega")), p("after"));
    expect(apply(over("alpha", 1, "middle", 1), { format: "callout" })).toMatchObject({ ok: true });
    expect(page()).toEqual([p("alpha"), p("middle"), callout(p("omega")), p("after")]);
    const [emoji] = (() => {
      expect(apply(over("alpha", 1, "middle", 1), { format: "callout" })).toMatchObject({ ok: true });
      return [page()[0]];
    })();
    expect(emoji).toEqual(["callout", expect.objectContaining({ emoji: expect.any(String) as string }), p("alpha"), p("middle")]);
  });

  it("code is left as it is by a heading unless only code is selected", () => {
    const { page, over, apply } = scene(p("alpha"), code("let a"), code("let b"), p("omega"));
    expect(apply(over("alpha", 1, "omega", 1), { format: "heading", level: 2 })).toMatchObject({ ok: true });
    expect(page()).toEqual([["heading", { level: 2 }, "alpha"], code("let a"), code("let b"), ["heading", { level: 2 }, "omega"]]);
    expect(apply(over("let a", 1, "let b", 1), { format: "heading", level: 2 })).toMatchObject({ ok: true });
    expect(page().slice(1, 3)).toEqual([
      ["heading", { level: 2 }, "let a"],
      ["heading", { level: 2 }, "let b"],
    ]);
  });
});

describe("refusals", () => {
  const image: Node = ["image", { src: "https://example.com/heron.jpg" }];
  const table: Node = ["table", {}, ["tableRow", {}, ["tableCell", {}, p("cell")]]];
  const every = HOW.filter(({ format }) => format !== "indent" && format !== "outdent");

  it("a block the model does not know is passed over where the lines change in place, and named where it would move", () => {
    for (const how of every) {
      const { page, range, apply, model } = scene(heading("alpha"), image, heading("omega"));
      const before = page();
      const result = apply(range(0, 0, 2, 5), how);
      if (how.format === "paragraph" || how.format === "heading") {
        expect(result).toMatchObject({ ok: true });
        expect(page()[1]).toEqual(image);
      } else {
        expect(result).toEqual({ ok: false, reason: "protected-content", block: model.project().blocks[1]!.ref });
        expect(page()).toEqual(before);
      }
      // One that holds lines is in the way of every one of them, also at an end; touched there it is not.
      const other = scene(table, heading("alpha"), heading("omega"));
      const name = other.model.project().blocks[0]!.ref;
      expect(other.apply(other.range(0, 0, 2, 5), how), how.format).toEqual({ ok: false, reason: "protected-content", block: name });
      expect(other.apply(other.range(0, 1, 2, 5), how), how.format).toMatchObject({ ok: true });
      expect(other.page()[0]).toEqual(table);
    }
  });

  it("a list beside the lines that would be joined, or a quote that would be split, with something unknown in it is named", () => {
    const list = scene(p("alpha"), p("omega"), bullets(item(p("one"), image)));
    const unknown = flat(list.model.project().blocks).find(({ kind }) => kind === "opaque-block")!.ref;
    const result = list.apply(list.over("alpha", 0, "omega", 5), { format: "bulletList" });
    if (!result.ok) expect(result).toEqual({ ok: false, reason: "protected-content", block: unknown });
    else expect(JSON.stringify(list.page())).toContain("heron");
  });

  it("no range over several blocks, none with a line in it, and a level there is not", () => {
    const { range, apply, page } = scene(p("alpha"), divider, divider, p("omega"));
    const before = page();
    expect(apply(range(0, 1, 0, 3), { format: "blockquote" })).toEqual({ ok: false, reason: "invalid-range" });
    expect(apply(range(3, 1, 0, 3), { format: "blockquote" })).toEqual({ ok: false, reason: "invalid-range" });
    expect(apply(range(0, 9, 3, 3), { format: "blockquote" })).toEqual({ ok: false, reason: "invalid-range" });
    expect(apply(range(0, 0, 2, 2), { format: "blockquote" })).toEqual({ ok: false, reason: "invalid-range" });
    expect(apply(range(1, 0, 2, 1), { format: "blockquote" })).toEqual({ ok: false, reason: "unsupported-structure" });
    expect(apply(range(0, 0, 3, 2), { format: "heading", level: 7 as 1 })).toEqual({ ok: false, reason: "invalid-attribute" });
    expect(apply({ from: { block: "gone", offset: 0 }, to: range(3, 0, 3, 0).to }, { format: "blockquote" })).toEqual({ ok: false, reason: "missing-block" });
    expect(page()).toEqual(before);
  });

  it("more than one edit may write anew", () => {
    const { over, apply, page } = scene(p("alpha"), p("x".repeat(4 * COPY_LIMIT)), p("omega"));
    const before = page();
    expect(apply(over("alpha", 0, "omega", 5), { format: "blockquote" })).toEqual({ ok: false, reason: "unsupported-structure", tooLarge: true });
    expect(page()).toEqual(before);
  });
});

/**
 * An iPad gives lines another format while someone else types in one of them, unseen. A line that is made another block is
 * written anew, as by one line's Block type and by the web's own commands: typing in it follows when it was there to be read,
 * and is lost otherwise.
 */
describe("typing nobody had seen", () => {
  const nodes = [p("before"), p("alpha"), p("middle"), p("omega"), p("after")];
  const as =
    (how: How): Edit =>
    ({ model }) => {
      const at = (line: string) => textBlocks(model).find((block) => lineOf(block) === line)!;
      const range = { from: { block: at("alpha").ref, offset: 1 }, to: { block: at("omega").ref, offset: 2 } };
      return model.apply({ type: "formatBlocks", range, ...how } as EditIntent, model.project().revision);
    };
  const plain = ["before", "alpha", "middle", "omega", "after"];
  const formats = HOW.filter(({ format }) => ["heading", "bulletList", "taskList", "blockquote", "callout"].includes(format));

  describe.each(formats.map((how) => [nameOf(how), how] as const))("%s", (_, how) => {
    it.each(["alpha", "middle", "omega"])("in a line it changes, read before the edit is sent: %s", (line) => {
      for (const closed of [false, true]) {
        const lines = plain.map((text) => (text === line ? `${text.slice(0, 3)}[P]${text.slice(3)}` : text));
        expect(meet(nodes, ORDERS[1], as(how), [line, 3], closed)).toEqual(lines);
      }
    });

    it("beside the lines, in either order", () => {
      for (const order of ORDERS) {
        expect(meet(nodes, order, as(how), ["before", 3])).toEqual(["bef[P]ore", ...plain.slice(1)]);
        expect(meet(nodes, order, as(how), ["after", 2])).toEqual([...plain.slice(0, 4), "af[P]ter"]);
      }
    });

    it("FAULT: in a line it changes, arriving after the edit, it is lost, as with one line", () => {
      // As it should end, "[P]" is in the line.
      for (const line of ["alpha", "middle", "omega"]) expect(meet(nodes, ORDERS[0], as(how), [line, 3])).toEqual(plain);
    });
  });
});

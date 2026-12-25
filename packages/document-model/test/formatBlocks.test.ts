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
  type Part,
} from "./ranges-fixture";
import { flat, units } from "./written-fixture";

/**
 * A block type, a list, a quote, a callout or a depth for the lines of several blocks. That the page ends up as the web's own
 * commands leave it is compared in `apps/web/test/documentModelFormatBlocks.test.ts`; here is what is written, what stays
 * where it is, what is refused, and what becomes of typing nobody had seen.
 */

const br: Node = ["hardBreak", {}];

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

  describe("code keeps every line it has: as code, or as text with a line break for each newline", () => {
    const source = "let a\n\n\tlet b\n  let c\n";
    const broken: Part[] = ["let a", br, br, "\tlet b", br, "  let c", br];
    const wide = code("x\ny");
    const list = (name: string, attrs: object, item: string, itemAttrs: object) => (items: Node[][]) =>
      [name, attrs, ...items.map((content) => [item, itemAttrs, ...content] as Node)] as Node;
    const lists = {
      bulletList: list("bulletList", {}, "listItem", {}),
      orderedList: list("orderedList", { start: 1 }, "listItem", {}),
      taskList: list("taskList", {}, "taskItem", { checked: false }),
    };
    const h1 = (...content: Part[]): Node => ["heading", { level: 1 }, ...content];
    const inside = (name: string, attrs: object, ...content: Node[]): Node => [name, attrs as Record<string, unknown>, ...content];

    it.each<[string, How, Node[], Node[] | null]>([
      // Lines beside the code can change where they stand, so the code does not; code alone does.
      ["Text", { format: "paragraph" }, [p("alpha"), code(source), p("omega")], [p("x", br, "y"), p(...broken), p("omega")]],
      ["Heading", { format: "heading", level: 1 }, [h1("alpha"), code(source), h1("omega")], [h1("x", br, "y"), h1(...broken), p("omega")]],
      // Code can stand in an item below its first line. That one has to be text.
      ...(["bulletList", "orderedList", "taskList"] as const).map((format): [string, How, Node[], Node[]] => [
        format,
        { format },
        [lists[format]([[p("alpha"), code(source)], [p("omega")]])],
        [lists[format]([[p("x", br, "y")], [p(...broken)]]), p("omega")],
      ]),
      [
        "Quote",
        { format: "blockquote" },
        [inside("blockquote", {}, p("alpha"), code(source), p("omega"))],
        [inside("blockquote", {}, wide, code(source)), p("omega")],
      ],
      [
        "Callout",
        { format: "callout" },
        [inside("callout", { emoji: "💡" }, p("alpha"), code(source), p("omega"))],
        [inside("callout", { emoji: "💡" }, wide, code(source)), p("omega")],
      ],
      ["Indent", { format: "indent" }, [], null],
      ["Outdent", { format: "outdent" }, [], null],
    ])("%s", (_, how, among, alone) => {
      const check = (first: Node, over: [number, number, number, number], expected: Node[]) => {
        const { doc, page, range, apply, model, history } = scene(first, code(source), p("omega"));
        const before = page();
        const selected = range(...over);
        const result = apply(selected, how);
        if (!alone) return expect(result).toEqual({ ok: false, reason: "unsupported-structure" });
        expect(page()).toEqual(expected);
        if (result.ok && result.changed.length) {
          const at = model.resolveSelection(result.selection!)!;
          expect([at.from.offset, at.to.offset]).toEqual([selected.from.offset, selected.to.offset]);
        }
        history.undo();
        expect(page()).toEqual(before);
        doc.destroy();
      };
      check(p("alpha"), [0, 2, 2, 3], among);
      check(wide, [0, 1, 1, 9], alone ?? []);
    });
  });
});

/** What the web does with toggles in a selection, open or closed: the model does not know which are open. */
describe("toggles among the lines", () => {
  const toggle = (title: string, ...held: Node[]): Node => [
    "details",
    { level: 2 },
    ["detailsSummary", { blockId: `id-${title}` }, title],
    ["detailsContent", {}, ...held],
  ];
  const h1 = (line: string): Node => ["heading", { level: 1 }, line];
  const nodes = [p("alpha"), toggle("title", p("held"), code("let a")), p("omega")];

  it.each<[string, How, Node[]]>([
    [
      "a heading: every line changes, also those in a toggle; its title does not",
      { format: "heading", level: 1 },
      [h1("alpha"), toggle("title", h1("held"), code("let a")), h1("omega")],
    ],
    ["a list: a toggle stays whole, in the item of the line above it", { format: "bulletList" }, [bullets(item(...nodes.slice(0, 2)), item(p("omega")))]],
    ["a quote: a toggle goes into it whole", { format: "blockquote" }, [quote(...nodes)]],
    ["a callout: a toggle goes into it whole", { format: "callout" }, [["callout", { emoji: expect.any(String) }, ...nodes] as Node]],
  ])("%s", (_, how, expected) => {
    const { page, over, apply, history, wrote } = scene(...nodes);
    expect(apply(over("alpha", 1, "omega", 2), how)).toMatchObject({ ok: true });
    expect(page()).toEqual(expected);
    expect(wrote[0]).toMatchObject({ typed: [], undone: false });
    history.undo();
    expect(page()).toEqual(nodes);
  });

  it("a selection in one toggle changes what it holds, and one from its title never the title", () => {
    const { page, over, apply } = scene(toggle("title", p("one"), p("two")), p("omega"));
    expect(apply(over("title", 1, "one", 2), { format: "heading", level: 1 })).toMatchObject({ ok: true });
    expect(page()).toEqual([toggle("title", h1("one"), p("two")), p("omega")]);
    expect(apply(over("title", 1, "one", 2), { format: "paragraph" })).toMatchObject({ ok: true });
    expect(apply(over("one", 1, "two", 2), { format: "bulletList" })).toMatchObject({ ok: true });
    const listed = [toggle("title", bullets(item(p("one")), item(p("two")))), p("omega")];
    expect(page()).toEqual(listed);
    // Nothing that holds lines can hold a title without its toggle.
    for (const how of HOW.filter(({ format }) => !["paragraph", "heading", "indent", "outdent"].includes(format)))
      expect(apply(over("title", 1, "one", 2), how), how.format).toEqual({ ok: false, reason: "unsupported-structure" });
    expect(page()).toEqual(listed);
  });

  // The web clears every line of the selection where the first one cannot start an item, also what a toggle holds.
  describe("closed, what it holds never changes", () => {
    const held = [h1("big"), quote(p("quoted")), bullets(item(p("listed"))), toggle("inner", p("deep"))];
    const inPlace = ["blockquote", "callout"];
    const list = ["bulletList", "orderedList", "taskList"];
    it.each<[string, Node[], readonly string[]]>([
      ["below text", [p("alpha")], [...inPlace, ...list]],
      ["below a heading", [h1("alpha")], inPlace],
      ["below a quote", [quote(p("alpha"))], inPlace],
      ["below code", [code("alpha")], inPlace],
      ["below a list", [bullets(item(p("alpha")))], inPlace],
    ])("%s", (_, above, taken) => {
      for (const how of HOW) {
        const { page, over, apply, model, line } = scene(...above, toggle("title", ...held), p("omega"));
        const before = page();
        const closed = flat(model.project().blocks).flatMap(({ name, ref }) => (name === "details" ? [ref] : []));
        const result = apply(over("alpha", 1, "omega", 2), { ...how, closed });
        expect(JSON.stringify(page()), how.format).toContain(JSON.stringify(toggle("title", ...held)));
        if (taken.includes(how.format)) expect(result, how.format).toMatchObject({ ok: true });
        else {
          expect(page(), how.format).toEqual(before);
          const depth = how.format === "indent" || how.format === "outdent";
          expect(result, how.format).toEqual({
            ok: false,
            ...(depth ? { reason: "unsupported-structure" } : { reason: "hidden-content", block: line("title").ref }),
          });
        }
      }
    });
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

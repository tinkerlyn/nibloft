import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { CellSelection } from "@tiptap/pm/tables";
import type { Node } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { TextAlign, selectionAlignment, setAlignment } from "../src/editor/textAlign";
import { selectionTextKind, setKindInPlace } from "../src/editor/textKind";
import { BlockAttributes } from "../src/editor/blockAttrs";

const schema = getSchema([StarterKit, TableKit, TextAlign, BlockAttributes]);

const p = (text: string, attrs: Record<string, unknown> | null = null) => schema.node("paragraph", attrs, [schema.text(text)]);
const h = (level: number, text: string) => schema.node("heading", { level }, [schema.text(text)]);
const doc = (...blocks: Node[]) => schema.node("doc", null, blocks);
const cell = (text: string) => schema.node("tableCell", null, [p(text)]);
const table = (...rows: string[][]) =>
  schema.node(
    "table",
    null,
    rows.map((r) => schema.node("tableRow", null, r.map(cell))),
  );

/** A state with the text from `from` to `to` selected. */
const selected = (d: Node, from: number, to = from) => EditorState.create({ doc: d, selection: TextSelection.create(d, from, to) });
const apply = (state: EditorState, fn: (tr: EditorState["tr"]) => boolean) => {
  const tr = state.tr;
  expect(fn(tr)).toBe(true);
  return state.apply(tr);
};
const attrs = (state: EditorState, name: string) => {
  const out: unknown[] = [];
  state.doc.descendants((n) => {
    if (n.isTextblock) out.push(n.attrs[name]);
  });
  return out;
};

describe("text alignment", () => {
  it("is kept on paragraphs and headings as their style, left being the default", () => {
    const toDOM = (n: Node) => schema.nodes[n.type.name]!.spec.toDOM!(n) as [string, Record<string, string>];
    expect(toDOM(p("a", { textAlign: "center" }))[1]).toMatchObject({ style: "text-align: center" });
    expect(toDOM(p("a"))[1] ?? {}).not.toHaveProperty("style");
    expect(schema.nodes.codeBlock!.spec.attrs).not.toHaveProperty("textAlign");
  });

  it("is read from pasted text", () => {
    // What pasted HTML is parsed with (there is no DOM here): an element with only its style.
    const read = (name: string, textAlign: string) => {
      const rule = schema.nodes[name]!.spec.parseDOM![0]!;
      const el = { style: { textAlign }, getAttribute: () => null, hasAttribute: () => false } as unknown as HTMLElement;
      return (rule.getAttrs!(el) as Record<string, unknown>).textAlign ?? null;
    };
    expect(read("paragraph", "right")).toBe("right");
    expect(read("heading", "justify")).toBe("justify");
    expect(read("paragraph", "left")).toBeNull();
    expect(read("paragraph", "start")).toBeNull();
  });

  it("applies to every line of the selection, and left takes it off", () => {
    const d = doc(p("one"), h(2, "two"), p("three"));
    let state = apply(selected(d, 2, d.content.size - 2), (tr) => setAlignment(tr, "center"));
    expect(attrs(state, "textAlign")).toEqual(["center", "center", "center"]);
    expect(selectionAlignment(state)).toBe("center");
    state = apply(state, (tr) => setAlignment(tr, "left"));
    expect(attrs(state, "textAlign")).toEqual([null, null, null]);
    expect(selectionAlignment(state)).toBe("left");
  });

  it("works on the cells of a table, one by one or several selected", () => {
    const d = doc(table(["a", "b"], ["c", "d"]));
    // The caret in the first cell.
    let state = apply(selected(d, 4), (tr) => setAlignment(tr, "right"));
    expect(attrs(state, "textAlign")).toEqual(["right", null, null, null]);
    // The first column selected.
    const cells: number[] = [];
    state.doc.descendants((n, pos) => void (n.type.name === "tableCell" && cells.push(pos)));
    state = state.apply(state.tr.setSelection(CellSelection.create(state.doc, cells[0]!, cells[2]!)));
    expect(selectionAlignment(state)).toBeNull();
    state = apply(state, (tr) => setAlignment(tr, "center"));
    expect(attrs(state, "textAlign")).toEqual(["center", null, "center", null]);
  });

  it("says nothing of lines that can't be aligned", () => {
    const d = doc(schema.node("codeBlock", null, [schema.text("x")]));
    expect(selectionAlignment(selected(d, 1))).toBeNull();
    expect(setAlignment(selected(d, 1).tr, "center")).toBe(false);
  });
});

describe("text or heading, from the selection toolbar", () => {
  it("names the kind of the selected lines", () => {
    const d = doc(p("one"), h(2, "two"), h(2, "three"));
    expect(selectionTextKind(selected(d, 2))).toBe("paragraph");
    expect(selectionTextKind(selected(d, 7, d.content.size - 1))).toBe("h2");
    expect(selectionTextKind(selected(d, 2, d.content.size - 1))).toBe("mixed");
    const code = doc(schema.node("codeBlock", null, [schema.text("x")]));
    expect(selectionTextKind(selected(code, 1))).toBeNull();
  });

  it("turns each line into a heading, keeping its color and alignment", () => {
    const d = doc(p("one", { color: "red", textAlign: "center", blockId: "b1" }), p("two"));
    let state = apply(selected(d, 2, d.content.size - 2), (tr) => setKindInPlace(tr, "h1"));
    const first = state.doc.firstChild!;
    expect(first.type.name).toBe("heading");
    expect(first.attrs).toMatchObject({ level: 1, color: "red", textAlign: "center", blockId: "b1" });
    expect(state.doc.child(1).attrs.level).toBe(1);
    state = apply(state, (tr) => setKindInPlace(tr, "paragraph"));
    expect(state.doc.firstChild!.type.name).toBe("paragraph");
    expect(state.doc.firstChild!.attrs).toMatchObject({ color: "red", textAlign: "center" });
    expect(() => state.doc.check()).not.toThrow();
  });

  it("works in a table cell", () => {
    const d = doc(table(["a", "b"]));
    const state = apply(selected(d, 4), (tr) => setKindInPlace(tr, "h3"));
    expect(state.doc.firstChild!.firstChild!.firstChild!.firstChild!.attrs.level).toBe(3);
    expect(() => state.doc.check()).not.toThrow();
  });

  it("leaves the first line of a list item, which must stay a paragraph", () => {
    const d = doc(schema.node("bulletList", null, [schema.node("listItem", null, [p("item")])]));
    expect(setKindInPlace(selected(d, 3).tr, "h2")).toBe(false);
  });
});

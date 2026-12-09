import { getSchema } from "@tiptap/core";
import { TableKit } from "@tiptap/extension-table";
import type { Node } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import { tableDescendantDeduction, tableHandlePoint } from "../src/editor/handleTargets";

const schema = getSchema([StarterKit, TableKit]);
const p = (text: string) => schema.node("paragraph", null, schema.text(text));
const cell = (type: "tableCell" | "tableHeader", ...blocks: Node[]) => schema.node(type, null, blocks);
const table = (...cells: Node[]) => schema.node("table", null, schema.node("tableRow", null, cells));

describe("table drag targets", () => {
  it("keeps the table eligible and excludes everything inside it", () => {
    const inner = table(cell("tableCell", p("nested")));
    const outer = table(cell("tableHeader", p("header")), cell("tableCell", p("body"), schema.node("horizontalRule"), inner));
    const doc = schema.node("doc", null, [schema.node("blockquote", null, outer), p("outside")]);

    doc.descendants((node, pos) => {
      if (node.isText) return;
      const $pos = doc.resolve(pos + 1);
      const depth = node.isAtom ? $pos.depth + 1 : $pos.depth;
      const expected = node === outer || node.type.name === "blockquote" || node.textContent === "outside" ? 0 : 1000;
      expect(tableDescendantDeduction({ $pos, depth }), node.type.name).toBe(expected);
    });
  });

  it("keeps the same table as the pointer crosses the cells and reaches the handle on the left", () => {
    const rect = { left: 100, right: 400, top: 200, bottom: 300, width: 300, height: 100 };
    expect(tableHandlePoint(rect, 350, 260)).toEqual({ x: 116, y: 260 });
    expect(tableHandlePoint(rect, 101, 260)).toEqual({ x: 116, y: 260 });
    expect(tableHandlePoint(rect, 48, 260)).toEqual({ x: 116, y: 260 });
    expect(tableHandlePoint(rect, 48, 201)).toEqual({ x: 116, y: 216 });
    expect(tableHandlePoint(rect, 48, 299)).toEqual({ x: 116, y: 284 });
    expect(tableHandlePoint(rect, 43, 260)).toBeNull();
    expect(tableHandlePoint(rect, 120, 199)).toBeNull();
    expect(tableHandlePoint(rect, 401, 260)).toBeNull();
  });
});

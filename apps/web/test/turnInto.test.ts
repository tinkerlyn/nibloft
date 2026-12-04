import { describe, expect, it } from "vitest";
import { getSchema, Node as TiptapNode } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Details, DetailsContent, DetailsSummary } from "@tiptap/extension-details";
import type { Node } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { TURN_INTO, canTurnInto, currentKind, unwrapToggle, wrapInToggle } from "../src/editor/blockActions";

// The toggle of the editor (nodes.ts), with its heading level, without its view.
const Toggle = Details.extend({ addAttributes: () => ({ level: { default: null } }) });
// An inline block that is not text (a mention, a date…), which a toggle's title can't hold.
const Mention = TiptapNode.create({ name: "mention", group: "inline", inline: true, atom: true, renderText: () => "@Ada" });
const schema = getSchema([StarterKit, Toggle, DetailsSummary, DetailsContent, Mention]);

const p = (text = "") => schema.node("paragraph", null, text ? [schema.text(text)] : []);
const h = (level: number, text: string) => schema.node("heading", { level }, [schema.text(text)]);
const toggle = (level: number | null, title: string, ...held: Node[]) =>
  schema.node("details", { level }, [
    schema.node("detailsSummary", null, title ? [schema.text(title)] : []),
    schema.node("detailsContent", null, held.length ? held : [p()]),
  ]);
const doc = (...blocks: Node[]) => schema.node("doc", null, blocks);
const shape = (n: Node): unknown =>
  n.isText
    ? n.text
    : n.type.name === "details"
      ? { details: n.attrs.level, content: n.content.content.map(shape) }
      : { [n.type.name]: n.content.content.map(shape) };

describe("turn into", () => {
  it("offers every block of text of the '/' menu, toggles included", () => {
    expect(TURN_INTO).toEqual(expect.arrayContaining(["paragraph", "h1", "bulletList", "toggle", "toggleH1", "toggleH2", "toggleH3", "codeBlock"]));
  });

  it("can turn a toggle into something else, whatever it holds", () => {
    const t = toggle(1, "Title", p("inside"), schema.node("horizontalRule"));
    expect(canTurnInto({ node: t, pos: 0 })).toBe(true);
    expect(currentKind({ node: t, pos: 0 })).toBe("toggleH1");
    expect(currentKind({ node: toggle(null, "x"), pos: 0 })).toBe("toggle");
  });

  it("can turn a list item into a toggle, but not blocks that hold more than text", () => {
    const item = schema.node("listItem", null, [p("item")]);
    expect(canTurnInto({ node: item, pos: 0 })).toBe(true);
    const quote = schema.node("blockquote", null, [p("a"), schema.node("horizontalRule")]);
    expect(canTurnInto({ node: quote, pos: 0 })).toBe(false);
  });
});

describe("a toggle turned into a line of text", () => {
  it("keeps its title as the line, and what it held after it", () => {
    const state = EditorState.create({ doc: doc(p("before"), toggle(2, "Title", p("one"), p("two")), p("after")) });
    const tr = state.tr;
    expect(unwrapToggle(tr, 8)).toBe(true);
    expect(shape(tr.doc)).toEqual(shape(doc(p("before"), p("Title"), p("one"), p("two"), p("after"))));
  });

  it("leaves no empty line behind when it held nothing", () => {
    const state = EditorState.create({ doc: doc(toggle(null, "Title"), p("after")) });
    const tr = state.tr;
    unwrapToggle(tr, 0);
    expect(shape(tr.doc)).toEqual(shape(doc(p("Title"), p("after"))));
  });

  it("does nothing on another block", () => {
    const state = EditorState.create({ doc: doc(p("a")) });
    expect(unwrapToggle(state.tr, 0)).toBe(false);
  });
});

describe("lines of text turned into a toggle", () => {
  it("makes the line its title, with an empty line inside, the caret at the end of the title", () => {
    const state = EditorState.create({ doc: doc(p("before"), h(1, "Title"), p("after")) });
    const tr = state.tr;
    expect(wrapInToggle(tr, 9, 14, 2)).toBe(true);
    expect(shape(tr.doc)).toEqual(shape(doc(p("before"), toggle(2, "Title"), p("after"))));
    expect(tr.selection).toBeInstanceOf(TextSelection);
    expect(tr.doc.textBetween(tr.selection.from - 5, tr.selection.from)).toBe("Title");
  });

  it("puts the other lines inside it (a quote of several lines)", () => {
    const state = EditorState.create({ doc: doc(p("Title"), p("one"), p("two")) });
    const tr = state.tr;
    expect(wrapInToggle(tr, 1, state.doc.content.size - 1, null)).toBe(true);
    expect(shape(tr.doc)).toEqual(shape(doc(toggle(null, "Title", p("one"), p("two")))));
  });

  it("writes out what a title can't hold as text", () => {
    const line = schema.node("paragraph", null, [schema.text("Ask "), schema.node("mention"), schema.text(" now")]);
    const state = EditorState.create({ doc: doc(line) });
    const tr = state.tr;
    wrapInToggle(tr, 1, 1, 1);
    expect(tr.doc.firstChild!.firstChild!.textContent).toBe("Ask @Ada now");
  });

  it("turns back into what it was", () => {
    const start = doc(p("Title"), p("one"));
    const tr = EditorState.create({ doc: start }).tr;
    wrapInToggle(tr, 1, tr.doc.content.size - 1, 3);
    unwrapToggle(tr, 0);
    expect(shape(tr.doc)).toEqual(shape(start));
  });
});

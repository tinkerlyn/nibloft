import { type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, type Block, type DocumentBinding } from "../src/index";
import { documentSchema as schema } from "../src/schema";
import { body, element, encodeSubtree, textType } from "./fixtures";

// Enter on an empty line of a quote, a line made a quote, and a line taken out of its quote. That a browser writes the same is checked in
// apps/web/test/documentModelBlockquote.test.ts, documentModelStructure.test.ts and documentModelBlockTypes.test.ts, against the web editor's own commands.

const p = (text = "") => schema.node("paragraph", null, text ? schema.text(text) : undefined);
const quote = (...blocks: ProseMirrorNode[]) => schema.node("blockquote", null, blocks);
const children = (block: Block) => (block.kind === "block" ? block.children : []);
const line = (block: Block) => (block.kind === "text-block" ? block.inline.map((part) => (part.kind === "text" ? part.text : "")).join("") : "?");
/** The page's lines, a quote's in brackets. */
const shape = (blocks: readonly Block[]): unknown[] => blocks.map((block) => (block.kind === "block" ? children(block).map(line) : line(block)));

function open(...blocks: ProseMirrorNode[]) {
  const doc = new Y.Doc();
  prosemirrorToYXmlFragment(schema.node("doc", null, blocks), body(doc));
  return { doc, model: bindDocument(body(doc), undefined, { trailingParagraph: true }) };
}

function enter(model: DocumentBinding, block: Block, stay?: true) {
  return model.apply({ type: "splitBlock", block: block.ref, offset: 0, ...(stay && { stay }) }, model.project().revision);
}

test.each([
  { place: "the last line", quoted: ["one", ""], at: 1, after: [["one"], "", "end"], caret: [1] },
  { place: "the only line", quoted: [""], at: 0, after: ["", "end"], caret: [0] },
  { place: "the first line", quoted: ["", "two"], at: 0, after: ["", ["two"], "end"], caret: [0] },
  { place: "a line between others", quoted: ["one", "", "three"], at: 1, after: [["one"], ["", "three"], "end"], caret: [1, 0] },
])("on $place", ({ quoted, at, after, caret }) => {
  const { doc, model } = open(quote(...quoted.map(p)), p("end"));
  const undo = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]) });
  let transactions = 0;
  doc.on("afterTransaction", () => transactions++);
  const result = enter(model, children(model.project().blocks[0])[at]);
  expect(result.ok).toBe(true);
  expect(transactions).toBe(1);
  expect(shape(model.project().blocks)).toEqual(after);
  let target = model.project().blocks[caret[0]];
  for (const index of caret.slice(1)) target = children(target)[index];
  const selection = result.ok ? model.resolveSelection(result.selection!) : null;
  expect(selection).toEqual({ from: { block: target.ref, offset: 0 }, to: { block: target.ref, offset: 0 } });
  undo.undo();
  expect(shape(model.project().blocks)).toEqual([quoted, "end"]);
});

test("a second Enter takes the line out from between the two quotes", () => {
  const { model } = open(quote(p("one"), p(), p("three")), p("end"));
  expect(enter(model, children(model.project().blocks[0])[1]).ok).toBe(true);
  expect(enter(model, children(model.project().blocks[1])[0]).ok).toBe(true);
  expect(shape(model.project().blocks)).toEqual([["one"], "", ["three"], "end"]);
});

test("the lines above stay the same items, also ones this version does not know, and typing in them stays", () => {
  const { doc, model } = open(quote(p("one"), p()), p("end"));
  const quoted = element(body(doc), 0);
  const unknown = new Y.XmlElement("futureBlock");
  quoted.insert(1, [unknown]);
  const bytes = encodeSubtree(unknown);
  const first = quoted.get(0);
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  textType(element(element(body(other), 0), 0)).insert(3, " more");

  expect(enter(model, children(model.project().blocks[0])[2]).ok).toBe(true);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
  expect(body(doc).get(0)).toBe(quoted);
  expect(quoted.toArray()).toEqual([first, unknown]);
  expect(encodeSubtree(unknown)).toEqual(bytes);
  expect(shape(model.project().blocks)).toEqual([["one more", "?"], "", "end"]);
});

test("an unknown block below the line is not copied into a second quote", () => {
  const { doc, model } = open(quote(p("one"), p()), p("end"));
  element(body(doc), 0).push([new Y.XmlElement("futureBlock")]);
  const before = Y.encodeStateAsUpdate(doc);
  expect(enter(model, children(model.project().blocks[0])[1])).toEqual({ ok: false, reason: "protected-content" });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
});

test("with `stay` the empty line is split and its quote goes on", () => {
  const { model } = open(quote(p("one"), p()), p("end"));
  expect(enter(model, children(model.project().blocks[0])[1], true).ok).toBe(true);
  expect(shape(model.project().blocks)).toEqual([["one", "", ""], "end"]);
});

test("a line is put in a quote of its own, with its type and attributes, beside another quote", () => {
  const heading = schema.node("heading", { level: 2, color: "red", blockId: "line" }, schema.text("title"));
  const { doc, model } = open(quote(p("one")), heading, p(), p("end"));
  const undo = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const [, title, empty] = model.project().blocks;
  for (const [block, after] of [
    [empty, [["one"], "title", [""], "end"]],
    [title, [["one"], ["title"], [""], "end"]],
  ] as const) {
    const result = model.apply({ type: "wrapInQuote", block: block.ref }, model.project().revision);
    expect(shape(model.project().blocks)).toEqual(after);
    const index = after.length - 2 - Number(block === title);
    const target = children(model.project().blocks[index])[0];
    expect(result.ok && model.resolveSelection(result.selection!)?.from).toEqual({ block: target.ref, offset: 0 });
  }
  expect(children(model.project().blocks[1])[0]).toMatchObject({ name: "heading", attrs: { level: 2, color: "red", blockId: "line" } });
  undo.undo();
  undo.undo();
  expect(shape(model.project().blocks)).toEqual([["one"], "title", "", "end"]);
});

test("a list, the first line of a list item and a line this version does not know whole are not put in a quote", () => {
  const { doc, model } = open(schema.node("bulletList", null, schema.node("listItem", null, p("item"))), p("text"), p("end"));
  textType(element(body(doc), 1)).format(0, 2, { futureMark: {} });
  const [list, unknown] = model.project().blocks;
  const before = Y.encodeStateAsUpdate(doc);
  const wrap = (block: Block) => model.apply({ type: "wrapInQuote", block: block.ref }, model.project().revision);
  expect(wrap(list)).toEqual({ ok: false, reason: "unsupported-structure" });
  expect(wrap(children(children(list)[0])[0])).toEqual({ ok: false, reason: "unsupported-structure" });
  expect(wrap(unknown)).toEqual({ ok: false, reason: "protected-content" });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
});

test.each([
  { place: "the first line", at: 0, after: ["one", ["two", "three"], "end"], caret: [0] },
  { place: "a line between others", at: 1, after: [["one"], "two", ["three"], "end"], caret: [1] },
  { place: "the last line", at: 2, after: [["one", "two"], "three", "end"], caret: [1] },
])("$place is taken out of its quote in one step, with its text", ({ at, after, caret }) => {
  const { doc, model } = open(quote(p("one"), p("two"), p("three")), p("end"));
  const undo = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]) });
  const block = children(model.project().blocks[0])[at];
  const result = model.apply({ type: "liftFromQuote", block: block.ref }, model.project().revision);
  expect(shape(model.project().blocks)).toEqual(after);
  expect(result.ok && model.resolveSelection(result.selection!)?.from).toEqual({ block: model.project().blocks[caret[0]].ref, offset: 0 });
  undo.undo();
  expect(shape(model.project().blocks)).toEqual([["one", "two", "three"], "end"]);
});

test("what this version does not know is never copied out of a quote, and stays where only the last line leaves", () => {
  const { doc, model } = open(quote(p("one"), p("two"), p("three")), p("end"));
  const quoted = element(body(doc), 0);
  const unknown = new Y.XmlElement("futureBlock");
  quoted.insert(1, [unknown]);
  const bytes = encodeSubtree(unknown);
  const lift = (block: Block) => model.apply({ type: "liftFromQuote", block: block.ref }, model.project().revision);
  const before = Y.encodeStateAsUpdate(doc);
  const [first, card, second, last] = children(model.project().blocks[0]);
  for (const block of [first, card, second]) expect(lift(block)).toEqual({ ok: false, reason: "protected-content" });
  expect(lift(model.project().blocks[1])).toEqual({ ok: false, reason: "unsupported-structure" });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  expect(lift(last).ok).toBe(true);
  expect(quoted.get(1)).toBe(unknown);
  expect(encodeSubtree(unknown)).toEqual(bytes);
  expect(shape(model.project().blocks)).toEqual([["one", "?", "two"], "three", "end"]);
});

import { type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, type Block, type DocumentBinding, type EditIntent } from "../src/index";
import { documentSchema as schema } from "../src/schema";
import { body, element, textType } from "./fixtures";

const p = (text = "") => schema.node("paragraph", null, text ? schema.text(text) : undefined);
const li = (...blocks: ProseMirrorNode[]) => schema.node("listItem", null, blocks);
const ul = (...items: ProseMirrorNode[]) => schema.node("bulletList", null, items);
const children = (block: Block) => (block.kind === "block" ? block.children : []);
const apply = (model: DocumentBinding, intent: EditIntent) => model.apply(intent, model.project().revision);

function documentWith(...blocks: ProseMirrorNode[]) {
  const doc = new Y.Doc();
  prosemirrorToYXmlFragment(schema.node("doc", null, blocks), body(doc));
  return doc;
}

function texts(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block) =>
    block.kind === "text-block" ? [block.inline.map((part) => (part.kind === "text" ? part.text : "")).join("")] : texts(children(block)),
  );
}

test("lifting the first item preserves sibling Y identities, typing and anchors in either merge order", () => {
  const doc = documentWith(ul(li(p("one")), li(p("two")), li(p("three"))));
  const original = Y.encodeStateAsUpdate(doc);
  const model = bindDocument(body(doc));
  const list = element(body(doc), 0);
  const second = element(list, 1);
  const third = element(list, 2);
  const originalItems = children(model.project().blocks[0]);
  const passageBlock = children(originalItems[2])[0].ref;
  const passage = model.createAnchor({ from: { block: passageBlock, offset: 0 }, to: { block: passageBlock, offset: 5 } })!;
  const vector = Y.encodeStateVector(doc);

  const web = new Y.Doc();
  Y.applyUpdate(web, original);
  textType(element(element(element(body(web), 0), 2), 0)).insert(5, "Z");
  const remote = Y.encodeStateAsUpdate(web, vector);
  expect(apply(model, { type: "outdentListItem", block: originalItems[0].ref })).toMatchObject({ ok: true });
  const native = Y.encodeStateAsUpdate(doc, vector);
  Y.applyUpdate(doc, remote);
  expect(body(doc).get(1)).toBe(list);
  expect(list.toArray()).toEqual([second, third]);

  const reverse = new Y.Doc();
  for (const update of [original, remote, native]) Y.applyUpdate(reverse, update);
  expect(Y.encodeStateAsUpdate(reverse)).toEqual(Y.encodeStateAsUpdate(doc));
  for (const peer of [model, bindDocument(body(reverse))]) {
    expect(texts(peer.project().blocks)).toEqual(["one", "two", "threeZ"]);
    expect(peer.resolveAnchor(passage.anchor)).toMatchObject({ source: "relative", range: { from: { block: passageBlock } } });
  }
});

test("nested outdent splits the holder and keeps its trailing paragraph after the lifted item", () => {
  const doc = documentWith(ul(li(p("parent"), ul(li(p("a")), li(p("b"))), p("after-list"))));
  const model = bindDocument(body(doc));
  const holder = children(model.project().blocks[0])[0];
  const b = children(children(holder)[1])[1];
  expect(apply(model, { type: "outdentListItem", block: b.ref })).toMatchObject({ ok: true });
  const root = model.project().blocks[0];
  expect(children(root).map((item) => texts([item]))).toEqual([["parent", "a"], ["b"], ["after-list"]]);
});

test("Enter in a list returns the new item, its text block and a relative caret", () => {
  const doc = documentWith(ul(li(p("one two"))));
  const model = bindDocument(body(doc));
  const old = children(children(model.project().blocks[0])[0])[0].ref;
  const result = apply(model, { type: "splitBlock", block: old, offset: 4 });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  const [, right] = children(model.project().blocks[0]);
  const rightBlock = children(right)[0].ref;
  expect(result.changed).toContain(old);
  expect(result.inserted).toEqual([right.ref, rightBlock]);
  expect(model.resolveSelection(result.selection!)).toEqual({ from: { block: rightBlock, offset: 0 }, to: { block: rightBlock, offset: 0 } });
  expect(texts(model.project().blocks)).toEqual(["one ", "two"]);

  expect(apply(model, { type: "insertListItem", list: model.project().blocks[0].ref, before: right.ref })).toMatchObject({ ok: true });
  const empty = children(children(model.project().blocks[0])[1])[0];
  expect(apply(model, { type: "splitBlock", block: empty.ref, offset: 0 })).toMatchObject({ ok: true });
  expect(model.project().blocks.map((block) => block.name)).toEqual(["bulletList", "paragraph", "bulletList"]);
});

test("a known divider can be removed, a protected block cannot, and a paragraph can become a list", () => {
  const doc = documentWith(p("prose"), schema.node("horizontalRule"));
  const f = body(doc);
  f.push([new Y.XmlElement("futureBlock")]);
  const model = bindDocument(f);
  const [paragraph, divider, opaque] = model.project().blocks;
  expect(apply(model, { type: "deleteBlock", block: opaque.ref })).toEqual({ ok: false, reason: "protected-content" });
  expect(apply(model, { type: "deleteBlock", block: divider.ref })).toMatchObject({ ok: true, removed: [divider.ref] });
  expect(apply(model, { type: "convertToList", block: paragraph.ref, listType: "taskList" })).toMatchObject({ ok: true, removed: [paragraph.ref] });
  expect(model.project().blocks.map((block) => block.name)).toEqual(["taskList", "futureBlock"]);
  expect(texts(model.project().blocks)).toEqual(["prose"]);
});

test("a list becomes one of another kind in one step to undo, with the caret in its first item; the same kind changes nothing", () => {
  const doc = documentWith(p("above"), ul(li(p("one"), ul(li(p("deep")))), li(p("two"))), p("below"));
  const model = bindDocument(body(doc));
  const undo = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const names = () => model.project().blocks.map((block) => block.name);
  for (const listType of ["orderedList", "taskList", "bulletList"] as const) {
    const list = model.project().blocks[1];
    const result = apply(model, { type: "convertToList", block: list.ref, listType });
    expect(result).toMatchObject({ ok: true, removed: expect.arrayContaining([list.ref]) });
    expect(names()).toEqual(["paragraph", listType, "paragraph"]);
    expect(texts(model.project().blocks)).toEqual(["above", "one", "deep", "two", "below"]);
    if (!result.ok) continue;
    const start = { block: children(children(model.project().blocks[1])[0])[0].ref, offset: 0 };
    expect(model.resolveSelection(result.selection!)).toEqual({ from: start, to: start });
  }
  const vector = Y.encodeStateVector(doc);
  expect(apply(model, { type: "convertToList", block: model.project().blocks[1].ref, listType: "bulletList" })).toMatchObject({ ok: true, changed: [] });
  expect(Y.encodeStateVector(doc)).toEqual(vector);
  for (const name of ["taskList", "orderedList", "bulletList"]) {
    undo.undo();
    expect(names()).toEqual(["paragraph", name, "paragraph"]);
    expect(texts(model.project().blocks)).toEqual(["above", "one", "deep", "two", "below"]);
  }
});

test("a list with something this version does not know in it keeps its kind, and one beside it joins it without touching it", () => {
  const doc = documentWith(ul(li(p("one"))), ul(li(p("two"))));
  const known = element(body(doc), 0);
  element(known, 0).push([new Y.XmlElement("futureBlock")]);
  const model = bindDocument(body(doc));
  const [first] = model.project().blocks;
  expect(apply(model, { type: "convertToList", block: first.ref, listType: "taskList" })).toEqual({ ok: false, reason: "protected-content" });
  expect(apply(model, { type: "convertToList", block: model.project().blocks[1].ref, listType: "orderedList" })).toMatchObject({ ok: true });
  expect(apply(model, { type: "convertToList", block: model.project().blocks[1].ref, listType: "bulletList" })).toMatchObject({
    ok: true,
    removed: expect.not.arrayContaining([first.ref]),
  });
  expect(model.project().blocks.map((block) => block.ref)).toEqual([first.ref]);
  expect(texts(model.project().blocks)).toEqual(["one", "two"]);
  expect(element(known, 0).get(1)).toMatchObject({ nodeName: "futureBlock" });
});

test("Backspace lifts the first line of an item and deleting the last item removes its empty list", () => {
  const doc = documentWith(ul(li(p("one")), li(p("two"))));
  const model = bindDocument(body(doc));
  const firstItem = children(model.project().blocks[0])[0];
  const result = apply(model, { type: "backspaceAtBlockStart", block: children(firstItem)[0].ref });
  expect(result).toMatchObject({ ok: true, selection: expect.any(Object) });
  expect(model.project().blocks.map((block) => block.name)).toEqual(["paragraph", "bulletList"]);
  const list = model.project().blocks[1];
  expect(apply(model, { type: "deleteBlock", block: children(list)[0].ref })).toMatchObject({ ok: true, removed: expect.arrayContaining([list.ref]) });
  expect(texts(model.project().blocks)).toEqual(["one"]);
});

test("after typing, the returned caret resolves after a remote edit before it", () => {
  const doc = documentWith(p("ab"));
  const model = bindDocument(body(doc));
  const block = model.project().blocks[0].ref;
  const at = { block, offset: 1 };
  const result = apply(model, { type: "replaceText", range: { from: at, to: at }, text: "😀" });
  expect(result).toMatchObject({ ok: true, changed: [block], selection: expect.any(Object) });
  if (!result.ok || !result.selection) throw new Error("Missing caret");
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
  textType(element(body(remote), 0)).insert(0, "w");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(doc)));
  expect(model.resolveSelection(result.selection)).toEqual({ from: { block, offset: 4 }, to: { block, offset: 4 } });
});

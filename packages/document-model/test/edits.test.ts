import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, type Block, type DocumentBinding, type EditIntent } from "../src/index";
import { body, element, encodeSubtree, load, textType } from "./fixtures";

const textRange = (block: string, start: number, end = start) => ({ from: { block, offset: start }, to: { block, offset: end } });
const apply = (model: DocumentBinding, intent: EditIntent) => model.apply(intent, model.project().revision);
const text = (block: Block) => (block.kind === "text-block" ? block.inline.map((part) => (part.kind === "text" ? part.text : "\ufffc")).join("") : "");
const children = (block: Block) => (block.kind === "block" ? block.children : []);

test("typing uses UTF-16 offsets and leaves combining sequences unnormalized", () => {
  const doc = load("supported");
  const model = bindDocument(body(doc));
  const original = textType(element(body(doc), 0));
  const block = model.project().blocks[0].ref;
  const before = Y.encodeStateAsUpdate(doc);
  expect(apply(model, { type: "replaceText", range: textRange(block, 2), text: "!" })).toEqual({ ok: false, reason: "invalid-range" });
  expect(apply(model, { type: "replaceText", range: textRange(block, 3), text: "\ud800" })).toEqual({ ok: false, reason: "invalid-text" });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  expect(apply(model, { type: "replaceText", range: textRange(block, 1, 3), text: "🌊" })).toMatchObject({ ok: true });
  expect(apply(model, { type: "replaceText", range: textRange(block, 4), text: "x" })).toMatchObject({ ok: true });
  expect(text(model.project().blocks[0])).toBe("A🌊ex\u0301");
  expect(textType(element(body(doc), 0))).toBe(original);
});

test("local edits emit one transaction with a trackable origin and preserve other Y types", () => {
  const doc = load("unknownBlock");
  const model = bindDocument(body(doc));
  const block = model.project().blocks[0].ref;
  const before = element(body(doc), 0);
  const known = textType(before);
  const opaque = element(body(doc), 1);
  const opaqueBytes = encodeSubtree(opaque);
  const events: { origin: unknown; changed: unknown[] }[] = [];
  doc.on("afterTransaction", (tr) => events.push({ origin: tr.origin, changed: [...tr.changed.keys()] }));
  const undo = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]) });
  expect(apply(model, { type: "replaceText", range: textRange(block, 1, 3), text: "!" })).toMatchObject({ ok: true });
  expect(events).toHaveLength(1);
  expect(events[0].origin).toBe(DOCUMENT_EDIT_ORIGIN);
  expect(events[0].changed).toEqual([known]);
  expect(text(model.project().blocks[0])).toBe("b!ore");
  undo.undo();
  expect(text(model.project().blocks[0])).toBe("before");
  expect(body(doc).get(0)).toBe(before);
  expect(encodeSubtree(opaque)).toEqual(opaqueBytes);
  expect(body(doc).get(1)).toBe(opaque);
});

test("stale revision and enclosing transactions are refused before writes", () => {
  const doc = load("unknownBlock");
  const model = bindDocument(body(doc));
  const { revision, blocks } = model.project();
  const intent: EditIntent = { type: "replaceText", range: textRange(blocks[0].ref, 0), text: "native" };
  textType(element(body(doc), 0)).insert(0, "web");
  expect(model.apply(intent, revision)).toEqual({ ok: false, reason: "stale-projection" });
  doc.transact(() => expect(apply(model, intent)).toEqual({ ok: false, reason: "active-transaction" }));
  expect(text(model.project().blocks[0])).toBe("webbefore");
});

test("paste and structural moves across opaque nodes are refused atomically", () => {
  const doc = load("unknownBlock");
  const model = bindDocument(body(doc));
  const [before, opaque, after] = model.project().blocks;
  const bytes = Y.encodeStateAsUpdate(doc);
  let transactions = 0;
  doc.on("afterTransaction", () => {
    transactions++;
  });
  expect(
    apply(model, { type: "replaceText", range: { from: { block: before.ref, offset: 2 }, to: { block: after.ref, offset: 2 } }, text: "plain paste" }),
  ).toEqual({ ok: false, reason: "protected-content" });
  expect(apply(model, { type: "joinBlocks", block: before.ref, next: opaque.ref })).toEqual({ ok: false, reason: "protected-content" });
  expect(apply(model, { type: "setBlockType", block: opaque.ref, blockType: "heading" })).toEqual({ ok: false, reason: "protected-content" });
  expect(transactions).toBe(0);
  expect(Y.encodeStateAsUpdate(doc)).toEqual(bytes);
});

test("an opaque inline atom protects its position and its neighboring text stays editable", () => {
  const doc = load("unknownInline");
  const y = element(body(doc), 0);
  const atom = element(y, 1);
  const opaque = encodeSubtree(atom);
  const model = bindDocument(body(doc));
  const block = model.project().blocks[0].ref;
  const before = Y.encodeStateAsUpdate(doc);
  const range = textRange(block, 3, 6);
  expect(apply(model, { type: "replaceText", range, text: "paste" })).toEqual({ ok: false, reason: "protected-content" });
  expect(apply(model, { type: "toggleMark", range, mark: "bold" })).toEqual({ ok: false, reason: "protected-content" });
  expect(apply(model, { type: "splitBlock", block, offset: 2 })).toEqual({ ok: false, reason: "protected-content" });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  expect(apply(model, { type: "replaceText", range: textRange(block, 4), text: "!" })).toMatchObject({ ok: true });
  expect(apply(model, { type: "toggleMark", range: textRange(block, 6, 11), mark: "italic" })).toMatchObject({ ok: true });
  expect(text(model.project().blocks[0])).toBe("left!\ufffcright");
  expect(y.get(1)).toBe(atom);
  expect(encodeSubtree(atom)).toEqual(opaque);
});

test.each(["unknownAttribute", "unknownMark"] as const)("%s refuses edits even on apparently plain text in the protected shared type", (fixture) => {
  const doc = load(fixture);
  const model = bindDocument(body(doc));
  const block = model.project().blocks[1].ref;
  const before = Y.encodeStateAsUpdate(doc);
  expect(apply(model, { type: "replaceText", range: textRange(block, 6, 7), text: "x" })).toEqual({ ok: false, reason: "protected-content" });
  expect(apply(model, { type: "replaceText", range: textRange(block, 0), text: "x" })).toEqual({ ok: false, reason: "protected-content" });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
});

test("several attributes of a block are written in one transaction, or none of them", () => {
  const doc = new Y.Doc();
  const [list, item, line] = ["taskList", "taskItem", "paragraph"].map((name) => new Y.XmlElement(name));
  item.setAttribute("checked", false as unknown as string);
  item.setAttribute("repeat", "1w");
  item.insert(0, [line]);
  list.insert(0, [item]);
  body(doc).insert(0, [list]);
  const model = bindDocument(body(doc));
  const block = children(model.project().blocks[0])[0].ref;
  let transactions = 0;
  doc.on("afterTransaction", () => transactions++);
  const check = (value: boolean, repeatAt: string | number | null) =>
    apply(model, { type: "setBlockAttribute", block, key: "checked", value, also: { repeatAt } });
  expect(check(true, "2026-11-18")).toMatchObject({ ok: true });
  expect(item.getAttributes()).toEqual({ checked: true, repeat: "1w", repeatAt: "2026-11-18" });
  expect(check(false, null)).toMatchObject({ ok: true });
  expect(item.getAttributes()).toEqual({ checked: false, repeat: "1w" });
  expect(transactions).toBe(2);
  expect(check(true, 5)).toEqual({ ok: false, reason: "invalid-attribute" });
  expect(item.getAttributes()).toEqual({ checked: false, repeat: "1w" });
  expect(check(false, null)).toMatchObject({ ok: true });
  expect(transactions).toBe(2);
});

test("split, join, and type changes preserve known formatting and stay between neighboring blocks", () => {
  const doc = load("unknownBlock");
  const model = bindDocument(body(doc));
  const original = model.project().blocks[0];
  const opaque = body(doc).get(1);
  const originalY = element(body(doc), 0);
  expect(apply(model, { type: "setBlockAttribute", block: original.ref, key: "blockId", value: "kept" })).toMatchObject({ ok: true });
  expect(apply(model, { type: "toggleMark", range: textRange(original.ref, 0, 6), mark: "highlight", attrs: { color: "red" } })).toMatchObject({ ok: true });
  // The longer half keeps the element, so a split after "befo" leaves it in the first paragraph.
  expect(apply(model, { type: "splitBlock", block: original.ref, offset: 4 })).toMatchObject({ ok: true });
  let blocks = model.project().blocks;
  expect(blocks.map(text)).toEqual(["befo", "re", "", "after"]);
  expect(body(doc).get(0)).toBe(originalY);
  expect(apply(model, { type: "joinBlocks", block: blocks[0].ref, next: blocks[1].ref })).toMatchObject({ ok: true });
  expect(apply(model, { type: "setBlockType", block: original.ref, blockType: "heading", level: 2 })).toMatchObject({ ok: true });
  blocks = model.project().blocks;
  expect(blocks[0]).toMatchObject({
    name: "heading",
    attrs: { level: 2, blockId: "kept" },
    inline: [{ text: "before", marks: [{ type: "highlight", attrs: { color: "red" } }] }],
  });
  expect(body(doc).get(1)).toBe(opaque);
});

test("a split nearer the start keeps the element, its attributes and its marks in the right half", () => {
  const doc = load("unknownBlock");
  const model = bindDocument(body(doc));
  const original = model.project().blocks[0];
  const originalY = element(body(doc), 0);
  expect(apply(model, { type: "setBlockAttribute", block: original.ref, key: "blockId", value: "kept" })).toMatchObject({ ok: true });
  expect(apply(model, { type: "toggleMark", range: textRange(original.ref, 0, 6), mark: "highlight", attrs: { color: "red" } })).toMatchObject({ ok: true });
  expect(apply(model, { type: "splitBlock", block: original.ref, offset: 2 })).toMatchObject({ ok: true });
  const blocks = model.project().blocks;
  expect(blocks.map(text)).toEqual(["be", "fore", "", "after"]);
  expect(body(doc).get(1)).toBe(originalY);
  expect(blocks[1]).toMatchObject({ attrs: { blockId: "kept" }, inline: [{ text: "fore", marks: [{ type: "highlight", attrs: { color: "red" } }] }] });
  expect(blocks[0]).toMatchObject({ inline: [{ text: "be", marks: [{ type: "highlight", attrs: { color: "red" } }] }] });
});

test("insert and delete a hard break while retaining the left text item", () => {
  const doc = load("interop");
  const model = bindDocument(body(doc));
  const block = model.project().blocks[0].ref;
  const y = element(body(doc), 0);
  const left = textType(y);
  expect(apply(model, { type: "insertHardBreak", block, offset: 6 })).toMatchObject({ ok: true });
  expect(model.project().blocks[0]).toMatchObject({ inline: [{ text: "alpha " }, { kind: "hard-break" }, { text: "bravo" }] });
  expect(apply(model, { type: "replaceText", range: textRange(block, 6, 7), text: "" })).toMatchObject({ ok: true });
  expect(text(model.project().blocks[0])).toBe("alpha bravo");
  expect(y.toArray()).toEqual([left]);
});

test("lists indent and lift clean items with attrs intact and unrelated blocks untouched", () => {
  const doc = load("supported");
  const model = bindDocument(body(doc));
  const bullet = model.project().blocks[2];
  const items = children(bullet);
  const y = element(body(doc), 2);
  const firstItem = y.get(0);
  expect(apply(model, { type: "setBlockAttribute", block: items[1].ref, key: "blockId", value: "item-id" })).toMatchObject({ ok: true });
  expect(apply(model, { type: "indentListItem", block: items[1].ref })).toMatchObject({ ok: true });
  let [first] = children(model.project().blocks[2]);
  let nested = children(children(first)[1])[0];
  expect(nested).toMatchObject({ name: "listItem", attrs: { blockId: "item-id" } });
  expect(apply(model, { type: "outdentListItem", block: nested.ref })).toMatchObject({ ok: true });
  [first, nested] = children(model.project().blocks[2]);
  expect(text(children(nested)[0])).toBe("Second bullet");
  expect(apply(model, { type: "outdentListItem", block: nested.ref })).toMatchObject({ ok: true });
  expect(text(model.project().blocks[3])).toBe("Second bullet");
  expect(body(doc).get(2)).toBe(y);
  expect(y.get(0)).toBe(firstItem);
});

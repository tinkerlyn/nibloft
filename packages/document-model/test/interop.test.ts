import { Schema } from "@tiptap/pm/model";
import { initProseMirrorDoc, prosemirrorToYXmlFragment, relativePositionToAbsolutePosition } from "@tiptap/y-tiptap";
import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, type DocumentBinding, type EditIntent } from "../src/index";
import { documentSchema } from "../src/schema";
import { decodePosition, markKey } from "../src/wire";
import { body, bytes, element, encodeSubtree, load, textType, webPassage } from "./fixtures";

const apply = (model: DocumentBinding, intent: EditIntent) => model.apply(intent, model.project().revision);
const insert = (model: DocumentBinding, block: string, offset: number, text: string) =>
  apply(model, { type: "replaceText", range: { from: { block, offset }, to: { block, offset } }, text });

test("native and web updates converge in both merge orders, including delete-only updates", () => {
  const native = load("interop");
  native.clientID = 617;
  const base = Y.encodeStateVector(native);
  const model = bindDocument(body(native));
  const block = model.project().blocks[0].ref;
  expect(insert(model, block, 8, "📝")).toMatchObject({ ok: true });
  const nativeUpdate = Y.encodeStateAsUpdate(native, base);
  const webPeer = load("interop");
  Y.applyUpdate(webPeer, bytes("webInsert"));
  Y.applyUpdate(webPeer, nativeUpdate);
  Y.applyUpdate(native, bytes("webInsert"));
  expect(Y.encodeStateVector(native)).toEqual(Y.encodeStateVector(webPeer));
  expect(Y.encodeStateAsUpdate(native)).toEqual(Y.encodeStateAsUpdate(webPeer));
  expect(model.project().blocks).toEqual(bindDocument(body(webPeer)).project().blocks);
  expect(textType(element(body(webPeer), 0)).toDelta()).toEqual([{ insert: "WEB alpha br📝avo" }]);

  const deletion = bytes("webDelete");
  expect(Y.decodeUpdate(deletion).structs).toHaveLength(0);
  const vector = Y.encodeStateVector(native);
  const revision = model.project().revision;
  Y.applyUpdate(native, deletion);
  Y.applyUpdate(webPeer, deletion);
  expect(model.project().revision).toBe(revision + 1);
  expect(Y.encodeStateVector(native)).toEqual(vector);
  expect(Y.encodeStateAsUpdate(native)).toEqual(Y.encodeStateAsUpdate(webPeer));
  expect(textType(element(body(native), 0)).toDelta()).toEqual([{ insert: "alpha br📝avo" }]);
});

test("web-authored comment anchors survive edits before, inside and after next to a real opaque block", () => {
  const doc = load("interop");
  const model = bindDocument(body(doc));
  const block = model.project().blocks[0].ref;
  const table = element(body(doc), 1);
  const tableBytes = encodeSubtree(table);
  const { anchor, quote } = webPassage!;
  const expected = (from: number, to: number) => ({ source: "relative", range: { from: { block, offset: from }, to: { block, offset: to } } });
  expect(model.resolveAnchor(anchor, quote)).toEqual(expected(6, 11));
  expect(model.createAnchor(expected(6, 11).range)).toEqual(webPassage);
  expect(insert(model, block, 6, "[")).toMatchObject({ ok: true });
  expect(model.resolveAnchor(anchor)).toEqual(expected(7, 12));
  expect(insert(model, block, 9, "•")).toMatchObject({ ok: true });
  expect(model.resolveAnchor(anchor)).toEqual(expected(7, 13));
  expect(insert(model, block, 13, "]")).toMatchObject({ ok: true });
  expect(model.resolveAnchor(anchor)).toEqual(expected(7, 13));
  expect(body(doc).get(1)).toBe(table);
  expect(encodeSubtree(table)).toEqual(tableBytes);
});

test("native names and IDs for text anchors resolve through the stock web position helper", () => {
  // Use the supported schema with an empty state and no opaque nodes on this peer.
  const source = new Y.Doc();
  const paragraph = documentSchema.node("paragraph", null, documentSchema.text("alpha bravo"));
  prosemirrorToYXmlFragment(documentSchema.node("doc", null, [paragraph]), body(source));
  const binding = bindDocument(body(source));
  const block = binding.project().blocks[0].ref;
  const pass = binding.createAnchor({ from: { block, offset: 6 }, to: { block, offset: 11 } })!;
  const web = initProseMirrorDoc(body(source), documentSchema);
  expect(relativePositionToAbsolutePosition(source, body(source), decodePosition(pass.anchor.start)!, web.mapping)).toBe(7);
  expect(relativePositionToAbsolutePosition(source, body(source), decodePosition(pass.anchor.end)!, web.mapping)).toBe(12);
});

test("a moved passage uses the quote only when there is one visible match", () => {
  const doc = load("interop");
  const binding = bindDocument(body(doc));
  const block = binding.project().blocks[0].ref;
  const { anchor, quote } = webPassage!;
  expect(apply(binding, { type: "setBlockType", block, blockType: "heading", level: 2 })).toMatchObject({ ok: true });
  const moved = binding.project().blocks[0].ref;
  expect(binding.resolveAnchor(anchor)).toBeNull();
  expect(binding.resolveAnchor(anchor, quote)).toEqual({ source: "quote", range: { from: { block: moved, offset: 6 }, to: { block: moved, offset: 11 } } });
  expect(insert(binding, moved, 0, "bravo ")).toMatchObject({ ok: true });
  expect(binding.resolveAnchor(anchor, quote)).toBeNull();
});

test("the hash codec agrees with y-tiptap for overlapping same-type marks", () => {
  // The actual web marks self-exclude. Exercise the wire format with a schema that permits self-overlap.
  const schema = new Schema({
    nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} },
    marks: { futureMark: { excludes: "", attrs: { color: {} } } },
  });
  const marks = [schema.mark("futureMark", { color: "red" }), schema.mark("futureMark", { color: "blue" })];
  const doc = new Y.Doc();
  const paragraph = schema.node("paragraph", null, schema.text("overlap", marks));
  prosemirrorToYXmlFragment(schema.node("doc", null, paragraph), body(doc));
  const raw = textType(element(body(doc), 0)).toDelta()[0].attributes;
  expect(Object.keys(raw)).toHaveLength(2);
  expect(raw).toEqual(Object.fromEntries(marks.map((mark) => [markKey(mark), mark.attrs])));
  const before = Y.encodeStateAsUpdate(doc);
  expect(bindDocument(body(doc)).project().blocks[0]).toMatchObject({ inline: [{ text: "overlap", protected: "unknown-mark" }] });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
});

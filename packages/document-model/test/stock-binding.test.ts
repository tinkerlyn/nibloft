import { Transform } from "@tiptap/pm/transform";
import { initProseMirrorDoc, updateYFragment, yXmlFragmentToProseMirrorRootNode } from "@tiptap/y-tiptap";
import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument } from "../src/index";
import { documentSchema } from "../src/schema";
import { body, element, encodeSubtree, load } from "./fixtures";

test.fails("stock binding fails the lossless-open invariant on a real y-tiptap update", () => {
  const doc = load("unknownBlock");
  const before = Y.encodeStateAsUpdate(doc);
  initProseMirrorDoc(body(doc), documentSchema);
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
});

test("stock init and the RootNode converter delete the unknown node and emit that deletion", () => {
  for (const convert of [initProseMirrorDoc, yXmlFragmentToProseMirrorRootNode]) {
    const doc = load("unknownBlock");
    const emitted: Uint8Array[] = [];
    doc.on("update", (update) => emitted.push(update));
    const vector = Y.encodeStateVector(doc);
    convert(body(doc), documentSchema);
    expect(
      body(doc)
        .toArray()
        .map((node) => (node as Y.XmlElement).nodeName),
    ).toEqual(["paragraph", "paragraph"]);
    expect(emitted).toHaveLength(1);
    expect(Y.decodeUpdate(emitted[0]).ds.clients.size).toBeGreaterThan(0);
    expect(Y.encodeStateVector(doc)).toEqual(vector);
  }
});

test("the guarded model leaves the same node in place with its identity and update bytes intact", () => {
  const doc = load("unknownBlock");
  const unknown = element(body(doc), 1);
  const bytes = encodeSubtree(unknown);
  const before = Y.encodeStateAsUpdate(doc);
  const model = bindDocument(doc.getXmlFragment("default"));
  expect(model.project().blocks[1]).toMatchObject({ kind: "opaque-block", name: "futureBlock" });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  expect(element(body(doc), 1)).toBe(unknown);
  expect(encodeSubtree(unknown)).toEqual(bytes);
});

test("stock read deletes a text type with unknown marks and removes unknown inline XML", () => {
  const unknownMark = load("unknownMark");
  const middle = element(body(unknownMark), 1);
  initProseMirrorDoc(body(unknownMark), documentSchema);
  expect(middle.length).toBe(0);
  const inline = load("unknownInline");
  initProseMirrorDoc(body(inline), documentSchema);
  expect(
    element(body(inline), 0)
      .toArray()
      .every((part) => part instanceof Y.XmlText),
  ).toBe(true);
});

test("stock read discards an unknown attribute from its model and reconciliation can then remove it from Yjs", () => {
  const doc = load("unknownAttribute");
  const fragment = body(doc);
  const { doc: opened, meta } = initProseMirrorDoc(fragment, documentSchema);
  expect(opened.child(1).attrs).not.toHaveProperty("futureData");
  expect(element(fragment, 1).getAttribute("futureData")).toEqual({ version: 5 });
  expect(opened.firstChild).not.toBeNull();
  const next = new Transform(opened).setNodeAttribute(opened.firstChild!.nodeSize, "textAlign", "center").doc;
  updateYFragment(doc, fragment, next, meta);
  expect(element(fragment, 1).getAttribute("futureData")).toBeUndefined();
});

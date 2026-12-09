import { type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { liftListItem } from "@tiptap/pm/schema-list";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { type DocumentBinding, type EditIntent } from "../../../packages/document-model/src/index";
import { apply, bindDocument, blocksInOrder, clone, enter, normalizedWire, schema, serialized, webDoc, webPeer, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const p = (text: string) => schema.node("paragraph", null, schema.text(text));
const doc = (...blocks: ProseMirrorNode[]) => schema.node("doc", null, blocks);
const li = (...blocks: ProseMirrorNode[]) => schema.node("listItem", null, blocks);
const ul = (...items: ProseMirrorNode[]) => schema.node("bulletList", null, items);
const frag = (d: Y.Doc) => d.getXmlFragment("default");

function position(doc: ProseMirrorNode, text: string) {
  let found = -1;
  doc.descendants((node, at) => {
    if (node.isTextblock && node.textContent === text && found === -1) found = at + 1;
  });
  if (found < 0) throw new Error("Missing text block " + text);
  return found;
}

function yText(parent: Y.XmlFragment, text: string): Y.XmlText | undefined {
  for (const child of parent.toArray()) {
    if (
      child instanceof Y.XmlText &&
      child
        .toDelta()
        .map(({ insert }: { insert: string }) => insert)
        .join("") === text
    )
      return child;
    if (child instanceof Y.XmlElement) {
      const match = yText(child, text);
      if (match) return match;
    }
  }
}

function refOf(model: DocumentBinding, text: string) {
  return blocksInOrder(model.project().blocks).find(
    (block) => block.kind === "text-block" && block.inline.map((part) => (part.kind === "text" ? part.text : "")).join("") === text,
  )!.ref;
}

function itemRef(model: DocumentBinding, text: string) {
  const block = refOf(model, text);
  return blocksInOrder(model.project().blocks).find((item) => item.kind === "block" && item.name === "listItem" && item.children[0]?.ref === block)!.ref;
}

function lift(view: FakeView, text: string) {
  const state = EditorState.create({ doc: view.state.doc, selection: TextSelection.create(view.state.doc, position(view.state.doc, text)) });
  expect(liftListItem(schema.nodes.listItem)(state, (tr) => view.dispatch(tr))).toBe(true);
}

function textBlocks(doc: ProseMirrorNode) {
  const blocks: string[] = [];
  doc.descendants((node) => {
    if (node.isTextblock) blocks.push(node.textContent);
  });
  return blocks;
}

function compareConcurrent(
  base: Y.Doc,
  intent: (binding: DocumentBinding) => EditIntent,
  webEdit: (view: FakeView) => void,
  edited: string,
  expected: string[],
) {
  for (const otherId of [5, 90]) {
    const vector = Y.encodeStateVector(base);
    let expectedWire: unknown;
    for (const actor of ["web", "native"] as const) {
      const local = clone(base, 20);
      const oldText = yText(frag(local), edited)!;
      const oldBlock = oldText.parent;
      const anchor = Y.createRelativePositionFromTypeIndex(oldText, 1, -1);
      const remote = clone(base, otherId);
      const remoteView = webPeer(remote);
      const at = position(remoteView.state.doc, edited) + edited.length;
      remoteView.dispatch(remoteView.state.tr.insertText("ZZ", at));
      remoteView.destroy();
      if (actor === "web") {
        const view = webPeer(local);
        webEdit(view);
        view.destroy();
      } else {
        const binding = bindDocument(frag(local));
        expect(apply(binding, intent(binding))).toMatchObject({ ok: true });
        binding.destroy();
      }
      expect(yText(frag(local), edited)).toBe(oldText);
      expect(oldText.parent).toBe(oldBlock);
      const localUpdate = Y.encodeStateAsUpdate(local, vector);
      const remoteUpdate = Y.encodeStateAsUpdate(remote, vector);
      let mergedBytes: Uint8Array | undefined;
      for (const order of [
        [localUpdate, remoteUpdate],
        [remoteUpdate, localUpdate],
      ]) {
        const merged = clone(base, 100);
        for (const update of order) Y.applyUpdate(merged, update);
        expect(textBlocks(webDoc(merged))).toEqual(expected);
        const point = Y.createAbsolutePositionFromRelativePosition(anchor, merged);
        expect(point?.type).toBe(yText(frag(merged), edited + "ZZ"));
        expect(point?.index).toBe(1);
        const bytes = Y.encodeStateAsUpdate(merged);
        if (mergedBytes) expect(bytes).toEqual(mergedBytes);
        else mergedBytes = bytes;
        const wire = normalizedWire(frag(merged));
        if (actor === "native") expect(wire).toEqual(expectedWire);
        else expectedWire = wire;
        merged.destroy();
      }
      Y.applyUpdate(local, remoteUpdate);
      Y.applyUpdate(remote, localUpdate);
      expect(Y.encodeStateAsUpdate(local)).toEqual(Y.encodeStateAsUpdate(remote));
      expect(textBlocks(webDoc(local))).toEqual(expected);
      local.destroy();
      remote.destroy();
    }
  }
}

test.each([3, 6])("Enter with a nested list preserves its concurrent typing at offset %i", (offset) => {
  const base = serialized(doc(ul(li(p("parent"), ul(li(p("child")))))), 10);
  compareConcurrent(
    base,
    (m) => ({ type: "splitBlock", block: refOf(m, "parent"), offset }),
    (v) => v.dispatch(enter(v.state, position(v.state.doc, "parent") + offset)!),
    "child",
    ["parent".slice(0, offset), "parent".slice(offset), "childZZ"],
  );
});

test.each(["outdentListItem", "backspaceAtBlockStart"] as const)("%s keeps the larger trailing list and its concurrent typing", (type) => {
  const base = serialized(doc(ul(...["a", "b", "c", "d", "e"].map((text) => li(p(text))))), 10);
  compareConcurrent(
    base,
    (m) => ({ type, block: type === "outdentListItem" ? itemRef(m, "b") : refOf(m, "b") }),
    (v) => lift(v, "b"),
    "e",
    ["a", "b", "c", "d", "eZZ"],
  );
});

test.each([
  { name: "paragraph", wrap: (block: ProseMirrorNode) => doc(p("first"), block), make: p, prefix: ["first"] },
  {
    name: "heading",
    wrap: (block: ProseMirrorNode) => doc(p("first"), block),
    make: (text: string) => schema.node("heading", { level: 2 }, schema.text(text)),
    prefix: ["first"],
  },
  { name: "quoted paragraph", wrap: (block: ProseMirrorNode) => doc(schema.node("blockquote", null, [block])), make: p, prefix: [] },
  { name: "list paragraph", wrap: (block: ProseMirrorNode) => doc(ul(li(block))), make: p, prefix: [] },
  { name: "ordered list paragraph", wrap: (block: ProseMirrorNode) => doc(schema.node("orderedList", { start: 5 }, [li(block)])), make: p, prefix: [] },
  {
    name: "task paragraph",
    wrap: (block: ProseMirrorNode) => doc(schema.node("taskList", null, [schema.node("taskItem", null, [block])])),
    make: p,
    prefix: [],
  },
])("Enter at offset zero keeps the original $name and concurrent typing with it", ({ wrap, make, prefix }) => {
  const base = serialized(wrap(make("second")), 10);
  compareConcurrent(
    base,
    (m) => ({ type: "splitBlock", block: refOf(m, "second"), offset: 0 }),
    (v) => v.dispatch(enter(v.state, position(v.state.doc, "second"))!),
    "second",
    [...prefix, "", "secondZZ"],
  );
});

test("Enter at offset zero keeps the text even between two mapped web siblings", () => {
  const base = serialized(doc(p("before"), p("target"), p("after")), 10);
  const web = clone(base, 20);
  const native = clone(base, 21);
  const oldText = yText(frag(native), "target")!;
  const oldBlock = oldText.parent;
  const anchor = Y.createRelativePositionFromTypeIndex(oldText, 1, -1);
  const view = webPeer(web);
  const model = bindDocument(frag(native));
  view.dispatch(enter(view.state, position(view.state.doc, "target"))!);
  expect(apply(model, { type: "splitBlock", block: refOf(model, "target"), offset: 0 })).toMatchObject({ ok: true });
  expect(normalizedWire(frag(native))).toEqual(normalizedWire(frag(web)));
  expect(yText(frag(native), "target")).toBe(oldText);
  expect(oldText.parent).toBe(oldBlock);
  const resolved = Y.createAbsolutePositionFromRelativePosition(anchor, native);
  expect(resolved?.type).toBe(oldText);
  expect(resolved?.index).toBe(1);
  view.destroy();
  model.destroy();
  web.destroy();
  native.destroy();
  base.destroy();
});

test("Enter preserves trailing prose identity when the web retains the right item", () => {
  const base = serialized(doc(ul(li(p("prefix"), p("parent"), p("tail one"), p("tail two")))), 10);
  compareConcurrent(
    base,
    (m) => ({ type: "splitBlock", block: refOf(m, "parent"), offset: 3 }),
    (v) => v.dispatch(enter(v.state, position(v.state.doc, "parent") + 3)!),
    "tail two",
    ["prefix", "par", "ent", "tail one", "tail twoZZ"],
  );
});

test("Enter keeps the left item when two surrounding items anchor the web's update", () => {
  const base = serialized(doc(ul(li(p("before")), li(p("prefix"), p("parent"), ul(li(p("child")))), li(p("after")))), 10);
  compareConcurrent(
    base,
    (m) => ({ type: "splitBlock", block: refOf(m, "parent"), offset: 3 }),
    (v) => v.dispatch(enter(v.state, position(v.state.doc, "parent") + 3)!),
    "prefix",
    ["before", "prefixZZ", "par", "ent", "child", "after"],
  );
});

test("outdent keeps the left list when two surrounding blocks anchor the web's update", () => {
  const base = serialized(doc(p("before"), ul(...["a", "b", "c", "d", "e"].map((text) => li(p(text)))), p("after")), 10);
  compareConcurrent(
    base,
    (m) => ({ type: "outdentListItem", block: itemRef(m, "b") }),
    (v) => lift(v, "b"),
    "a",
    ["before", "aZZ", "b", "c", "d", "e", "after"],
  );
});

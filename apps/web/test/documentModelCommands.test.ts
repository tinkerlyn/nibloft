import { getExtensionField, type Editor } from "@tiptap/core";
import { type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { liftListItem, sinkListItem } from "@tiptap/pm/schema-list";
import { TextSelection } from "@tiptap/pm/state";
import { relativePositionToAbsolutePosition } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { selectionAnchor } from "../src/comments/highlights";
import { EditTracking } from "../src/editor/blockAttrs";
import { DOCUMENT_EDIT_ORIGIN, DOCUMENT_METADATA_ORIGIN, type EditIntent } from "../../../packages/document-model/src/index";
import { decodePosition } from "../../../packages/document-model/src/wire";
import {
  apply,
  bindDocument,
  blocksInOrder,
  clone,
  enter,
  normalizedWire,
  range,
  schema,
  serialized,
  webDoc,
  webPeer,
  wire,
  ySyncPluginKey,
} from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const p = (text = "", attrs?: Record<string, unknown>) => schema.node("paragraph", attrs, text ? schema.text(text) : undefined);
const doc = (...blocks: ProseMirrorNode[]) => schema.node("doc", null, blocks);
const li = (...blocks: ProseMirrorNode[]) => schema.node("listItem", null, blocks);
const ul = (...items: ProseMirrorNode[]) => schema.node("bulletList", null, items);
const fragment = (doc: Y.Doc) => doc.getXmlFragment("default");
const prose = (model: ReturnType<typeof bindDocument>) => blocksInOrder(model.project().blocks).filter((block) => block.kind === "text-block");

test.each([0, 3, 10])("Enter uses actual TipTap heading split attributes at offset %i", (offset) => {
  const heading = schema.node("heading", { level: 2, blockId: "id", color: "red", textAlign: "right", editedAt: 123 }, schema.text("heading123"));
  const native = serialized(doc(heading), 41);
  const web = clone(native, 42);
  const view = webPeer(web);
  const model = bindDocument(fragment(native));
  expect(apply(model, { type: "splitBlock", block: model.project().blocks[0].ref, offset })).toMatchObject({ ok: true });
  view.dispatch(enter(view.state, offset + 1)!);
  expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
  view.destroy();
});

test.each([0, 3, 7])("Enter splits a repeating task with the web's item and paragraph attrs at offset %i", (offset) => {
  const item = schema.node("taskItem", { checked: true, repeat: "daily", repeatAt: "2026-03-08", blockId: "task-id", color: "green" }, [
    p("one two", { color: "red", textAlign: "center", blockId: "line-id" }),
  ]);
  const native = serialized(doc(schema.node("taskList", null, [item])), 51);
  const web = clone(native, 52);
  const view = webPeer(web);
  const model = bindDocument(fragment(native));
  expect(apply(model, { type: "splitBlock", block: prose(model)[0].ref, offset })).toMatchObject({ ok: true });
  view.dispatch(enter(view.state, offset + 3)!);
  expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
  view.destroy();
});

test.each([
  { name: "top-level", body: ul(li(p("prefix")), li(p())) },
  { name: "nested", body: ul(li(p("prefix"), ul(li(p("a")), li(p())))) },
])("Enter on an empty $name item exits or lifts it as the web does", ({ body }) => {
  const native = serialized(doc(body), 61);
  const web = clone(native, 62);
  const view = webPeer(web);
  const model = bindDocument(fragment(native));
  let position = -1;
  view.state.doc.descendants((node, pos) => {
    if (node.isTextblock && !node.content.size) position = pos + 1;
  });
  expect(position).toBeGreaterThan(0);
  expect(apply(model, { type: "splitBlock", block: prose(model).at(-1)!.ref, offset: 0 })).toMatchObject({ ok: true });
  view.dispatch(enter(view.state, position)!);
  expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
  view.destroy();
});

test("inserting an ordered list matches the real web serializer including default attrs", () => {
  const native = serialized(doc(p("left"), p("right")), 71);
  const web = clone(native, 72);
  const view = webPeer(web);
  const model = bindDocument(fragment(native));
  const result = apply(model, { type: "insertBlock", before: model.project().blocks[1].ref, blockType: "orderedList", attrs: { start: 5 } });
  expect(result).toMatchObject({ ok: true, inserted: expect.arrayContaining([expect.any(String)]), selection: expect.any(Object) });
  view.dispatch(view.state.tr.insert(view.state.doc.firstChild!.nodeSize, schema.nodes.orderedList.createAndFill({ start: 5 })!));
  expect(wire(fragment(native))).toEqual(wire(fragment(web)));
  view.destroy();
});

test("outdent preserves the web reading order when the holder has trailing prose", () => {
  const native = serialized(doc(ul(li(p("parent"), ul(li(p("a")), li(p("b"))), p("after-list")))), 81);
  const web = clone(native, 82);
  const view = webPeer(web);
  const model = bindDocument(fragment(native));
  const items = blocksInOrder(model.project().blocks).filter((block) => block.name === "listItem");
  expect(apply(model, { type: "outdentListItem", block: items[2].ref })).toMatchObject({ ok: true });
  let pos = 0;
  view.state.doc.descendants((node, at) => {
    if (node.isText && node.text === "b") pos = at;
  });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  expect(liftListItem(schema.nodes.listItem)(view.state, (tr) => view.dispatch(tr))).toBe(true);
  expect(wire(fragment(native))).toEqual(wire(fragment(web)));
  view.destroy();
});

test("edit tracking writes the web attrs, applies its quiet period, and has a separate undo origin", () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  const user = { id: "staff", name: "Staff" };
  const tracked = EditTracking.configure({ user });
  const plugins = getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options })!();
  const native = serialized(doc(p("alpha bravo"), p("other")), 91);
  const web = clone(native, 92);
  const view = webPeer(web, plugins);
  const model = bindDocument(fragment(native), { user, now: Date.now });
  const origins: unknown[] = [];
  native.on("update", (_update, origin) => origins.push(origin));
  try {
    const edits: { now: number; native: (block: string) => EditIntent; web: () => void }[] = [
      {
        now: 100_000,
        native: (block) => ({ type: "replaceText", range: range(block, 0), text: "A" }),
        web: () => view.dispatch(view.state.tr.insertText("A", 1)),
      },
      {
        now: 130_000,
        native: (block) => ({ type: "toggleMark", range: range(block, 1, 4), mark: "bold" }),
        web: () => view.dispatch(view.state.tr.addMark(2, 5, schema.mark("bold"))),
      },
      {
        now: 160_000,
        native: (block) => ({ type: "setBlockAttribute", block, key: "textAlign", value: "center" }),
        web: () => view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { ...view.state.doc.firstChild!.attrs, textAlign: "center" })),
      },
      { now: 240_000, native: (block) => ({ type: "splitBlock", block, offset: 6 }), web: () => view.dispatch(enter(view.state, 7)!) },
    ];
    for (const edit of edits) {
      vi.setSystemTime(edit.now);
      expect(apply(model, edit.native(prose(model)[0].ref))).toMatchObject({ ok: true });
      edit.web();
      vi.runOnlyPendingTimers();
      expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
    }
    expect(origins).toEqual([
      DOCUMENT_EDIT_ORIGIN,
      DOCUMENT_METADATA_ORIGIN,
      DOCUMENT_EDIT_ORIGIN,
      DOCUMENT_EDIT_ORIGIN,
      DOCUMENT_METADATA_ORIGIN,
      DOCUMENT_EDIT_ORIGIN,
      DOCUMENT_METADATA_ORIGIN,
    ]);
  } finally {
    view.destroy();
    vi.useRealTimers();
    vi.stubGlobal("window", undefined);
  }
});

test.each([
  ["insert before", (ref: string): EditIntent => ({ type: "replaceText", range: range(ref, 0), text: "XX" })],
  ["insert inside", (ref: string): EditIntent => ({ type: "replaceText", range: range(ref, 8), text: "I" })],
  ["hard break", (ref: string): EditIntent => ({ type: "insertHardBreak", block: ref, offset: 2 })],
  ["split after", (ref: string): EditIntent => ({ type: "splitBlock", block: ref, offset: 13 })],
  ["split before", (ref: string): EditIntent => ({ type: "splitBlock", block: ref, offset: 2 })],
  ["rename", (ref: string): EditIntent => ({ type: "setBlockType", block: ref, blockType: "heading", level: 1 })],
] as const)("anchor resolution matches the receiving web client after %s", (_label, edit) => {
  const native = serialized(doc(p("alpha bravo charlie"), p("tail")), 101);
  const web = clone(native, 102);
  const view = webPeer(web);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 7, 12)));
  const { anchor } = selectionAnchor({ state: view.state } as Editor)!;
  const model = bindDocument(fragment(native));
  const vector = Y.encodeStateVector(native);
  expect(apply(model, edit(prose(model)[0].ref))).toMatchObject({ ok: true });
  Y.applyUpdate(web, Y.encodeStateAsUpdate(native, vector));
  const mapping = ySyncPluginKey.getState(view.state)!.binding.mapping;
  const start = relativePositionToAbsolutePosition(web, fragment(web), decodePosition(anchor.start)!, mapping);
  const end = relativePositionToAbsolutePosition(web, fragment(web), decodePosition(anchor.end)!, mapping);
  const resolved = model.resolveAnchor(anchor);
  const headless =
    resolved &&
    prose(model)
      .find((block) => block.ref === resolved.range.from.block)!
      .inline.map((part) => (part.kind === "text" ? part.text : "\ufffc"))
      .join("")
      .slice(resolved.range.from.offset, resolved.range.to.offset);
  const onWeb = start !== null && end !== null && end > start ? webDoc(web).textBetween(start, end) : null;
  expect(headless).toBe(onWeb);
  view.destroy();
});

test.each(["indent", "outdent"] as const)("edit tracking matches the web when list shape changes through %s", (operation) => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.setSystemTime(100_000);
  const user = { id: "staff", name: "Staff" };
  const tracked = EditTracking.configure({ user });
  const plugins = getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options })!();
  const native = serialized(doc(ul(li(p("first")), li(p("second")), li(p("third")))), 111);
  const web = clone(native, 112);
  const view = webPeer(web, plugins);
  const model = bindDocument(fragment(native), { user, now: Date.now });
  try {
    let pos = 0;
    view.state.doc.descendants((node, at) => {
      if (node.isText && node.text === "second") pos = at;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
    const items = blocksInOrder(model.project().blocks).filter((block) => block.name === "listItem");
    expect(apply(model, { type: operation === "indent" ? "indentListItem" : "outdentListItem", block: items[1].ref })).toMatchObject({ ok: true });
    const cmd = operation === "indent" ? sinkListItem : liftListItem;
    expect(cmd(schema.nodes.listItem)(view.state, (tr) => view.dispatch(tr))).toBe(true);
    vi.runOnlyPendingTimers();
    expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
  } finally {
    view.destroy();
    vi.useRealTimers();
    vi.stubGlobal("window", undefined);
  }
});

test("Enter on an empty nested task clears its repeat fields like TipTap", () => {
  const task = (body: ProseMirrorNode[], attrs?: Record<string, unknown>) => schema.node("taskItem", attrs, body);
  const tasks = (...items: ProseMirrorNode[]) => schema.node("taskList", null, items);
  const native = serialized(
    doc(
      tasks(
        task([
          p("prefix"),
          tasks(
            task([p("", { textAlign: "right" })], {
              checked: true,
              repeat: "daily",
              repeatAt: "2026-03-08",
              blockId: "empty-task",
            }),
          ),
        ]),
      ),
    ),
    121,
  );
  const web = clone(native, 122);
  const view = webPeer(web);
  const model = bindDocument(fragment(native));
  let position = -1;
  view.state.doc.descendants((node, pos) => {
    if (node.isTextblock && !node.content.size) position = pos + 1;
  });
  expect(apply(model, { type: "splitBlock", block: prose(model).at(-1)!.ref, offset: 0 })).toMatchObject({ ok: true });
  view.dispatch(enter(view.state, position)!);
  expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
  view.destroy();
});

test.each([0, 7])("heading split edit tracking matches TipTap at an edge (%i)", (offset) => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.setSystemTime(100_000);
  const user = { id: "staff", name: "Staff" };
  const tracked = EditTracking.configure({ user });
  const plugins = getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options })!();
  const native = serialized(doc(schema.node("heading", { level: 2, color: "red" }, schema.text("heading"))), 131);
  const web = clone(native, 132);
  const view = webPeer(web, plugins);
  const model = bindDocument(fragment(native), { user, now: Date.now });
  try {
    expect(apply(model, { type: "splitBlock", block: prose(model)[0].ref, offset })).toMatchObject({ ok: true });
    view.dispatch(enter(view.state, offset + 1)!);
    vi.runOnlyPendingTimers();
    expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
  } finally {
    view.destroy();
    vi.useRealTimers();
    vi.stubGlobal("window", undefined);
  }
});

test("Enter on a middle empty nested item splits its inner list within the original holder", () => {
  const native = serialized(doc(ul(li(p("parent"), ul(li(p("one")), li(p()), li(p("three")))))), 141);
  const web = clone(native, 142);
  const view = webPeer(web);
  const model = bindDocument(fragment(native));
  let position = -1;
  view.state.doc.descendants((node, pos) => {
    if (node.isTextblock && !node.content.size) position = pos + 1;
  });
  const empty = prose(model).find((block) => block.length === 0)!;
  expect(apply(model, { type: "splitBlock", block: empty.ref, offset: 0 })).toMatchObject({ ok: true });
  view.dispatch(enter(view.state, position)!);
  expect(normalizedWire(fragment(native))).toEqual(normalizedWire(fragment(web)));
  view.destroy();
});

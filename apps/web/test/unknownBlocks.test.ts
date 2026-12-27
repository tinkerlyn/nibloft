import { getSchema, type Editor } from "@tiptap/core";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import { redo, undo, ySyncPlugin, ySyncPluginKey, yUndoPlugin } from "@tiptap/y-tiptap";
import type { ClientPluginInfo, SyncedBlockInfo } from "@nibloft/shared";
import * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baseExtensions, readOnlyExtensions } from "../src/editor/extensions";
import { unsyncBlock } from "../src/editor/syncedBlock";
import { acceptAnything, keepUnknown, unknownBlocksMet, type UnknownBlock } from "../src/editor/unknownBlocks";
import { FakeView, schema } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
vi.mock("../src/lib/api", async (original) => ({ ...(await original<object>()), api: vi.fn() }));

const NOTE = "plugin_sketch__note";
const plugin = { id: "sketch", name: "Sketch", enabled: true, blocks: [{ id: "note", title: "Note", defaultData: {} }] } as unknown as ClientPluginInfo;
const withPlugin = getSchema(baseExtensions({ collaborative: true, plugins: [plugin] }));
const withStandIns = (unknown: readonly UnknownBlock[]) => {
  const made = getSchema(baseExtensions({ collaborative: true, plugins: [], unknown }));
  acceptAnything(made);
  return made;
};

type Item = string | [name: string, attrs?: Record<string, unknown>, children?: Item[]];
const element = ([name, attrs = {}, children = []]: Exclude<Item, string>): Y.XmlElement => {
  const el = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value as string);
  el.insert(
    0,
    children.map((child) => (typeof child === "string" ? new Y.XmlText(child) : element(child))),
  );
  return el;
};
const p = (text: string): Item => ["paragraph", {}, text ? [text] : []];
const add = (doc: Y.Doc, at: number, ...items: Item[]) =>
  doc.transact(
    () =>
      doc.getXmlFragment("default").insert(
        at,
        items.map((item) => element(item as Exclude<Item, string>)),
      ),
    "someone else",
  );
const page = (...items: Item[]) => {
  const doc = new Y.Doc();
  add(doc, 0, ...items);
  return doc;
};
/** What is stored, without who edited it. */
const stored = (doc: Y.Doc) => {
  const read = (node: unknown): unknown =>
    node instanceof Y.XmlElement ? [node.nodeName, node.getAttributes(), node.toArray().map(read)] : (node as Y.XmlText).toDelta();
  return doc.getXmlFragment("default").toArray().map(read);
};

const open: FakeView[] = [];
const edit = (doc: Y.Doc, using = schema, onStuck?: (stuck: boolean) => void) => {
  const plugins: Plugin[] = [keepUnknown(onStuck), ySyncPlugin(doc.getXmlFragment("default"), { onInvalidContent: () => {} }), yUndoPlugin()];
  const view = new FakeView(EditorState.create({ schema: using, plugins }));
  open.push(view);
  return view;
};
const paused = (view: FakeView) => !!ySyncPluginKey.getState(view.state)!.binding.invalidContentError;
afterEach(() => open.splice(0).forEach((view) => view.destroy()));

const RICH: Item = [
  "plugin_sketch__board",
  { data: '{"a":1}', blockId: "id", size: 3, deep: { list: [1, { x: "y" }] } },
  [p("inside"), ["plugin_sketch__leaf", { k: "v" }]],
];

describe("a block that the editor doesn't know", () => {
  it("stays in the page when it comes into an open editor, and is noted for a stand-in", () => {
    const doc = page(p("First"), p("Last"));
    const view = edit(doc);
    add(doc, 1, [NOTE, { data: '{"text":"theirs"}' }], ["plugin_sketch__inline", {}]);
    const before = stored(doc);
    expect(before[1]).toEqual([NOTE, { data: '{"text":"theirs"}' }, []]);
    expect(unknownBlocksMet()).toContainEqual({ name: NOTE, inline: false });
    // Until the editor is made again with it, nothing can be typed over the block.
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(stored(doc)).toEqual(before);
  });

  it("isn't touched by opening the page, and keeps all it holds through edits, undo and redo", () => {
    const doc = page(p("First"), RICH, ["callout", { emoji: "x" }, [p("In"), [NOTE, { data: "{}" }]]], p("Last"));
    const before = Y.encodeStateAsUpdate(doc);
    edit(doc);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    const rich = stored(doc)[1];

    const view = edit(doc, withStandIns(unknownBlocksMet()));
    expect(paused(view)).toBe(false);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    view.dispatch(view.state.tr.insertText("More ", 1));
    expect(JSON.stringify(stored(doc))).toContain("More First");
    expect(stored(doc)[1]).toEqual(rich);
    undo(view.state);
    expect(JSON.stringify(stored(doc))).not.toContain("More");
    redo(view.state);
    expect(JSON.stringify(stored(doc))).toContain("More First");
    expect(stored(doc)[1]).toEqual(rich);
    expect(JSON.stringify(stored(doc)[2])).toContain(NOTE);
  });

  it("can be moved with all it holds, and deleted", () => {
    const doc = page(p("First"), RICH, p("Last"));
    edit(doc);
    const view = edit(doc, withStandIns(unknownBlocksMet()));
    const rich = stored(doc)[1];
    const at = view.state.doc.child(0).nodeSize;
    const block = view.state.doc.child(1);
    const tr = view.state.tr.delete(at, at + block.nodeSize);
    view.dispatch(tr.insert(tr.doc.content.size, block));
    expect(stored(doc)[2]).toEqual(rich);
    view.dispatch(view.state.tr.delete(view.state.doc.content.size - block.nodeSize, view.state.doc.content.size));
    expect(JSON.stringify(stored(doc))).not.toContain("plugin_sketch");
  });

  it("is told apart within a line of text", () => {
    const doc = page(["paragraph", {}, ["Text ", ["sparkle", { k: "v" }]]]);
    edit(doc);
    expect(unknownBlocksMet()).toContainEqual({ name: "sparkle", inline: true });
    const view = edit(doc, withStandIns(unknownBlocksMet()));
    view.dispatch(view.state.tr.insertText("More ", 1));
    expect(stored(doc)).toEqual([["paragraph", {}, [[{ insert: "More Text " }], ["sparkle", { k: "v" }, []]]]]);
  });
});

describe("content that doesn't fit for another reason", () => {
  const emptied = (doc: Y.Doc) => {
    const list = doc
      .getXmlFragment("default")
      .toArray()
      .find((el) => (el as Y.XmlElement).nodeName === "bulletList") as Y.XmlElement;
    doc.transact(() => list.delete(0, list.length), "someone else");
  };
  const list: Item = ["bulletList", {}, [["listItem", {}, [p("Item")]]]];

  it("is tidied up as before: a page emptied by undo, a list left empty", () => {
    const doc = page(p("First"), list);
    const onStuck = vi.fn();
    const view = edit(doc, schema, onStuck);
    emptied(doc);
    expect(paused(view)).toBe(false);
    expect(stored(doc)).toHaveLength(1);
    const shared = doc.getXmlFragment("default");
    shared.delete(0, shared.length);
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(JSON.stringify(stored(doc))).toContain("typed");
    expect(onStuck).not.toHaveBeenCalled();
  });

  it("is tidied up beside an unknown block, but never with one in it", () => {
    const doc = page(p("First"), RICH, list);
    edit(doc);
    const standIns = withStandIns(unknownBlocksMet());
    const view = edit(doc, standIns);
    emptied(doc);
    expect(paused(view)).toBe(false);
    expect(stored(doc).map((node) => (node as unknown[])[0])).toEqual(["paragraph", "plugin_sketch__board"]);

    // Where the schema takes no block of this kind, its whole surroundings would go.
    const onStuck = vi.fn();
    const misplaced = page(p("First"), ["columns", {}, [RICH]]);
    const before = Y.encodeStateAsUpdate(misplaced);
    expect(paused(edit(misplaced, standIns, onStuck))).toBe(true);
    expect(onStuck.mock.calls).toEqual([[true]]);
    expect(Y.encodeStateAsUpdate(misplaced)).toEqual(before);
  });

  it("stops editing, and says so, while the page has formatting that the editor doesn't know", () => {
    const doc = page(p("First"), p("Last"));
    const onStuck = vi.fn();
    const view = edit(doc, schema, onStuck);
    const line = (doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    doc.transact(() => line.format(0, 2, { glow: { a: 1 } }), "someone else");
    const before = stored(doc);
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(stored(doc)).toEqual(before);
    expect(JSON.stringify(before)).toContain("glow");
    doc.transact(() => line.format(0, 2, { glow: null }), "someone else");
    expect(onStuck.mock.calls).toEqual([[true], [false]]);
    view.dispatch(view.state.tr.insertText("typed ", 1));
    expect(JSON.stringify(stored(doc))).toContain("typed First");
  });
});

it("lets a tab with the plugin and one without it edit together, without updates going back and forth", () => {
  const one = page(p("First"), p("Last"));
  const two = new Y.Doc();
  Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
  let updates = 0;
  const link = (from: Y.Doc, to: Y.Doc) =>
    from.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "link") updates++;
      Y.applyUpdate(to, update, "link");
    });
  link(one, two);
  link(two, one);
  const knows = edit(one, withPlugin);
  const doesNot = edit(two, withStandIns([{ name: NOTE, inline: false }]));
  knows.dispatch(knows.state.tr.insert(0, withPlugin.nodes[NOTE]!.create({ data: '{"n":1}' })));
  doesNot.dispatch(doesNot.state.tr.insertText("theirs ", doesNot.state.doc.content.size - 1));
  const note = knows.state.doc.firstChild!;
  knows.dispatch(knows.state.tr.setNodeMarkup(0, undefined, { ...note.attrs, data: '{"n":2}' }));
  expect(updates).toBe(3);
  expect(stored(one)).toEqual(stored(two));
  expect(stored(one)[0]).toEqual([NOTE, { data: '{"n":2}' }, []]);
  expect(doesNot.state.doc.firstChild!.attrs.data).toBe('{"n":2}');
  expect(JSON.stringify(stored(one))).toContain("theirs");
});

it("shows a published page or an older version with placeholders, not blank", () => {
  const content = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "First" }] },
      { type: NOTE, attrs: { data: "{}" } },
    ],
  };
  expect(() => schema.nodeFromJSON(content)).toThrow();
  const shown = getSchema(readOnlyExtensions(content, { plugins: [], publicToken: "token" }));
  acceptAnything(shown);
  expect(shown.nodeFromJSON(content).toJSON()).toMatchObject(content);
});

it("leaves a synced block synced rather than turn it into blocks without the unknown one", async () => {
  const { api } = await import("../src/lib/api");
  const content = { content: [{ type: "paragraph" }, { type: "plugin_never__met", attrs: { data: "{}" } }] };
  vi.mocked(api).mockResolvedValue({ block: { content } as unknown as SyncedBlockInfo });
  const node = schema.nodes.syncedBlock!.create({ sourceId: "source" });
  const editor = { state: { doc: schema.node("doc", null, [node]) }, schema } as unknown as Editor;
  await expect(unsyncBlock(editor, node, () => 0)).rejects.toThrow("synced");
});

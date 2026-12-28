import { getSchema, type Editor } from "@tiptap/core";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import { redo, undo, ySyncPlugin, ySyncPluginKey, yUndoPlugin } from "@tiptap/y-tiptap";
import type { ClientPluginInfo, SyncedBlockInfo } from "@nibloft/shared";
import * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baseExtensions, readOnly } from "../src/editor/extensions";
import { standIns } from "../src/editor/pluginSchema";
import { unsyncBlock } from "../src/editor/syncedBlock";
import { acceptAnything, keepUnknown, lookThrough, unknownBlocksMet, type UnknownBlock } from "../src/editor/unknownBlocks";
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
const TAKEN = new Set(["collaboration", "starterKit"]);
/** In place of the page's id. */
const metIn = (doc: Y.Doc) => unknownBlocksMet(doc.guid);
const edit = (doc: Y.Doc, using = schema, onStuck?: (stuck: boolean) => void) => {
  const plugins: Plugin[] = [
    keepUnknown({ page: doc.guid, onStuck, taken: TAKEN }),
    ySyncPlugin(doc.getXmlFragment("default"), { onInvalidContent: () => {} }),
    yUndoPlugin(),
  ];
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
    expect(metIn(doc)).toContainEqual({ name: NOTE, inline: false });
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

    const view = edit(doc, withStandIns(metIn(doc)));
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
    const view = edit(doc, withStandIns(metIn(doc)));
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
    expect(metIn(doc)).toContainEqual({ name: "sparkle", inline: true });
    const view = edit(doc, withStandIns(metIn(doc)));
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
    const standIns = withStandIns(metIn(doc));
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

describe("a name that already means something to the editor", () => {
  const GROUPS = ["inline", "block", "list"];
  const MARKS = ["bold", "link", "code", "italic", "strike", "underline", "textColor", "highlight"];
  const ODD = ["7", "42", "", "a b", "inline*", "(x|y)", "-x", "é", "x".repeat(101), "__proto__", "constructor", "toString", "collaboration", "starterKit"];
  const bytes = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);
  /** A page that nobody but its owner can see: what a changed schema would empty, fill or fail to show. */
  const unrelated = () => page(p("Private"), ["bulletList", {}, [["listItem", {}, [p("Item")]]]], ["callout", { emoji: "x" }, [p("In")]], p(""), p("Last"));

  it.each([...GROUPS, ...MARKS, ...ODD])("has no stand-in, and stops editing with nothing changed: %j", (name) => {
    const doc = page(p("First"), [name, { data: "{}" }, [p("inside")]], ["paragraph", {}, ["Text ", [name, { k: "v" }]]]);
    const before = bytes(doc);
    const onStuck = vi.fn();
    const view = edit(doc, schema, onStuck);
    expect(onStuck.mock.calls).toEqual([[true]]);
    expect(metIn(doc)).toEqual([]);
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(bytes(doc)).toEqual(before);
    // The page opened next, by the same tab.
    const next = unrelated();
    const own = bytes(next);
    const again = edit(next, withStandIns(standIns(metIn(next), []).unknown));
    expect(paused(again)).toBe(false);
    expect(again.state.doc.textContent).toBe("PrivateItemInLast");
    expect(bytes(next)).toEqual(own);
  });

  it("stops editing beside a block that can have a stand-in, which is still shown", () => {
    const doc = page(p("First"), RICH, ["inline", {}, [p("x")]]);
    const before = bytes(doc);
    const onStuck = vi.fn();
    edit(doc, schema, onStuck);
    expect(metIn(doc).map(({ name }) => name)).toEqual(["plugin_sketch__board", "plugin_sketch__leaf"]);
    expect(onStuck.mock.calls).toEqual([[true]]);
    const view = edit(doc, withStandIns(metIn(doc)), onStuck);
    expect(onStuck.mock.calls).toEqual([[true], [true]]);
    expect(view.state.doc.child(1).type.name).toBe("plugin_sketch__board");
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(bytes(doc)).toEqual(before);
  });

  it("makes no schema larger than any page needs", () => {
    const doc = page(p("First"), ...Array.from({ length: 101 }, (_, i): Item => [`future${i}`]));
    const onStuck = vi.fn();
    edit(doc, schema, onStuck);
    expect(onStuck.mock.calls).toEqual([[true]]);
    expect(metIn(doc)).toEqual([]);
  });

  it("is noted for the page it is in alone", () => {
    const [doc, other] = [page(p("First"), ["future"]), unrelated()];
    edit(doc);
    expect(metIn(doc)).toEqual([{ name: "future", inline: false }]);
    expect(metIn(other)).toEqual([]);
    edit(other);
    expect(metIn(doc)).toHaveLength(1);
  });

  it("would end in an editor without stand-ins if one got through, never in an error", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const name of MARKS) expect(standIns([{ name, inline: false }], [])).toEqual({ unknown: [], failed: true });
    expect(error).toHaveBeenCalledTimes(MARKS.length);
    error.mockRestore();
    const fine = [{ name: "future", inline: false }];
    expect(standIns(fine, [])).toEqual({ unknown: fine, failed: false });
    // Known by now: the plugin was installed.
    expect(standIns([{ name: NOTE, inline: false }], [plugin])).toEqual({ unknown: [], failed: false });
  });

  it("is never what an empty place is filled with, whatever the name", () => {
    // Digits come before every other name. They are refused; this is what holds without that.
    const made = withStandIns([
      { name: "7", inline: false },
      { name: "aaa", inline: false },
      { name: "8", inline: true },
    ]);
    for (const type of Object.values(made.nodes)) {
      if (type.spec.unknown) expect(type.hasRequiredAttrs()).toBe(true);
      else expect(type.contentMatch.defaultType?.name).toBe(schema.nodes[type.name]!.contentMatch.defaultType?.name);
    }
    expect(made.topNodeType.createAndFill()!.toJSON()).toEqual(schema.topNodeType.createAndFill()!.toJSON());
    const doc = unrelated();
    const before = bytes(doc);
    const view = edit(doc, made);
    expect(bytes(doc)).toEqual(before);
    view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
    expect(JSON.stringify(stored(doc))).not.toMatch(/"(7|8|aaa)"/);
  });

  it.each([NOTE, ...GROUPS, ...MARKS, ...ODD, "unknownBlock", "unknownInline"])(
    "is shown as a placeholder in a published page or an older version: %j",
    (name) => {
      const unknown = { type: name, attrs: { data: "{}" }, content: [{ type: "paragraph" }] };
      const content = {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "First", marks: [{ type: "bold" }, { type: "glow" }] }, { type: name }] },
          { type: "callout", attrs: { emoji: "x" }, content: [unknown] },
          unknown,
        ],
      };
      const shown = readOnly(content, { plugins: [], publicToken: "token" });
      const made = getSchema(shown.extensions);
      expect(Object.keys(made.nodes)).toEqual([...Object.keys(schema.nodes), "unknownBlock", "unknownInline"]);
      const doc = made.nodeFromJSON(shown.content);
      doc.check();
      expect(doc.textContent).toBe("First");
      expect(doc.firstChild!.firstChild!.marks.map((mark) => mark.type.name)).toEqual(["bold"]);
      expect(doc.firstChild!.lastChild!.type.name).toBe("unknownInline");
      for (const block of [doc.child(1).firstChild!, doc.lastChild!]) {
        expect(block.type.name).toBe("unknownBlock");
        expect(block.attrs).toMatchObject({ name, attrs: { data: "{}" }, content: [{ type: "paragraph" }] });
      }
    },
  );
});

describe("a page that is there before its editor", () => {
  const known = { schema, taken: TAKEN };

  it("is looked through, so that its first editor is made with the stand-ins it needs", () => {
    const doc = page(p("First"), RICH, ["bold"], ["starterKit"], ["paragraph", {}, ["Text ", ["sparkle"]]]);
    const before = Y.encodeStateAsUpdate(doc);
    lookThrough(doc.guid, doc, known);
    const names = ["plugin_sketch__board", "plugin_sketch__leaf", "sparkle"];
    expect(metIn(doc).map(({ name }) => name)).toEqual(names);
    const once = metIn(doc);
    lookThrough(doc.guid, doc, known);
    // Read by React while it draws: the same as long as nothing was added.
    expect(metIn(doc)).toBe(once);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  });

  it("finds nothing in one that is all known, or too deep to look through", () => {
    const doc = page(p("First"), ["callout", { emoji: "x" }, [p("In")]]);
    lookThrough(doc.guid, doc, known);
    expect(metIn(doc)).toEqual([]);
    const deep = new Y.Doc();
    deep.transact(() => {
      let at: Y.XmlFragment = deep.getXmlFragment("default");
      for (let i = 0; i < 20_000; i++) {
        const el = new Y.XmlElement("future");
        at.insert(0, [el]);
        at = el;
      }
    });
    expect(() => lookThrough(deep.guid, deep, known)).not.toThrow();
    const onStuck = vi.fn();
    expect(paused(edit(deep, withStandIns([{ name: "future", inline: false }]), onStuck))).toBe(true);
    expect(onStuck.mock.calls).toEqual([[true]]);
  });
});

describe("what a block says of itself", () => {
  const deep = (levels: number) => {
    let value: unknown = 1;
    for (let i = 0; i < levels; i++) value = [value];
    return value;
  };
  const shared: [string, () => unknown][] = [
    ["a map", () => new Y.Map([["a", 1]])],
    ["an array", () => Y.Array.from([1])],
    ["a text", () => new Y.Text("x")],
    ["an element", () => new Y.XmlElement("paragraph")],
  ];
  const other: [string, () => unknown][] = [
    ["bytes", () => new Uint8Array([1, 2])],
    ["no number", () => NaN],
    ["a large number", () => 2n],
    ["something deep", () => deep(5000)],
    ["something large", () => "x".repeat(5_000_001)],
    ["nothing, in a list", () => [1, undefined]],
  ];
  const withAttribute = (name: string, value: unknown) => {
    const doc = page(p("First"), [name, { data: "{}" }], p("Last"));
    (doc.getXmlFragment("default").get(1) as Y.XmlElement).setAttribute("odd", value as string);
    return doc;
  };
  const leavesAlone = (doc: Y.Doc, using: typeof schema) => {
    const before = Y.encodeStateAsUpdate(doc);
    const onStuck = vi.fn();
    const view = edit(doc, using, onStuck);
    expect(onStuck.mock.calls).toEqual([[true]]);
    expect(paused(view)).toBe(true);
    expect(view.state.doc.textContent).toBe("FirstLast");
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  };

  it.each([...shared, ...other])("stops editing when it can't be kept: %s", (_, value) => {
    const doc = withAttribute("future", value());
    leavesAlone(doc, schema);
    expect(metIn(doc)).toEqual([]);
    // One that came later, to a page that has a stand-in for that kind of block.
    leavesAlone(doc, withStandIns([{ name: "future", inline: false }]));
  });

  it.each(shared)("stops editing for a block that is known, too: %s", (_, value) => leavesAlone(withAttribute("pageLink", value()), withStandIns([])));

  it("is kept when it is plain, however it is nested", () => {
    const doc = withAttribute("future", { list: [1, null, true, { x: "y", none: undefined }], deep: deep(40) });
    (doc.getXmlFragment("default").get(1) as Y.XmlElement).setAttribute("nothing", undefined as unknown as string);
    const before = stored(doc);
    expect(Object.keys((before[1] as [string, object])[1])).toContain("nothing");
    edit(doc);
    const view = edit(doc, withStandIns(metIn(doc)));
    expect(paused(view)).toBe(false);
    view.dispatch(view.state.tr.insertText("typed ", 1));
    expect(stored(doc)[1]).toStrictEqual(before[1]);
    expect(JSON.stringify(stored(doc)[0])).toContain("typed First");
    // Moved to the end: made anew from what the editor has.
    const [at, block] = [view.state.doc.child(0).nodeSize, view.state.doc.child(1)];
    const tr = view.state.tr.delete(at, at + block.nodeSize);
    view.dispatch(tr.insert(tr.doc.content.size, block));
    expect(stored(doc)[2]).toStrictEqual(before[1]);
  });
});

describe("what a block holds", () => {
  const item = (...inside: Item[]): Item => ["listItem", {}, inside];
  const inner: [string, Item][] = [
    ["an empty list", ["bulletList"]],
    ["an empty callout", ["callout", { emoji: "x" }]],
    ["a list item that starts with a heading", ["bulletList", {}, [item(["heading", { level: 2 }, ["Title"]])]]],
    ["a block inside a paragraph", ["paragraph", {}, [p("inside")]]],
    ["a toggle without its parts", ["details", {}, [p("inside")]]],
    ["text outside of a block", ["callout", { emoji: "x" }, ["loose"]]],
  ];

  it.each(inner)("isn't tidied up, whatever this version makes of it: %s", (_, block) => {
    const doc = page(p("First"), ["future", { k: "v" }, [p("kept"), block]], p("Last"));
    const before = Y.encodeStateAsUpdate(doc);
    edit(doc);
    const onStuck = vi.fn();
    const view = edit(doc, withStandIns(metIn(doc)), onStuck);
    view.dispatch(view.state.tr.insertText("typed", 1));
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    expect(onStuck.mock.calls).toEqual([[true]]);
  });

  it("doesn't keep the rest of the page from being tidied up", () => {
    const doc = page(p("First"), ["future", { k: "v" }, [p("one"), ["bulletList", {}, [item(p("two"))]]]], ["bulletList"]);
    // Two pieces of text side by side, as two people can leave them.
    const line = (doc.getXmlFragment("default").get(1) as Y.XmlElement).get(0) as Y.XmlElement;
    line.insert(1, [new Y.XmlText(" more")]);
    const before = stored(doc);
    edit(doc);
    const view = edit(doc, withStandIns(metIn(doc)));
    expect(paused(view)).toBe(false);
    expect(stored(doc)).toEqual(before.slice(0, 2));
  });
});

it("leaves a page alone that holds what no editor writes, and says so", () => {
  const doc = page(p("First"));
  doc.getXmlFragment("default").insert(0, [new Y.XmlText("loose")]);
  const before = Y.encodeStateAsUpdate(doc);
  const onStuck = vi.fn();
  expect(paused(edit(doc, schema, onStuck))).toBe(true);
  expect(onStuck.mock.calls).toEqual([[true]]);
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
});

it("leaves a synced block synced rather than turn it into blocks without the unknown one", async () => {
  const { api } = await import("../src/lib/api");
  const content = { content: [{ type: "paragraph" }, { type: "plugin_never__met", attrs: { data: "{}" } }] };
  vi.mocked(api).mockResolvedValue({ block: { content } as unknown as SyncedBlockInfo });
  const node = schema.nodes.syncedBlock!.create({ sourceId: "source" });
  const editor = { state: { doc: schema.node("doc", null, [node]) }, schema } as unknown as Editor;
  await expect(unsyncBlock(editor, node, () => 0)).rejects.toThrow("synced");
});

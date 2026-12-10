import { writeFileSync, readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { env } from "node:process";
import { Extension, getSchema, Mark, Node, type Editor } from "@tiptap/core";
import { type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { EditorState, Plugin, TextSelection } from "@tiptap/pm/state";
import { initProseMirrorDoc, prosemirrorToYXmlFragment, updateYFragment, ySyncPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { selectionAnchor } from "../src/comments/highlights";
import { baseExtensions } from "../src/editor/extensions";
import { bindDocument } from "../../../packages/document-model/src/index";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const extensions = baseExtensions({ collaborative: true, plugins: [] });
const schema = getSchema(extensions);
const supported = [
  "doc",
  "paragraph",
  "text",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "blockquote",
  "horizontalRule",
  "hardBreak",
  "linkChip",
  "mathInline",
  "pageLink",
  "dateMention",
  "userMention",
];
const describeSpec = (spec: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(spec).filter(([key, value]) => typeof value !== "function" && !["parseDOM", "toDOM"].includes(key)));
const p = (text: string, attrs?: Record<string, unknown>) => schema.node("paragraph", attrs, text ? schema.text(text) : undefined);
const doc = (...nodes: ProseMirrorNode[]) => schema.node("doc", null, nodes);
const node = (name: string, children?: ProseMirrorNode[], attrs?: Record<string, unknown>) => schema.node(name, attrs, children);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function serialized(node: ProseMirrorNode, clientID: number): Y.Doc {
  node.check();
  const y = new Y.Doc();
  y.clientID = clientID;
  prosemirrorToYXmlFragment(node, y.getXmlFragment("default"));
  return y;
}

function extra(extraSchema: Schema, clientID: number, content: Record<string, unknown>[]) {
  return serialized(extraSchema.nodeFromJSON({ type: "doc", content }), clientID);
}

function fixture(name: string, value: unknown) {
  const file = new URL("../../../packages/document-model/test/fixtures/" + name + ".json", import.meta.url);
  const bytes = JSON.stringify(value, null, 2) + "\n";
  if (env.UPDATE_DOCUMENT_FIXTURES === "1") writeFileSync(file, bytes);
  else expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(value);
}

test("the checked-in schema dump matches the collaborative web extension registration", () => {
  fixture("web-schema", {
    nodes: Object.fromEntries(supported.map((name) => [name, describeSpec(schema.nodes[name].spec)])),
    marks: Object.fromEntries(Object.entries(schema.marks).map(([name, mark]) => [name, describeSpec(mark.spec)])),
  });
});

const table = () => node("table", [node("tableRow", [node("tableHeader", [p("head")]), node("tableCell", [p("cell")])])], { blockId: "table-id" });
const interopPage = () => doc(p("alpha bravo", { blockId: "prose-id" }), table(), p("charlie"));

test("the portable fixture corpus matches actual web Yjs updates and comment anchors", () => {
  const bold = schema.mark("bold");
  const supported = serialized(
    doc(
      p("A😀e\u0301", { blockId: "paragraph-id", color: "red-bg", textAlign: "right", editedBy: "writer", editedByName: "Writer", editedAt: 12345 }),
      node("heading", [schema.text("Heading")], { level: 2 }),
      node("bulletList", [node("listItem", [p("Bullet")]), node("listItem", [p("Second bullet")])]),
      node("orderedList", [node("listItem", [p("Ordered")])], { start: 5, type: "A" }),
      node("taskList", [node("taskItem", [p("Task")], { checked: true, repeat: "daily", repeatAt: "2026-03-08" })]),
      node("blockquote", [p("A quote")]),
      node("horizontalRule"),
      node("paragraph", [
        schema.text("decorated", [bold, schema.mark("italic"), schema.mark("underline"), schema.mark("strike")]),
        node("hardBreak"),
        schema.text("code", [schema.mark("code")]),
        schema.text("link", [
          schema.mark("link", { href: "https://example.com", icon: "book" }),
          schema.mark("textColor", { color: "red" }),
          schema.mark("highlight", { color: "green" }),
        ]),
      ]),
    ),
    11,
  );
  const before = p("before").toJSON();
  const after = p("after").toJSON();
  const futureNode = Node.create({ name: "futureBlock", group: "block", content: "block+" });
  const futureAtom = Node.create({
    name: "futureInline",
    group: "inline",
    inline: true,
    atom: true,
    addAttributes: () => ({ payload: { default: null } }),
  });
  const futureMark = Mark.create({ name: "futureMark", addAttributes: () => ({ tint: { default: "sepia" } }) });
  const futureAttr = Extension.create({
    name: "futureAttrs",
    addGlobalAttributes: () => [{ types: ["paragraph"], attributes: { futureData: { default: null } } }],
  });
  const unknownBlock = extra(getSchema([...extensions, futureNode]), 12, [before, { type: "futureBlock", content: [p("future payload").toJSON()] }, after]);
  const unknownInline = extra(getSchema([...extensions, futureAtom]), 13, [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "left" },
        { type: "futureInline", attrs: { payload: "preserve" } },
        { type: "text", text: "right" },
      ],
    },
  ]);
  const knownInline = serialized(
    doc(
      node("paragraph", [
        schema.text("a"),
        node("linkChip", undefined, { href: "https://example.com", title: "Chip", icon: "book" }),
        schema.text("b"),
        node("mathInline", undefined, { latex: "x^2" }),
        schema.text("c"),
        node("pageLink", undefined, { pageId: "page-id", title: "Page" }),
        schema.text("d"),
        node("dateMention", undefined, { id: "date-id", date: "2026-03-08", reminder: 15, remindAt: "2026-03-07T23:45:00Z", remindUser: "reader" }),
        schema.text("e"),
        node("userMention", undefined, { id: "mention", userId: "reader", name: "Reader", by: "writer" }),
        schema.text("f"),
      ]),
    ),
    19,
  );
  const unknownMark = extra(getSchema([...extensions, futureMark]), 14, [
    before,
    {
      type: "paragraph",
      content: [
        { type: "text", text: "marked", marks: [{ type: "futureMark" }] },
        { type: "text", text: " plain" },
      ],
    },
    after,
  ]);
  const unknownAttribute = extra(getSchema([...extensions, futureAttr]), 15, [
    before,
    {
      type: "paragraph",
      attrs: { futureData: { version: 5 } },
      content: [{ type: "text", text: "preserve" }],
    },
    after,
  ]);
  const webFamilies = serialized(
    doc(
      p("before"),
      table(),
      node("columns", [node("column", [p("left")], { width: 0.4 }), node("column", [p("right")], { width: 0.6 })]),
      node("tabsBlock", [node("tabsPanel", [p("panel")], { title: "A tab", id: "panel-id" })]),
      node("syncedBlock", undefined, { sourceId: "sync-id" }),
      node("databaseBlock", undefined, { pageId: "db-id", linked: true, hideTools: true }),
      p("after"),
    ),
    16,
  );
  const interop = serialized(interopPage(), 17);
  interop.clientID = 117;
  const original = Y.encodeStateAsUpdate(interop);
  const originalVector = Y.encodeStateVector(interop);
  const fragment = interop.getXmlFragment("default");
  const opened = initProseMirrorDoc(fragment, schema);
  const state = EditorState.create({
    doc: opened.doc,
    selection: TextSelection.create(opened.doc, 7, 12),
    plugins: [
      new Plugin({
        key: ySyncPluginKey,
        state: { init: () => ({ doc: interop, type: fragment, binding: { mapping: opened.mapping } }), apply: (_tr, value) => value },
      }),
    ],
  });
  const anchor = selectionAnchor({ state } as Editor);
  expect(anchor?.quote).toBe("bravo");
  const insert = state.tr.insertText("WEB ", 1).doc;
  updateYFragment(interop, fragment, insert, opened.meta);
  const webInsert = Y.encodeStateAsUpdate(interop, originalVector);

  const vectorAfterInsert = Y.encodeStateVector(interop);
  updateYFragment(interop, fragment, state.tr.insertText("WEB ", 1).delete(1, 5).doc, opened.meta);
  expect(Y.encodeStateVector(interop)).toEqual(vectorAfterInsert);
  const webDelete = Y.encodeStateAsUpdate(interop, vectorAfterInsert);
  fixture("web-updates", {
    supported: b64(Y.encodeStateAsUpdate(supported)),
    unknownBlock: b64(Y.encodeStateAsUpdate(unknownBlock)),
    unknownInline: b64(Y.encodeStateAsUpdate(unknownInline)),
    knownInline: b64(Y.encodeStateAsUpdate(knownInline)),
    unknownMark: b64(Y.encodeStateAsUpdate(unknownMark)),
    unknownAttribute: b64(Y.encodeStateAsUpdate(unknownAttribute)),
    webFamilies: b64(Y.encodeStateAsUpdate(webFamilies)),
    interop: b64(original),
    webInsert: b64(webInsert),
    webDelete: b64(webDelete),
    anchor,
  });
});

test("in-place native text, mark and attribute changes produce the web editor's wire representation", () => {
  const original = doc(p("alpha bravo"), table(), p("charlie"));
  const native = serialized(original, 18);
  const web = serialized(original, 18);
  web.clientID = 118;
  native.clientID = 218;
  const y = web.getXmlFragment("default");
  const initial = initProseMirrorDoc(y, schema);
  const state = EditorState.create({ doc: initial.doc });
  const changed = state.tr
    .insertText("!", 12)
    .addMark(7, 12, schema.mark("link", { href: "https://example.com", icon: "book" }))
    .setNodeAttribute(0, "textAlign", "center").doc;
  updateYFragment(web, y, changed, initial.meta);

  const model = bindDocument(native.getXmlFragment("default"));
  const block = model.project().blocks[0].ref;
  const range = (start: number, end: number) => ({ from: { block, offset: start }, to: { block, offset: end } });
  expect(model.apply({ type: "replaceText", range: range(11, 11), text: "!" }, model.project().revision)).toMatchObject({ ok: true });
  expect(
    model.apply({ type: "toggleMark", range: range(6, 11), mark: "link", attrs: { href: "https://example.com", icon: "book" } }, model.project().revision),
  ).toMatchObject({ ok: true });
  expect(model.apply({ type: "setBlockAttribute", block, key: "textAlign", value: "center" }, model.project().revision)).toMatchObject({ ok: true });
  const wire = (root: Y.XmlFragment): unknown =>
    root
      .toArray()
      .map((child) =>
        child instanceof Y.XmlText ? child.toDelta() : child instanceof Y.XmlElement ? [child.nodeName, child.getAttributes(), wire(child)] : child.hookName,
      );
  expect(wire(native.getXmlFragment("default"))).toEqual(wire(y));
  expect(initProseMirrorDoc(native.getXmlFragment("default"), schema).doc.toJSON()).toEqual(changed.toJSON());
});

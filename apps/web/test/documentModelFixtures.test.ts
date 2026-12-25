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
  "callout",
  "codeBlock",
  "details",
  "detailsSummary",
  "detailsContent",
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

/** The iPad editor's display fixtures, one web Yjs update per family of content the input shows or protects. */
function editorFixture(name: string, value: unknown) {
  const file = new URL("../../mobile/test/document/fixtures/" + name + ".json", import.meta.url);
  const bytes = JSON.stringify(value, null, 2) + "\n";
  if (env.UPDATE_DOCUMENT_FIXTURES === "1") writeFileSync(file, bytes);
  else expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(value);
}

test("the iPad editor's display fixtures match actual web Yjs updates", () => {
  const futureNode = Node.create({ name: "futureBlock", group: "block", content: "block+" });
  const futureInline = Node.create({ name: "futureInline", group: "inline", inline: true, atom: true, addAttributes: () => ({ payload: { default: null } }) });
  const futureMark = Mark.create({ name: "futureMark", addAttributes: () => ({ tint: { default: "sepia" } }) });
  const futureAttr = Extension.create({
    name: "futureAttrs",
    addGlobalAttributes: () => [{ types: ["paragraph", "listItem"], attributes: { futureData: { default: null } } }],
  });
  const wide = getSchema([...extensions, futureNode, futureInline, futureMark, futureAttr]);
  type Json = Record<string, unknown>;
  const text = (value: string, ...marks: (string | Json)[]): Json => ({
    type: "text",
    text: value,
    ...(marks.length ? { marks: marks.map((mark) => (typeof mark === "string" ? { type: mark } : mark)) } : {}),
  });
  const para = (content: (Json | string)[], attrs?: Json): Json => ({
    type: "paragraph",
    ...(attrs ? { attrs } : {}),
    content: content.map((part) => (typeof part === "string" ? text(part) : part)),
  });
  const el = (type: string, content?: Json[], attrs?: Json): Json => ({ type, ...(attrs ? { attrs } : {}), ...(content ? { content } : {}) });
  const heading = (level: number, value: string) => el("heading", [text(value)], { level });
  const item = (...content: Json[]) => el("listItem", content);
  const task = (checked: boolean, ...content: Json[]) => el("taskItem", content, { checked });
  const br = el("hardBreak");
  const callout = (attrs: Json, ...content: Json[]) => el("callout", content, attrs);
  const toggle = (title: Json[], content: Json[], attrs?: Json) =>
    el("details", [el("detailsSummary", title.length ? title : undefined), el("detailsContent", content)], attrs);
  const code = (value: string, attrs?: Json) => el("codeBlock", value ? [text(value)] : undefined, attrs);
  const cards = (...list: Json[]) => el("linkCards", undefined, { cards: list });
  const group = (id: string) => el("userMention", undefined, { id, groupId: "group-id", name: "Field team", by: "writer" });
  const families: Record<string, Json[]> = {
    prose: [
      heading(1, "Heading one"),
      heading(2, "Heading two"),
      heading(3, "Heading three"),
      para(["Plain paragraph with é, 😀 and 雨."]),
      para([]),
      para(["Centered"], { textAlign: "center" }),
      para(["Right"], { textAlign: "right" }),
      para(["Justified"], { textAlign: "justify" }),
      para(["Left is the default"], { textAlign: "left" }),
      para(["Green text"], { color: "green" }),
      para(["A background colour the input does not draw"], { color: "red-bg" }),
      para(["line one", br, "line two", br, br, "after an empty line", br]),
      el("horizontalRule"),
      para(["after the divider"]),
    ],
    marks: [
      para([
        text("bold", "bold"),
        " ",
        text("italic", "italic"),
        " ",
        text("underline", "underline"),
        " ",
        text("strike", "strike"),
        " ",
        text("code", "code"),
        " ",
        text("all four", "bold", "italic", "underline", "strike"),
      ]),
      para([
        text("link", { type: "link", attrs: { href: "https://example.com/path" } }),
        " ",
        text("mail", { type: "link", attrs: { href: "mailto:someone@example.com" } }),
        " ",
        text("unsafe", { type: "link", attrs: { href: "javascript:alert(1)" } }),
        " ",
        text("bold link", "bold", { type: "link", attrs: { href: "https://example.com" } }),
      ]),
      para([
        text("red", { type: "textColor", attrs: { color: "red" } }),
        " ",
        text("highlight", "highlight"),
        " ",
        text("green highlight", { type: "highlight", attrs: { color: "green" } }),
        " ",
        text("purple on yellow", { type: "textColor", attrs: { color: "purple" } }, { type: "highlight", attrs: { color: "yellow" } }),
      ]),
      para([text("😀 bold emoji", "bold"), text(" then é", "italic")]),
    ],
    lists: [
      el("bulletList", [
        item(
          para(["One"]),
          para(["One, continued"]),
          el("bulletList", [item(para(["One.a"]), el("orderedList", [item(para(["Deep"]))], { start: 3 })), item(para(["One.b"]))]),
        ),
        item(para(["Two"]), heading(3, "A heading inside two")),
        el("listItem", [para(["Three in red"])], { color: "red" }),
      ]),
      el("orderedList", [item(para(["alpha"])), item(para(["beta"])), item(para(["gamma"]))], { start: 1, type: "a" }),
      el("orderedList", [item(para(["four"])), item(para(["five"]))], { start: 4, type: "I" }),
      el("orderedList", [item(para(["twenty-six"])), item(para(["twenty-seven"]))], { start: 26, type: "A" }),
      el("taskList", [
        task(true, para(["Done"]), el("taskList", [task(false, para(["Nested to-do"]))])),
        task(false, para(["Open"]), para(["Open, continued"])),
      ]),
      el("bulletList", [item(para(["A bullet"]), el("taskList", [task(true, para(["A to-do inside a bullet"]))]))]),
    ],
    quotes: [
      el("blockquote", [para(["Outer"]), el("blockquote", [para(["Inner"]), el("blockquote", [para(["Innermost"])])]), para(["Outer again"])]),
      el("blockquote", [el("bulletList", [item(para(["Quoted item"]), para(["Quoted continuation"]))]), el("horizontalRule")], { color: "blue" }),
      el("bulletList", [item(para(["Item with a quote"]), el("blockquote", [para(["Quote inside an item"])]))]),
    ],
    atoms: [
      para([
        "a",
        el("linkChip", undefined, { href: "https://example.com/page", title: "Chip", icon: "book" }),
        "b",
        el("linkChip", undefined, { href: "https://example.com/untitled", title: "" }),
        "c",
        el("mathInline", undefined, { latex: "x^2" }),
        "d",
        el("pageLink", undefined, { pageId: "page-id", title: "Page" }),
        "e",
        el("pageLink", undefined, { pageId: "page-untitled", title: "" }),
        "f",
        el("dateMention", undefined, { id: "date-id", date: "2026-03-08" }),
        "g",
        el("dateMention", undefined, { id: "reminder-id", date: "2026-03-09", reminder: 15, remindAt: "2026-03-08T23:45:00Z", remindUser: "reader" }),
        "h",
        el("userMention", undefined, { id: "mention", userId: "reader", name: "Reader", by: "writer" }),
      ]),
      para([el("userMention", undefined, { id: "first", userId: "reader", name: "Reader" }), br, el("mathInline", undefined, { latex: "y" })]),
      para(["😀", el("pageLink", undefined, { pageId: "page-id", title: "Page" }), "😀"]),
    ],
    protected: [
      para(["left ", el("futureInline", undefined, { payload: "preserve" }), " right"]),
      para([text("marked", { type: "futureMark" }), " plain ", text("marked bold", "bold", { type: "futureMark", attrs: { tint: "blue" } })]),
      para(["unknown attribute"], { futureData: "kept" }),
      el("bulletList", [el("listItem", [para(["item with an unknown attribute"])], { futureData: "kept" }), item(para(["clean item"]))]),
      el("futureBlock", [para(["future payload"])]),
    ],
    opaque: [
      para(["before"]),
      el("table", [
        el("tableRow", [el("tableHeader", [para(["Bird"])]), el("tableHeader", [para(["Count"])])]),
        el("tableRow", [el("tableCell", [para(["Heron"])]), el("tableCell", [para(["3"])])]),
        el("tableRow", [el("tableCell", [para(["Kingfisher"])]), el("tableCell", [para(["1"])])]),
        el("tableRow", [el("tableCell", [para(["Otter"])]), el("tableCell", [para(["2"])])]),
      ]),
      el("image", undefined, { src: "https://example.com/heron.jpg", alt: "A heron on one leg", title: "Heron" }),
      el("callout", [para(["Remember the boots."]), para(["And the map."])], { emoji: "🥾" }),
      el("details", [el("detailsSummary", [text("More readings")]), el("detailsContent", [para(["Hidden line"])])]),
      el("codeBlock", [text("let a = 1;\nlet b = 2;\n\nlet c = 3;\nlet d = 4;")], { language: "ts" }),
      el("mathBlock", undefined, { latex: "E = mc^2" }),
      el("columns", [el("column", [para(["Left column"])], { width: 0.5 }), el("column", [para(["Right column"])], { width: 0.5 })]),
      el("tabsBlock", [el("tabsPanel", [para(["Panel text"])], { title: "First tab", id: "tab-1" })]),
      el("databaseBlock", undefined, { pageId: "db-id" }),
      el("tableOfContents"),
      el("futureBlock", [para(["future payload"])]),
      para(["after"]),
    ],
    // The blocks the iPad shows as cards today and is meant to edit in place, each case after a line that names it. New
    // families go at the end: a family's client ID is its place here.
    callouts: [
      para(["background colour"]),
      callout({ emoji: "🧭", color: "blue-bg", blockId: "callout-id" }, para(["Follow the river."]), para([])),
      para(["text colour"]),
      callout({ emoji: "🥾", color: "red" }, para(["Mind the ", text("wet", "bold"), " rocks."])),
      para(["without emoji"]),
      callout({ emoji: "" }, para(["No picture on this one."])),
      para(["holding a list"]),
      callout(
        { emoji: "🎒" },
        heading(3, "To pack"),
        el("bulletList", [item(para(["Rope"]), el("orderedList", [item(para(["Long"])), item(para(["Short"]))], { start: 2 })), item(para(["Lamp"]))]),
        el("taskList", [task(true, para(["Water"])), task(false, para(["Bread"]))]),
      ),
      para(["inside a list item"]),
      el("bulletList", [item(para(["Second day"]), callout({ emoji: "⛺" }, para(["Camp by the lake."]))), item(para(["Third day"]))]),
      para(["two nested"]),
      callout({ emoji: "🌧️" }, para(["If it rains"]), callout({ emoji: "🏠" }, para(["stay at the hut"])), para(["and wait."])),
      para(["after the callouts"]),
    ],
    toggles: [
      para(["heading level 1"]),
      toggle([text("Birds")], [para(["Heron"])], { level: 1, blockId: "toggle-id" }),
      para(["heading level 2"]),
      toggle([text("Water birds")], [para(["Grebe"]), para(["Coot"])], { level: 2, color: "green" }),
      para(["heading level 3"]),
      toggle([text("Ducks")], [para(["Teal"])], { level: 3 }),
      para(["empty title"]),
      toggle([], [para(["Under no title"])]),
      para(["empty content"]),
      toggle([text("Nothing inside")], [para([])]),
      para(["nested"]),
      toggle([text("Outer")], [para(["Before the inner one"]), toggle([text("Inner")], [para(["Innermost line"])]), para(["After the inner one"])]),
      para(["in a list item"]),
      el("orderedList", [item(para(["First stop"]), toggle([text("Details of the stop")], [para(["Bridge"])])), item(para(["Second stop"]))], { start: 1 }),
      para(["title with bold and a link"]),
      toggle(
        [text("See "), text("all", "bold"), text(" the "), text("maps", { type: "link", attrs: { href: "https://example.com/maps" } })],
        [para(["Folded"])],
      ),
      para(["after the toggles"]),
    ],
    code: [
      para(["no language"]),
      code("plain words, no language"),
      para(["wrap on"]),
      code("a long line that wraps on the screen", { language: "bash", wrap: true, blockId: "code-id" }),
      para(["empty"]),
      code("", { language: "python" }),
      para(["blank last line"]),
      code("first\n\nthird\n", { language: "ts" }),
      para(["tabs"]),
      code("if ok {\n\tgo()\n\t\treturn\n}\t// end", { language: "go" }),
      para(["more than 200 lines"]),
      code(Array.from({ length: 240 }, (_, index) => `row ${index + 1}`).join("\n"), { language: "plaintext" }),
      para(["after the code"]),
    ],
    linkCards: [
      para(["one card"]),
      cards({ href: "https://example.com/herons", title: "Herons", description: "Where they nest", image: null, icon: null }),
      para(["several, with images"]),
      cards(
        { href: "https://example.com/lake", title: "The lake", description: "", image: "https://images.example.com/lake.jpg", icon: "🦆" },
        { href: "/page/0b7c1f7e-3f43-4a2b-9a51-0f1e2d3c4b5a", title: "Route", description: "Day by day", image: "/api/attachments/route-map", icon: null },
        { href: "mailto:guide@example.com", title: "The guide", description: "", image: null, icon: "https://example.com/icon.png" },
      ),
      para(["missing fields"]),
      cards({ href: "https://example.com/only-the-address" }, { href: "https://example.com/untitled", description: "No title" }),
      para(["after the cards"]),
    ],
    contents: [
      heading(1, "Field notes"),
      el("tableOfContents", undefined, { blockId: "contents-id" }),
      para(["below the contents"]),
      heading(2, "Morning"),
      toggle([text("Afternoon")], [heading(3, "Lunch"), para(["By the water"])], { level: 2 }),
      toggle([text("Not a heading")], [para(["Plain toggle"])]),
      el("heading", undefined, { level: 2 }),
      el("heading", [text("Late "), text("evening", "italic")], { level: 3 }),
      para(["after the contents"]),
    ],
    mentions: [
      para(["Ask ", group("group-mention"), " about the map"]),
      para([
        group("group-first"),
        " and ",
        el("userMention", undefined, { id: "person", userId: "reader", name: "Reader", by: "writer" }),
        group("group-last"),
      ]),
      el("taskList", [task(false, para(["Carry the tent ", group("group-task")]))]),
      para(["after the mentions"]),
    ],
  };
  const updates = Object.fromEntries(
    Object.entries(families).map(([name, content], index) => [name, b64(Y.encodeStateAsUpdate(extra(wide, 30 + index, content)))]),
  );
  editorFixture("editor-families", updates);

  // The web's own editor opens each family of the blocks to come as it wrote it, and changes nothing by doing so.
  for (const name of ["callouts", "toggles", "code", "linkCards", "contents", "mentions"]) {
    const y = new Y.Doc();
    Y.applyUpdate(y, Buffer.from(updates[name], "base64"));
    const opened = initProseMirrorDoc(y.getXmlFragment("default"), schema).doc;
    expect(opened.toJSON(), name).toEqual(schema.nodeFromJSON({ type: "doc", content: families[name] }).toJSON());
    expect(b64(Y.encodeStateAsUpdate(y)), name).toBe(updates[name]);
    y.destroy();
  }
});

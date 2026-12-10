import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument } from "../src/index";
import { documentSchema } from "../src/schema";
import { body, bytes, element, fixtures, load, textType } from "./fixtures";
import schemaDump from "./fixtures/web-schema.json";

test("document schema matches the actual web specs and mark order", () => {
  expect(Object.fromEntries(Object.entries(documentSchema.nodes).map(([name, type]) => [name, type.spec]))).toEqual(schemaDump.nodes);
  expect(Object.fromEntries(Object.entries(documentSchema.marks).map(([name, type]) => [name, type.spec]))).toEqual(schemaDump.marks);
  expect(Object.keys(documentSchema.marks)).toEqual(Object.keys(schemaDump.marks));
});

function verifyReadOnly(doc: Y.Doc, read: () => void) {
  const before = Y.encodeStateAsUpdate(doc);
  let emitted = 0;
  let transactions = 0;
  const onUpdate = () => {
    emitted++;
  };
  const onTransaction = () => {
    transactions++;
  };
  doc.on("update", onUpdate);
  doc.on("afterTransaction", onTransaction);
  read();
  doc.off("update", onUpdate);
  doc.off("afterTransaction", onTransaction);
  expect(emitted).toBe(0);
  expect(transactions).toBe(0);
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
}

test.each(fixtures)("%s projects without transactions or byte changes, including after remote apply", (fixture) => {
  const doc = new Y.Doc();
  const model = bindDocument(doc.getXmlFragment("default"));
  const remote = load(fixture);
  verifyReadOnly(remote, () => {
    const opened = bindDocument(remote.getXmlFragment("default"));
    opened.project();
    opened.destroy();
  });
  const seen: string[][] = [];
  body(doc).observeDeep(() => {
    const bytes = Y.encodeStateAsUpdate(doc);
    seen.push(model.project().blocks.map((block) => block.name));
    expect(Y.encodeStateAsUpdate(doc)).toEqual(bytes);
  });
  Y.applyUpdate(doc, bytes(fixture));
  verifyReadOnly(doc, () => {
    const names = model.project().blocks.map((block) => block.name);
    expect(seen).toEqual([names]);
    expect(model.project().revision).toBe(1);
  });
});

test("all web families are represented at their original positions", () => {
  const supported = bindDocument(body(load("supported"))).project().blocks;
  expect(supported.map((block) => block.name)).toEqual([
    "paragraph",
    "heading",
    "bulletList",
    "orderedList",
    "taskList",
    "blockquote",
    "horizontalRule",
    "paragraph",
  ]);
  expect(supported[0]).toMatchObject({ kind: "text-block", length: 5, attrs: { blockId: "paragraph-id", textAlign: "right", editedAt: 12345 } });
  expect(supported[2]).toMatchObject({ children: [{ name: "listItem" }, { name: "listItem" }] });
  expect(supported[4]).toMatchObject({ children: [{ name: "taskItem", attrs: { checked: true, repeat: "daily" } }] });
  expect(supported[7]).toMatchObject({
    inline: [
      { text: "decorated", marks: [{ type: "bold" }, { type: "italic" }, { type: "strike" }, { type: "underline" }] },
      { kind: "hard-break" },
      { text: "code", marks: [{ type: "code" }] },
      {
        text: "link",
        marks: [
          { type: "link", attrs: { icon: "book" } },
          { type: "textColor", attrs: { color: "red" } },
          { type: "highlight", attrs: { color: "green" } },
        ],
      },
    ],
  });
  expect(
    bindDocument(body(load("webFamilies")))
      .project()
      .blocks.slice(1, -1),
  ).toMatchObject(["table", "columns", "tabsBlock", "syncedBlock", "databaseBlock"].map((name) => ({ kind: "opaque-block", name, reason: "unknown-node" })));
  expect(bindDocument(body(load("unknownInline"))).project().blocks[0]).toMatchObject({
    inline: [
      { text: "left", from: 0, to: 4 },
      { kind: "opaque-inline", from: 4, to: 5, name: "futureInline" },
      { text: "right", from: 5, to: 10 },
    ],
  });
  expect(bindDocument(body(load("unknownMark"))).project().blocks[1]).toMatchObject({
    inline: [
      { text: "marked", protected: "unknown-mark" },
      { text: " plain", protected: "unknown-mark" },
    ],
  });
  expect(bindDocument(body(load("unknownAttribute"))).project().blocks[1]).toMatchObject({ kind: "opaque-block", reason: "unknown-attribute" });
});

test("malformed structure, hidden attributes and text embeddings stay in the document", () => {
  const doc = new Y.Doc();
  const f = body(doc);
  const heading = new Y.XmlElement("heading");
  const hidden = new Y.XmlElement("paragraph");
  const invalidList = new Y.XmlElement("bulletList");
  const embedded = new Y.XmlElement("paragraph");
  f.push([new Y.XmlElement("listItem"), heading, hidden, invalidList, embedded]);
  heading.setAttribute("level", "3");
  hidden.setAttribute("__proto__", "future");
  invalidList.push([new Y.XmlElement("horizontalRule")]);
  embedded.push([new Y.XmlText()]);
  textType(embedded).insertEmbed(0, { future: true });
  const model = bindDocument(doc.getXmlFragment("default"));
  verifyReadOnly(doc, () =>
    expect(model.project().blocks).toMatchObject([
      { kind: "opaque-block", name: "listItem", reason: "invalid-content" },
      { kind: "opaque-block", reason: "invalid-attribute" },
      { kind: "opaque-block", reason: "unknown-attribute" },
      { kind: "opaque-block", reason: "invalid-content" },
      { kind: "text-block", inline: [{ kind: "opaque-inline", name: "XmlText embed" }] },
    ]),
  );
});

test("projection leaves adjacent text runs intact even when the stock binding would merge them", () => {
  const doc = load("unknownInline");
  const p = element(body(doc), 0);
  const extra = new Y.XmlText();
  p.insert(1, [extra]);
  extra.insert(0, "neighbor");
  const model = bindDocument(doc.getXmlFragment("default"));
  verifyReadOnly(doc, () => expect(model.project().blocks[0]).toMatchObject({ length: 18 }));
  expect(p.get(1)).toBe(extra);
});

test("foreign values at root, inside lists and inline survive remote projection and edits near them", () => {
  const source = new Y.Doc();
  const f = body(source);
  const list = new Y.XmlElement("bulletList");
  const item = new Y.XmlElement("listItem");
  const paragraph = new Y.XmlElement("paragraph");
  const foreign = new Y.Map();
  foreign.set("payload", { nested: ["keep", 42] });
  (f as unknown as Y.Array<unknown>).insert(0, ["a", "b", list, foreign, new Y.Text()]);
  (list as unknown as Y.Array<unknown>).insert(0, [item, 42, { payload: true }]);
  item.push([paragraph]);
  (paragraph as unknown as Y.Array<unknown>).insert(0, [false, null]);
  const original = Y.encodeStateAsUpdate(source);
  const doc = new Y.Doc();
  const model = bindDocument(body(doc));
  Y.applyUpdate(doc, original);
  verifyReadOnly(doc, () => {
    const { blocks } = model.project();
    expect(blocks.map((block) => block.name)).toEqual(["string", "string", "bulletList", "Y.Map", "Y.Text"]);
    expect(new Set(blocks.map((block) => block.ref)).size).toBe(blocks.length);
    expect(blocks[2]).toMatchObject({
      children: [
        { children: [{ kind: "text-block", inline: [{ name: "boolean" }, { name: "null" }] }] },
        { kind: "opaque-block", name: "number" },
        { kind: "opaque-block", name: "object" },
      ],
    });
    expect(model.apply({ type: "deleteBlock", block: blocks[0].ref }, model.project().revision)).toEqual({ ok: false, reason: "protected-content" });
    expect(model.apply({ type: "deleteBlock", block: blocks[2].ref }, model.project().revision)).toEqual({ ok: false, reason: "protected-content" });
  });
  const first = model.project().blocks[0].ref;
  expect(model.apply({ type: "insertBlock", before: first, blockType: "horizontalRule" }, model.project().revision)).toMatchObject({ ok: true });
  expect(
    model
      .project()
      .blocks.slice(1)
      .map((block) => block.name),
  ).toEqual(["string", "string", "bulletList", "Y.Map", "Y.Text"]);
  expect(model.project().blocks[1].ref).toBe(first);
});

test("a deeply nested foreign tree stops at a protected placeholder", () => {
  const doc = new Y.Doc();
  let parent = body(doc);
  for (let depth = 0; depth < 256; depth++) {
    const quote = new Y.XmlElement("blockquote");
    parent.push([quote]);
    parent = quote;
  }
  const model = bindDocument(body(doc));
  verifyReadOnly(doc, () => {
    let block = model.project().blocks[0];
    while (block.kind === "block") block = block.children[0];
    expect(block).toMatchObject({ kind: "opaque-block", reason: "invalid-content" });
  });
});

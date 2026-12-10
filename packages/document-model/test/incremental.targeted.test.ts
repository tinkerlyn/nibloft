import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, type DocumentProjection, type ProjectionChanges } from "../src/index";
import { inspect, refFor } from "../src/projection";

const fresh = (f: Y.XmlFragment) => JSON.stringify(inspect(f, 0).projection.blocks);
const blocks = (p: DocumentProjection) => JSON.stringify(p.blocks);

function setup(text = "a🖋b") {
  const doc = new Y.Doc();
  const f = doc.getXmlFragment("default");
  const p = new Y.XmlElement("paragraph");
  const t = new Y.XmlText();
  f.insert(0, [p, new Y.XmlElement("paragraph")]);
  p.insert(0, [t]);
  t.insert(0, text);
  return { doc, f, p, t };
}

test.each([
  ["format no-op removal starting inside a surrogate pair", (t: Y.XmlText) => t.format(2, 1, { bold: null })],
  ["format no-op same value inside a surrogate pair", (t: Y.XmlText) => t.format(2, 1, { italic: true })],
  ["real format inside a surrogate pair", (t: Y.XmlText) => t.format(2, 1, { bold: true })],
] as const)("surrogate split: %s", (_label, op) => {
  const { doc, f, t } = setup();
  t.format(0, 4, { italic: true });
  const model = bindDocument(f);
  let changed = -1;
  doc.on("afterTransaction", (tr: Y.Transaction) => (changed = tr.changed.size));
  doc.transact(() => op(t));
  expect(changed).toBe(_label.startsWith("real") ? 1 : 0);
  expect(blocks(model.project())).toBe(fresh(f));
});

test("an observer that writes during cleanup: the published snapshot mixes two document states", () => {
  const { doc, f, t } = setup("hello");
  const second = f.get(1) as Y.XmlElement;
  let armed = true;
  // Registered before the model, writes into a new transaction during the first one's cleanup.
  f.observeDeep(() => {
    if (!armed) return;
    armed = false;
    second.setAttribute("futureAttribute", "x"); // makes the second paragraph opaque
  });
  const model = bindDocument(f);
  const published: { projection: DocumentProjection; changes: ProjectionChanges; live: string }[] = [];
  model.subscribe((projection, changes) => published.push({ projection, changes, live: fresh(f) }));
  doc.transact(() => t.insert(0, "X"));
  expect(published.length).toBeGreaterThan(0);
  expect(published[0].projection.blocks.map((block) => block.kind)).toEqual(["text-block", "opaque-block"]);
  for (const entry of published) expect(blocks(entry.projection)).toBe(entry.live);
  expect(blocks(model.project())).toBe(fresh(f));
});

test("projection stays current when a descendant observer throws", () => {
  const { doc, f, p, t } = setup("hello");
  const model = bindDocument(f);
  let throwOnce = true;
  p.observeDeep(() => {
    if (throwOnce) {
      throwOnce = false;
      throw new Error("other observer");
    }
  });
  expect(() => doc.transact(() => t.insert(0, "X"))).toThrow("other observer");
  expect(blocks(model.project())).toBe(fresh(f));
  doc.transact(() => (f.get(1) as Y.XmlElement).insert(0, [new Y.XmlText("tail")]));
  const now = model.project();
  expect(blocks(now)).toBe(fresh(f));
});

test("the cleanup fallback refreshes a revision skipped by an earlier transaction observer", () => {
  const { doc, f, t } = setup("hello");
  const fail = () => {
    doc.off("afterTransaction", fail);
    throw new Error("other observer");
  };
  doc.on("afterTransaction", fail);
  const model = bindDocument(f);
  const received: string[] = [];
  model.subscribe((projection) => received.push(blocks(projection)));
  expect(() => t.insert(0, "X")).toThrow("other observer");
  expect(received).toEqual([fresh(f)]);
  expect(blocks(model.project())).toBe(fresh(f));
});

test("throwing subscribers do not prevent delivery and the first error is rethrown", () => {
  const { doc, f, t } = setup("hello");
  const model = bindDocument(f);
  const seen: number[] = [];
  model.subscribe(() => {
    throw new Error("first subscriber");
  });
  model.subscribe((projection) => {
    seen.push(projection.revision);
    throw new Error("second subscriber");
  });
  model.subscribe((projection) => seen.push(projection.revision));
  const undo = new Y.UndoManager(f);
  expect(() => doc.transact(() => t.insert(0, "X"))).toThrow("first subscriber");
  expect(seen).toEqual([model.project().revision, model.project().revision]);
  expect(undo.undoStack).toHaveLength(1);
});

test("a stale late-ancestor snapshot falls back correctly", () => {
  // Transaction-start listener adds an unknown attribute to the list (ancestor) and the item text is edited.
  const doc = new Y.Doc();
  const f = doc.getXmlFragment("default");
  const list = new Y.XmlElement("bulletList");
  const item = new Y.XmlElement("listItem");
  const para = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  f.insert(0, [list]);
  list.insert(0, [item]);
  item.insert(0, [para]);
  para.insert(0, [text]);
  text.insert(0, "abc");
  const model = bindDocument(f);
  const ref = refFor(para);
  const listener = () => {
    doc.off("beforeTransaction", listener);
    list.setAttribute("futureAttribute", "late");
  };
  doc.on("beforeTransaction", listener);
  const result = model.apply(
    { type: "replaceText", range: { from: { block: ref, offset: 1 }, to: { block: ref, offset: 1 } }, text: "Z" },
    model.project().revision,
  );
  expect(result.ok).toBe(true);
  expect(text.toString()).toBe("aZbc");
  expect(blocks(model.project())).toBe(fresh(f));
});

test("a sibling insertion makes an undirtied child permitted (exercises the `allowed` reuse check)", () => {
  const doc = new Y.Doc();
  const f = doc.getXmlFragment("default");
  const outer = new Y.XmlElement("bulletList");
  const li = new Y.XmlElement("listItem");
  const nested = new Y.XmlElement("bulletList");
  const nestedItem = new Y.XmlElement("listItem");
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText("nested")]);
  nestedItem.insert(0, [p]);
  nested.insert(0, [nestedItem]);
  const p2 = new Y.XmlElement("paragraph");
  p2.insert(0, [new Y.XmlText("second")]);
  f.insert(0, [outer]);
  outer.insert(0, [li]);
  li.insert(0, [nested, p2]); // nested list first: not permitted, item still valid
  const model = bindDocument(f);
  expect(blocks(model.project())).toBe(fresh(f));
  const p0 = new Y.XmlElement("paragraph");
  p0.insert(0, [new Y.XmlText("first")]);
  li.insert(0, [p0]); // nested list becomes permitted without being changed itself
  expect(blocks(model.project())).toBe(fresh(f));
});

test("non-XML content (numbers, strings, binary, subdocument) inside the fragment and an element", () => {
  const doc = new Y.Doc();
  const f = doc.getXmlFragment("default");
  const p = new Y.XmlElement("blockquote");
  const inner = new Y.XmlElement("paragraph");
  inner.insert(0, [new Y.XmlText("x")]);
  f.insert(0, [p]);
  p.insert(0, [inner]);
  const model = bindDocument(f);
  const insertAny = (c: Y.XmlFragment | Y.XmlElement, i: number, v: unknown[]) => (c as unknown as { insert(i: number, v: unknown[]): void }).insert(i, v);
  const steps: (() => void)[] = [
    () => insertAny(f, 0, [1, "two", true]),
    () => insertAny(f, 2, [new Uint8Array([1, 2])]),
    () => insertAny(f, f.length, [new Y.Doc()]),
    () => insertAny(p, 1, [42, "s"]),
    () => f.delete(1, 1),
    () => insertAny(f, 1, ["mid"]),
    () => p.delete(1, 1),
    () => (inner.get(0) as Y.XmlText).insert(0, "y"),
    () => f.delete(0, 2),
  ];
  for (const s of steps) {
    doc.transact(s);
    expect(blocks(model.project())).toBe(fresh(f));
  }
});

test("a silent surrogate split reported before planning is copied from live text", () => {
  const { f, t } = setup();
  const model = bindDocument(f);
  t.format(2, 1, { bold: null });
  const projection = model.project();
  const result = model.apply({ type: "setBlockType", block: projection.blocks[0].ref, blockType: "heading", level: 2 }, projection.revision);
  expect(result.ok).toBe(true);
  expect((f.get(0) as Y.XmlElement).nodeName).toBe("heading");
  expect(f.toString()).toContain("a��b");
  expect(blocks(model.project())).toBe(fresh(f));
});

test.each(["setBlockType", "joinBlocks", "splitBlock"] as const)("%s refuses if a silent change reaches a plan input at transaction start", (type) => {
  const { doc, f, p, t } = setup();
  const second = f.get(1) as Y.XmlElement;
  second.insert(0, [new Y.XmlText("c🖋d")]);
  if (type === "splitBlock") {
    const paragraphs = [p.clone(), second.clone()];
    f.delete(0, 2);
    const list = new Y.XmlElement("bulletList");
    const item = new Y.XmlElement("listItem");
    list.insert(0, [item]);
    item.insert(0, paragraphs);
    f.insert(0, [list]);
  }
  const parent = type === "splitBlock" ? ((f.get(0) as Y.XmlElement).get(0) as Y.XmlElement) : f;
  const left = parent.get(0) as Y.XmlElement;
  const right = parent.get(1) as Y.XmlElement;
  const live = type === "setBlockType" ? t : (right.get(0) as Y.XmlText);
  const model = bindDocument(f);
  const projection = model.project();
  let writes = 0;
  doc.on("update", () => writes++);
  const write = () => {
    doc.off("beforeTransaction", write);
    if (type === "splitBlock") {
      // Simulate an unjournaled descendant change with no merge hint either.
      // A stale subtree must be refreshed even if Yjs gives no dirty types.
      const content = live._start!.content;
      if (!(content instanceof Y.ContentString)) throw new Error("Expected text");
      content.str = "c��d";
    } else {
      live.format(2, 1, { bold: null });
    }
  };
  doc.on("beforeTransaction", write);
  const block = refFor(left);
  const intent =
    type === "setBlockType"
      ? { type, block, blockType: "heading" as const }
      : type === "joinBlocks"
        ? { type, block, next: refFor(right) }
        : { type, block, offset: 1 };
  expect(model.apply(intent, projection.revision)).toEqual({ ok: false, reason: "stale-projection" });
  expect(writes).toBe(0);
  expect(live.toString()).toMatch(/^[ac]��[bd]$/);
  expect(blocks(model.project())).toBe(fresh(f));
});

test("an unknown attribute changes protection while text and known marks stay the same", () => {
  const { f, t } = setup("hello");
  const model = bindDocument(f);
  const before = model.project().blocks[0];
  // XmlText attributes protect the text without changing its delta.
  t.setAttribute("futureTextAttr", "keep");
  const after = model.project().blocks[0];
  expect(after).not.toBe(before);
  expect(after).toMatchObject({ kind: "text-block", inline: [{ text: "hello", marks: [], protected: "unknown-attribute" }] });
  t.removeAttribute("futureTextAttr");
  expect(blocks(model.project())).toBe(fresh(f));
});

test("an insertion and its removal each report a range of shifted siblings", () => {
  const { f } = setup("hello");
  f.push([new Y.XmlElement("horizontalRule"), new Y.XmlElement("paragraph")]);
  const model = bindDocument(f);
  const old = model.project();
  const changes: ProjectionChanges[] = [];
  model.subscribe((_, change) => changes.push(change));
  f.insert(1, [new Y.XmlElement("paragraph")]);
  expect(changes[0].moved).toEqual([{ parent: null, fromIndex: 1, count: 3, delta: 1 }]);
  expect(model.project().blocks[2]).toBe(old.blocks[1]);
  f.delete(1, 1);
  expect(changes[1].moved).toEqual([{ parent: null, fromIndex: 2, count: 3, delta: -1 }]);
  expect(model.project().blocks[1]).toBe(old.blocks[1]);
});

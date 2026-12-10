import { CommandManager, commands, type Editor } from "@tiptap/core";
import { Fragment, Schema, type Mark } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { originalNodes, removedNodes } from "../../mobile/test/runtime/documentStructureFixtures";
import type { EditIntent } from "../../../packages/document-model/src/index";
import {
  apply,
  bindDocument,
  clone,
  enter,
  listBackspace,
  normalizedWire,
  range,
  schema,
  serialized,
  webDoc,
  webPeer,
  ySyncPluginKey,
} from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const atoms = {
  linkChip: { href: "https://example.com", title: "Chip", icon: "book" },
  mathInline: { latex: "x^2" },
  pageLink: { pageId: "page", title: "Another page" },
  dateMention: { id: "date", date: "2026-03-08", reminder: 15, remindAt: "2026-03-07T23:45:00Z", remindUser: "reader" },
  userMention: { id: "mention", userId: "reader", name: "Reader", by: "writer" },
};

const frag = (doc: Y.Doc) => doc.getXmlFragment("default");
const bold = schema.mark("bold");

function document(name: string, attrs: Record<string, unknown>, left: string, right: string, marks?: readonly Mark[]) {
  const contents = Fragment.fromArray([...(left ? [schema.text(left, marks)] : []), schema.node(name, attrs), ...(right ? [schema.text(right, marks)] : [])]);
  return schema.node("doc", null, [schema.node("paragraph", null, contents), schema.node("paragraph", null, schema.text("tail"))]);
}

for (const [name, attrs] of Object.entries(atoms)) {
  test.each([
    "typing before",
    "typing after",
    "delete",
    "replace",
    "split before",
    "split after",
    "join",
    "Backspace",
    "add bold",
    "remove bold",
    "bold atom only",
  ] as const)("%s beside or across " + name, (operation) => {
    const base = serialized(document(name, attrs, "ab", "cd", operation === "remove bold" ? [bold] : undefined), 19);
    const original = originalNodes(base);
    const native = clone(base, 20);
    const web = clone(base, 21);
    const model = bindDocument(frag(native));
    const view = webPeer(web);
    const [first, second] = model.project().blocks;
    const at = 2;
    let intent: EditIntent;
    try {
      expect(first).toMatchObject({
        kind: "text-block",
        length: 5,
        inline: [{ text: "ab" }, { kind: "inline-atom", name, attrs, from: 2, to: 3 }, { text: "cd" }],
      });
      switch (operation) {
        case "typing before":
        case "typing after":
        case "delete":
        case "replace": {
          const from = operation === "typing after" ? at + 1 : at;
          const to = operation === "typing before" ? at : at + 1;
          const text = operation === "delete" ? "" : "!";
          intent = { type: "replaceText", range: range(first.ref, from, to), text };
          view.dispatch(view.state.tr.insertText(text, from + 1, to + 1));
          break;
        }
        case "split before":
        case "split after": {
          const offset = operation === "split before" ? at : at + 1;
          intent = { type: "splitBlock", block: first.ref, offset };
          view.dispatch(enter(view.state, offset + 1)!);
          break;
        }
        case "join":
        case "Backspace": {
          const boundary = view.state.doc.child(0).nodeSize;
          intent = operation === "join" ? { type: "joinBlocks", block: first.ref, next: second.ref } : { type: "backspaceAtBlockStart", block: second.ref };
          if (operation === "Backspace") {
            // With no list at this boundary, TipTap's fallback performs a prose join.
            expect(listBackspace(view, boundary + 1)).toBe(false);
          }
          view.dispatch(view.state.tr.join(boundary));
          break;
        }
        case "add bold":
        case "remove bold":
        case "bold atom only": {
          const from = operation === "bold atom only" ? at : 0;
          const to = operation === "bold atom only" ? at + 1 : 5;
          intent = { type: "toggleMark", range: range(first.ref, from, to), mark: "bold" };
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from + 1, to + 1)));
          const manager = new CommandManager({
            editor: {
              view,
              schema,
              extensionManager: { commands },
              get state() {
                return view.state;
              },
            } as unknown as Editor,
          });
          expect(manager.commands.toggleMark("bold")).toBe(true);
          break;
        }
      }
      expect(apply(model, intent!)).toMatchObject({ ok: true });
      expect(normalizedWire(frag(native))).toEqual(normalizedWire(frag(web)));
      expect(webDoc(native).toJSON()).toEqual(webDoc(web).toJSON());
      expect(removedNodes(original, web)).toEqual(expect.arrayContaining(removedNodes(original, native)));
    } finally {
      model.destroy();
      view.destroy();
      for (const doc of [base, native, web]) doc.destroy();
    }
  });
}

test.each([
  ["ab", "cd"],
  ["", "cd"],
  ["ab", ""],
  ["", ""],
])("selections before and after an atom with adjacent text %j and %j", (left, right) => {
  const doc = serialized(document("pageLink", atoms.pageLink, left, right), 19);
  const model = bindDocument(frag(doc));
  const view = webPeer(doc);
  const mapping = ySyncPluginKey.getState(view.state)!.binding.mapping;
  const block = model.project().blocks[0].ref;
  try {
    for (const offset of [left.length, left.length + 1]) {
      const web = absolutePositionToRelativePosition(offset + 1, frag(doc), mapping);
      const webEncoded = Buffer.from(Y.encodeRelativePosition(web)).toString("base64");
      const point = range(block, offset);
      expect(model.resolveSelection({ anchor: webEncoded, head: webEncoded })).toEqual(point);
      const selection = model.createSelection(point)!;
      expect(model.resolveSelection(selection)).toEqual(point);
      const native = Y.decodeRelativePosition(Buffer.from(selection.anchor, "base64"));
      expect(relativePositionToAbsolutePosition(doc, frag(doc), native, mapping)).toBe(offset + 1);
    }
  } finally {
    model.destroy();
    view.destroy();
    doc.destroy();
  }
});

test.each([
  { name: "delete leading atom", left: "", right: "cd", text: "", from: 0 },
  { name: "replace leading atom", left: "", right: "cd", text: "!", from: 0 },
  { name: "delete trailing atom", left: "ab", right: "", text: "", from: 2 },
  { name: "delete atom-only paragraph content", left: "", right: "", text: "", from: 0 },
])("$name preserves the text types kept by the web", ({ left, right, from, text }) => {
  const base = serialized(document("pageLink", atoms.pageLink, left, right), 19);
  const original = originalNodes(base);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const model = bindDocument(frag(native));
  const view = webPeer(web);
  try {
    const block = model.project().blocks[0].ref;
    expect(apply(model, { type: "replaceText", range: range(block, from, from + 1), text })).toMatchObject({ ok: true });
    view.dispatch(view.state.tr.insertText(text, from + 1, from + 2));
    expect(normalizedWire(frag(native))).toEqual(normalizedWire(frag(web)));
    expect(removedNodes(original, web)).toEqual(expect.arrayContaining(removedNodes(original, native)));
  } finally {
    model.destroy();
    view.destroy();
    for (const doc of [base, native, web]) doc.destroy();
  }
});

test.each([false, true])("joining from a plain paragraph keeps the right atom with mapped siblings: %s", (anchored) => {
  const para = (text: string) => schema.node("paragraph", null, schema.text(text));
  const pair = [para("lead"), document("pageLink", atoms.pageLink, "ab", "cd").child(0)];
  const base = serialized(schema.node("doc", null, anchored ? [para("before"), ...pair, para("after")] : pair), 19);
  const original = originalNodes(base);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const model = bindDocument(frag(native));
  const view = webPeer(web);
  try {
    const first = anchored ? 1 : 0;
    const blocks = model.project().blocks;
    const boundary = (anchored ? view.state.doc.child(0).nodeSize : 0) + view.state.doc.child(first).nodeSize;
    expect(apply(model, { type: "joinBlocks", block: blocks[first].ref, next: blocks[first + 1].ref })).toMatchObject({ ok: true });
    view.dispatch(view.state.tr.join(boundary));
    expect(normalizedWire(frag(native))).toEqual(normalizedWire(frag(web)));
    expect(removedNodes(original, web)).toEqual(expect.arrayContaining(removedNodes(original, native)));
    if (!anchored) expect(removedNodes(original, native)).toEqual(["0", "0/0"]);
  } finally {
    model.destroy();
    view.destroy();
    for (const doc of [base, native, web]) doc.destroy();
  }
});

test.each([0, 1])("typing at offset %i beside a plugin atom matches a web client that knows it", (offset) => {
  const newer = new Schema({
    nodes: schema.spec.nodes.addToEnd("futureInline", { inline: true, atom: true, group: "inline", attrs: { payload: { default: null } } }),
    marks: schema.spec.marks,
  });
  const original = newer.node("doc", null, newer.node("paragraph", null, newer.node("futureInline", { payload: "keep" })));
  const base = serialized(original, 19);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const model = bindDocument(frag(native));
  const view = webPeer(web, [], newer);
  try {
    const block = model.project().blocks[0].ref;
    expect(apply(model, { type: "replaceText", range: range(block, offset), text: "!" })).toMatchObject({ ok: true });
    view.dispatch(view.state.tr.insertText("!", offset + 1));
    expect(normalizedWire(frag(native))).toEqual(normalizedWire(frag(web)));
    const after = Y.encodeStateAsUpdate(native);
    const index = offset === 0 ? 1 : 0;
    expect(apply(model, { type: "replaceText", range: range(block, index, index + 1), text: "" })).toEqual({ ok: false, reason: "protected-content" });
    expect(Y.encodeStateAsUpdate(native)).toEqual(after);
  } finally {
    model.destroy();
    view.destroy();
    for (const doc of [base, native, web]) doc.destroy();
  }
});

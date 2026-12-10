import { Schema } from "@tiptap/pm/model";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { rememberItems } from "../../../mobile/test/runtime/documentFixtures";
import { apply, bindDocument, clone, range, schema, serialized, webPeer } from "../documentModelHarness";
import { frag } from "./fixtures";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const newer = new Schema({ nodes: schema.spec.nodes, marks: schema.spec.marks.addToEnd("futureMark", { attrs: { tint: { default: "sepia" } } }) });
const mark = newer.mark("futureMark", { tint: "sepia" });
function source(rightMarked: boolean) {
  return serialized(
    newer.node("doc", null, [
      newer.node("paragraph", null, [
        newer.text("mk", [mark]),
        newer.node("pageLink", { pageId: "p", title: "P" }),
        newer.text("cd", rightMarked ? [mark] : []),
      ]),
    ]),
    19,
  );
}
const paragraph = (doc: Y.Doc) => frag(doc).get(0) as Y.XmlElement;

function refuseTyping(doc: Y.Doc, offset: number) {
  const model = bindDocument(frag(doc));
  const before = Y.encodeStateAsUpdate(doc);
  let transactions = 0;
  const observe = () => transactions++;
  doc.on("afterTransaction", observe);
  try {
    expect(apply(model, { type: "replaceText", range: range(model.project().blocks[0].ref, offset), text: "!" })).toEqual({
      ok: false,
      reason: "protected-content",
    });
    expect(transactions).toBe(0);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  } finally {
    doc.off("afterTransaction", observe);
    model.destroy();
  }
}

test.each([2, 3])("typing at %i refuses when the newer web edits a marked run in place", (offset) => {
  const base = source(offset === 3);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const view = webPeer(web, [], newer);
  const index = offset === 2 ? 0 : 2;
  const retained = paragraph(web).get(index) as Y.XmlText;
  try {
    refuseTyping(native, offset);
    view.dispatch(view.state.tr.insertText("!", offset + 1));
    expect(paragraph(web).toArray()).toHaveLength(3);
    expect(paragraph(web).get(index)).toBe(retained);
    expect(
      retained
        .toDelta()
        .map(({ insert }: { insert: string }) => insert)
        .join(""),
    ).toBe(offset === 2 ? "mk!" : "!cd");
  } finally {
    view.destroy();
    for (const doc of [base, native, web]) doc.destroy();
  }
});

test.each(["", "!"])("removing the boundary atom with replacement %j refuses beside protected text", (replacement) => {
  const base = source(true);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const model = bindDocument(frag(native));
  const view = webPeer(web, [], newer);
  const before = Y.encodeStateAsUpdate(native);
  try {
    expect(apply(model, { type: "replaceText", range: range(model.project().blocks[0].ref, 2, 3), text: replacement })).toEqual({
      ok: false,
      reason: "protected-content",
    });
    expect(Y.encodeStateAsUpdate(native)).toEqual(before);
    view.dispatch(view.state.tr.insertText(replacement, 3, 4));
    const children = paragraph(web).toArray();
    expect(children).toHaveLength(1);
    expect(children[0]).toBeInstanceOf(Y.XmlText);
  } finally {
    model.destroy();
    view.destroy();
    for (const doc of [base, native, web]) doc.destroy();
  }
});

test.each([2, 3])("after refusing typing at %i, a newer web edit and a peer's text and rename converge", (offset) => {
  const base = source(true);
  const native = clone(base, 20);
  const web = clone(native, 21);
  const peer = clone(native, 30);
  const view = webPeer(web, [], newer);
  try {
    refuseTyping(native, offset);
    const vector = Y.encodeStateVector(native);
    const [left, link, right] = paragraph(peer).toArray() as [Y.XmlText, Y.XmlElement, Y.XmlText];
    peer.transact(() => {
      left.insert(left.length, "<left>");
      right.insert(right.length, "<right>");
      link.setAttribute("title", "peer-renamed");
    });
    const protect = rememberItems((peer.store.clients.get(peer.clientID) ?? []).filter((item): item is Y.Item => item instanceof Y.Item && !item.deleted));
    view.dispatch(view.state.tr.insertText("W", view.state.doc.child(0).content.size + 1));
    const updates = [Y.encodeStateAsUpdate(web, vector), Y.encodeStateAsUpdate(peer, vector)];
    let bytes: Uint8Array | undefined;
    for (const order of [updates, updates.slice().reverse()]) {
      const joined = clone(native, 40);
      try {
        for (const update of order) Y.applyUpdate(joined, update);
        expect(protect(joined)).toBeGreaterThan(0);
        const [left, link, right] = paragraph(joined).toArray() as [Y.XmlText, Y.XmlElement, Y.XmlText];
        expect(left.toDelta().some(({ insert }: { insert: string }) => insert.includes("<left>"))).toBe(true);
        expect(right.toDelta().some(({ insert }: { insert: string }) => insert.includes("<right>"))).toBe(true);
        expect(link.getAttribute("title")).toBe("peer-renamed");
        const merged = Y.encodeStateAsUpdate(joined);
        if (bytes) expect(merged).toEqual(bytes);
        else bytes = merged;
      } finally {
        joined.destroy();
      }
    }
  } finally {
    view.destroy();
    for (const doc of [base, native, web, peer]) doc.destroy();
  }
});

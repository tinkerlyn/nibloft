import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, enter, schema, serialized, webPeer } from "../documentModelHarness";
import { frag, nativeTextblocks, surviving, textblockStart } from "./gen";
vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const p = (t: string) => schema.node("paragraph", null, [schema.text(t)]);
const cases: [string, string, number, (t: Y.XmlText) => void, string][] = [
  ["sublist", "aab", 1, (t) => t.format(0, 1, { bold: {} }), "<bold>"],
  ["sublist", "abab", 2, (t) => t.format(0, 2, { italic: {} }), "<italic>"],
  ["child paragraph", "aab", 1, (t) => t.format(0, 1, { bold: {} }), "<bold>"],
  ["sublist + atom", "aab", 1, (t) => t.format(0, 1, { bold: {} }), "<bold>"],
];
test.each(cases)("item with %s, text %s split at %i, peer formats the left characters", (ctx, text, offset, edit, marker) => {
  const para = ctx === "sublist + atom" ? schema.node("paragraph", null, [schema.text(text), schema.node("mathInline", { latex: "m" })]) : p(text);
  const tail = ctx === "child paragraph" ? p("child") : schema.node("bulletList", null, [schema.node("listItem", null, [p("sub")])]);
  const doc = schema.node("doc", null, [schema.node("bulletList", null, [schema.node("listItem", null, [para, tail])])]);
  const base = serialized(doc, 19);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const peer = clone(base, 30);
  const item = (frag(peer).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
  edit((item.get(0) as Y.XmlElement).get(0) as Y.XmlText);
  const model = bindDocument(frag(native));
  expect(apply(model, { type: "splitBlock", block: nativeTextblocks(model.project().blocks)[0].ref, offset })).toMatchObject({ ok: true });
  const view = webPeer(web);
  view.dispatch(enter(view.state, textblockStart(view.state.doc, 0) + offset)!);
  const n = surviving(base, native, peer, [marker]);
  const w = surviving(base, web, peer, [marker]);
  expect(n).toEqual(w);
});

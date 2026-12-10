import type { Node as PMNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, schema, serialized, webPeer } from "../documentModelHarness";
import { canon, deletedItemClocks, frag, nativeTextblocks, normalizedWire, originalNodes, removedNodes, surviving, textblockStart } from "./gen";
vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const P = (id: string) => schema.node("pageLink", { pageId: id, title: id.toUpperCase() });
const H = () => schema.node("hardBreak");
const t = (s: string) => schema.text(s);
const cases: [string, PMNode[], number, number][] = [
  ["[p][p] delete first", [P("p"), P("p")], 0, 1],
  ["[p][q] delete first", [P("p"), P("q")], 0, 1],
  ["[p][p]a delete first", [P("p"), P("p"), t("a")], 0, 1],
  ["a[p][p]b delete first atom", [t("a"), P("p"), P("p"), t("b")], 1, 2],
  ["[H][H] delete first", [H(), H()], 0, 1],
  ["a[H][H]b delete first break", [t("a"), H(), H(), t("b")], 1, 2],
  ["[p]x[p] delete [p]x", [P("p"), t("x"), P("p")], 0, 2],
  ["[p][p][q] uses two shifted atom anchors", [P("p"), P("p"), P("q")], 0, 1],
  ["[p][p][q] uses two shifted atom anchors after history", [P("p"), P("p"), P("q")], 0, 1],
  ["ab[p]ac keeps the common text prefix (seed 1285)", [t("ab"), P("p"), t("ac")], 0, 3],
  ["[H][q]aa keeps the common text prefix (seed 2024)", [H(), P("q"), t("aa")], 2, 3],
];
test.each(cases)("%s", (_name, content, from, to) => {
  const base = serialized(schema.node("doc", null, [schema.node("paragraph", null, content)]), 19);
  const original = originalNodes(base);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const peer = clone(base, 30);
  const paragraph = frag(peer).get(0) as Y.XmlElement;
  const first = paragraph.get(from);
  const marker = "Ⓜ";
  const trailingMarker = "②";
  if (first instanceof Y.XmlElement) first.setAttribute(first.nodeName === "pageLink" ? "title" : "futureAttribute", marker);
  if (first instanceof Y.XmlText) first.format(0, 1, { link: { href: marker } });
  if (_name.includes("two shifted")) (paragraph.get(1) as Y.XmlElement).setAttribute("title", trailingMarker);
  const model = bindDocument(frag(native));
  const ref = nativeTextblocks(model.project().blocks)[0].ref;
  const view = webPeer(web);
  const start = textblockStart(view.state.doc, 0);
  if (_name.includes("after history")) {
    const offset = content.length;
    const caret = { block: ref, offset };
    expect(apply(model, { type: "replaceText", range: { from: caret, to: caret }, text: "Q" })).toMatchObject({ ok: true });
    view.dispatch(view.state.tr.insertText("Q", start + offset));
  }
  expect(apply(model, { type: "replaceText", range: { from: { block: ref, offset: from }, to: { block: ref, offset: to } }, text: "" })).toMatchObject({
    ok: true,
  });
  view.dispatch(view.state.tr.delete(start + from, start + to));
  expect(canon(normalizedWire(frag(native)))).toBe(canon(normalizedWire(frag(web))));
  const n = removedNodes(original, native);
  const w = removedNodes(original, web);
  const sn = surviving(base, native, peer, [marker, trailingMarker]);
  const sw = surviving(base, web, peer, [marker, trailingMarker]);
  expect(n).toEqual(w);
  expect(deletedItemClocks(base, native)).toEqual(deletedItemClocks(base, web));
  expect(sn).toEqual(sw);
  if (_name.includes("two shifted")) expect(sn).toEqual({ forward: [trailingMarker], reverse: [trailingMarker] });
  else expect(sn).toEqual({ forward: [marker], reverse: [marker] });
});

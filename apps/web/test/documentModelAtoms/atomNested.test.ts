// atoms in nested containers (blockquote, list item) and Backspace into a list.
import { type Node as PMNode } from "@tiptap/pm/model";
import { expect, test, vi } from "vitest";
import { originalNodes, removedNodes } from "../../../mobile/test/runtime/documentStructureFixtures";
import { apply, bindDocument, blocksInOrder, clone, enter, listBackspace, normalizedWire, schema, serialized, webPeer } from "../documentModelHarness";
import type { EditIntent } from "../../../../packages/document-model/src/index";

import { frag, para as p, peerEdit, survivingMarkers } from "./fixtures";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
const li = (...c: PMNode[]) => schema.node("listItem", null, c);
const ul = (...c: PMNode[]) => schema.node("bulletList", null, c);
const quote = (...c: PMNode[]) => schema.node("blockquote", null, c);

type Case = { name: string; doc: PMNode[]; native: (blocks: ReturnType<typeof flat>) => EditIntent; web: (view: ReturnType<typeof webPeer>) => void };
const flat = (model: ReturnType<typeof bindDocument>) => blocksInOrder(model.project().blocks).filter((block) => block.name === "paragraph");
const posOfParagraph = (doc: PMNode, n: number) => {
  let found = -1;
  let i = 0;
  doc.descendants((node, pos) => {
    if (node.type.name === "paragraph") {
      if (i++ === n) found = pos;
    }
    return found < 0;
  });
  return found;
};
const cases: Case[] = [];
for (const [spec, offset] of [
  ["abAcd", 2],
  ["abAcd", 3],
  ["aAbBc", 2],
  ["Acd", 1],
  ["abA", 2],
  ["aHbHc", 2],
] as [string, number][]) {
  for (const [ctx, wrap] of [
    ["quote", (x: PMNode) => [quote(x, p("q2"))]],
    ["item", (x: PMNode) => [ul(li(x), li(p("next")))]],
    ["item-last", (x: PMNode) => [ul(li(p("prev")), li(x))]],
    ["item-only", (x: PMNode) => [ul(li(x))]],
  ] as [string, (x: PMNode) => PMNode[]][]) {
    cases.push({
      name: `split ${spec}@${offset} in ${ctx}`,
      doc: wrap(p(spec)),
      native: (b) => ({ type: "splitBlock", block: b[0].ref, offset }),
      web: (view) => view.dispatch(enter(view.state, posOfParagraph(view.state.doc, 0) + 1 + offset)!),
    });
  }
}
for (const [a, b] of [
  ["ab", "Acd"],
  ["abA", "cd"],
  ["A", "cd"],
  ["ab", "A"],
  ["aA", "Bb"],
]) {
  cases.push({
    name: `Backspace ${b} into list ending ${a}`,
    doc: [ul(li(p(a))), p(b), p("after")],
    native: (bl) => ({ type: "backspaceAtBlockStart", block: bl[1].ref }),
    web: (view) => {
      const pos = posOfParagraph(view.state.doc, 1) + 1;
      if (!listBackspace(view, pos)) throw new Error("web list backspace declined");
    },
  });
  cases.push({
    name: `join ${a}+${b} inside quote`,
    doc: [quote(p(a), p(b))],
    native: (bl) => ({ type: "joinBlocks", block: bl[0].ref, next: bl[1].ref }),
    web: (view) => view.dispatch(view.state.tr.join(posOfParagraph(view.state.doc, 1))),
  });
}

for (const c of cases) {
  test(c.name, () => {
    const base = serialized(schema.node("doc", null, c.doc), 19);
    const original = originalNodes(base);
    const native = clone(base, 20);
    const web = clone(base, 21);
    const peer = clone(base, 30);
    const markers = peerEdit(peer);
    const model = bindDocument(frag(native));
    const view = webPeer(web);
    try {
      expect(apply(model, c.native(flat(model)))).toMatchObject({ ok: true });
      c.web(view);
      const n = removedNodes(original, native);
      const w = removedNodes(original, web);
      const kept = survivingMarkers(base, native, peer, markers);
      expect(normalizedWire(frag(native))).toEqual(normalizedWire(frag(web)));
      expect(n.filter((path) => !w.includes(path))).toEqual([]);
      expect(survivingMarkers(base, web, peer, markers).filter((marker) => !kept.includes(marker))).toEqual([]);
    } finally {
      view.destroy();
      model.destroy();
      for (const doc of [base, native, web, peer]) doc.destroy();
    }
  });
}

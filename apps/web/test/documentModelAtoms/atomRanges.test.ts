// every replace/delete range over paragraphs mixing astral text,
// combining sequences, adjacent atoms, marks, atoms at both ends. Native vs the real web binding.
import { type Node as PMNode } from "@tiptap/pm/model";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { originalNodes, removedNodes } from "../../../mobile/test/runtime/documentStructureFixtures";
import { apply, bindDocument, clone, normalizedWire, range, schema, serialized, webPeer, ySyncPluginKey } from "../documentModelHarness";

import { survivingMarkers } from "./fixtures";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
const frag = (doc: Y.Doc) => doc.getXmlFragment("default");
const A = () => schema.node("pageLink", { pageId: "a", title: "A" });
const B = () => schema.node("userMention", { id: "m", userId: "u", name: "U", by: "w" });
const M = () => schema.node("mathInline", { latex: "x^2" });
const bold = schema.mark("bold");
const t = (s: string, marks = [] as ReturnType<typeof schema.mark>[]) => schema.text(s, marks);

const shapes: Record<string, () => PMNode[]> = {
  astral: () => [t("😀"), A(), t("é"), B(), M(), t("x😀")],
  edges: () => [A(), t("ab"), B()],
  only: () => [A()],
  run: () => [A(), B(), M()],
  marked: () => [t("ab", [bold]), A(), t("cd", [bold]), B(), t("ef")],
  mixedMarks: () => [t("a"), t("b", [bold]), A(), t("c", [bold]), t("d")],
};
const surrogateInside = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  const p = s.charCodeAt(i - 1);
  return c >= 0xdc00 && c <= 0xdfff && p >= 0xd800 && p <= 0xdbff;
};

for (const [name, make] of Object.entries(shapes)) {
  test(`${name}: offsets and selections agree with y-tiptap`, () => {
    const doc = serialized(schema.node("doc", null, [schema.node("paragraph", null, make())]), 19);
    const model = bindDocument(frag(doc));
    const view = webPeer(doc);
    const mapping = ySyncPluginKey.getState(view.state)!.binding.mapping;
    const block = model.project().blocks[0];
    expect(block.kind).toBe("text-block");
    if (block.kind !== "text-block") return;
    expect(block.length).toBe(view.state.doc.child(0).content.size);
    for (let o = 0; o <= block.length; o++) {
      const sel = model.createSelection(range(block.ref, o));
      if (!sel) continue;
      const rel = Y.decodeRelativePosition(Buffer.from(sel.anchor, "base64"));
      expect(relativePositionToAbsolutePosition(doc, frag(doc), rel, mapping), `offset ${o}`).toBe(o + 1);
      const web = Buffer.from(Y.encodeRelativePosition(absolutePositionToRelativePosition(o + 1, frag(doc), mapping))).toString("base64");
      expect(model.resolveSelection({ anchor: web, head: web })).toEqual(range(block.ref, o));
    }
    model.destroy();
    view.destroy();
    doc.destroy();
  });

  test(`${name}: every replace/delete range matches the web`, () => {
    const pdoc = schema.node("doc", null, [schema.node("paragraph", null, make()), schema.node("paragraph", null, t("tail"))]);
    const textContent = pdoc.child(0).textBetween(0, pdoc.child(0).content.size, undefined, "￼");
    const failures: string[] = [];
    let ran = 0;
    for (let from = 0; from <= textContent.length; from++)
      for (let to = from; to <= textContent.length; to++)
        for (const text of ["", "Z", "😀"]) {
          if (surrogateInside(textContent, from) || surrogateInside(textContent, to)) continue;
          if (from === to && !text) continue;
          const base = serialized(pdoc, 19);
          const original = originalNodes(base);
          const native = clone(base, 20);
          const web = clone(base, 21);
          const model = bindDocument(frag(native));
          const view = webPeer(web);
          try {
            const r = apply(model, { type: "replaceText", range: range(model.project().blocks[0].ref, from, to), text });
            view.dispatch(view.state.tr.insertText(text, from + 1, to + 1));
            ran++;
            const tag = `[${from},${to}) ${JSON.stringify(text)}`;
            if (!r.ok) {
              failures.push(`${tag} refused ${r.reason}`);
              continue;
            }
            if (JSON.stringify(normalizedWire(frag(native))) !== JSON.stringify(normalizedWire(frag(web))))
              failures.push(`${tag} wire native=${JSON.stringify(normalizedWire(frag(native)))} web=${JSON.stringify(normalizedWire(frag(web)))}`);
            const peer = clone(base, 30);
            const markers: string[] = [];
            let k = 0;
            peer.transact(() =>
              (frag(peer).get(0) as Y.XmlElement).toArray().forEach((c) => {
                if (c instanceof Y.XmlText) {
                  const m = String.fromCharCode(0x2460 + k++);
                  c.insert(c.length, m);
                  c.insert(0, m.toLowerCase() + "\u2063");
                  markers.push(m);
                } else if (c instanceof Y.XmlElement) {
                  const m = `T${k++}`;
                  c.setAttribute(c.nodeName === "mathInline" ? "latex" : c.nodeName === "userMention" ? "name" : "title", m);
                  markers.push(m);
                }
              }),
            );
            const nativeMarkers = survivingMarkers(base, native, peer, markers);
            const lost = survivingMarkers(base, web, peer, markers).filter((marker) => !nativeMarkers.includes(marker));
            if (lost.length) failures.push(`${tag} peer edits lost only by native: ${lost}`);
            peer.destroy();
            const n = removedNodes(original, native);
            const w = removedNodes(original, web);
            const extra = n.filter((p) => !w.includes(p));
            if (extra.length) failures.push(`${tag} native-only removed ${extra}`);
          } finally {
            model.destroy();
            view.destroy();
            for (const d of [base, native, web]) d.destroy();
          }
        }
    expect(ran).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  });
}

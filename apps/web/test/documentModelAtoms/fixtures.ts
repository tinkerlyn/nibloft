import type { Node as PMNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { expect } from "vitest";
import { clone, schema } from "../documentModelHarness";

export const frag = (doc: Y.Doc) => doc.getXmlFragment("default");
export const contexts = { alone: [[], []], tail: [[], ["tail"]], lead: [["lead"], []], both: [["lead"], ["tail"]] } as const;

/** Lowercase letters are text, A and B are page links, M is math and H is hardBreak. */
export function para(spec: string) {
  const content: PMNode[] = [];
  let pending = "";
  const flush = () => {
    if (pending) content.push(schema.text(pending));
    pending = "";
  };
  for (const ch of spec) {
    const atom =
      ch === "A" || ch === "B"
        ? schema.node("pageLink", { pageId: ch.toLowerCase(), title: ch })
        : ch === "M"
          ? schema.node("mathInline", { latex: "x" })
          : ch === "H"
            ? schema.node("hardBreak")
            : null;
    if (atom) {
      flush();
      content.push(atom);
    } else {
      pending += ch;
    }
  }
  flush();
  return schema.node("paragraph", null, content);
}

export function peerEdit(doc: Y.Doc) {
  const markers: string[] = [];
  const walk = (el: Y.XmlFragment) =>
    el.toArray().forEach((child) => {
      if (child instanceof Y.XmlText) {
        const marker = String.fromCharCode(0x2460 + markers.length);
        child.insert(child.length, marker);
        markers.push(marker);
      } else if (child instanceof Y.XmlElement) {
        if (child.nodeName === "pageLink") {
          const marker = `T${markers.length}`;
          child.setAttribute("title", marker);
          markers.push(marker);
        }
        walk(child);
      }
    });
  doc.transact(() => walk(frag(doc)));
  return markers;
}

export function survivingMarkers(base: Y.Doc, editor: Y.Doc, peer: Y.Doc, markers: readonly string[]) {
  const vector = Y.encodeStateVector(base);
  const deltas = [Y.encodeStateAsUpdate(editor, vector), Y.encodeStateAsUpdate(peer, vector)];
  const results = [deltas, deltas.slice().reverse()].map((order) => {
    const merged = clone(base, 40);
    try {
      for (const update of order) Y.applyUpdate(merged, update);
      const content = frag(merged).toString();
      return markers.filter((marker) => content.includes(marker));
    } finally {
      merged.destroy();
    }
  });
  expect(results[0]).toEqual(results[1]);
  return results[0];
}

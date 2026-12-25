import { expect } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type Written } from "../src/index";
import { body, open, pageOf, type Node, type Part } from "./ranges-fixture";
import { idsOf, units } from "./written-fixture";

/** Letters for a page: with every one the same, a guess by comparing text would go wrong. */
export const PAGES = {
  "every letter another one": () => {
    let next = 0x4e00;
    return () => String.fromCharCode(next++, next++, next++);
  },
  "every line the same": () => () => "aba",
};
/** A page with other words in it; `words`: those it had, in order. */
export function reworded(nodes: readonly Node[], word: () => string) {
  const words: string[] = [];
  const again = ([name, attrs, ...content]: Node): Node => [
    name,
    attrs,
    ...content.map((part): Part => {
      if (typeof part !== "string") return "text" in part ? part : again(part);
      words.push(part);
      return word();
    }),
  ];
  return { nodes: nodes.map(again), words };
}

/** A page with a model and an undo history, that says what each edit told of itself, and what each unit stands for since. */
export function scene(nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const fragment = body(doc);
  const model = bindDocument(fragment, undefined, { trailingParagraph: true });
  const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  let wrote: (Written | undefined)[] = [];
  doc.on("afterTransaction", (transaction: Y.Transaction) => wrote.push(writtenBy(fragment, transaction)));
  const ids = () => [...units(doc).keys()];
  /** What each unit stands for, as told. */
  const stands = new Map<string, string>();
  return {
    doc,
    model,
    history,
    ids,
    shows: () => [...units(doc).values()].join(""),
    told(act: () => void) {
      wrote = [];
      act();
      expect(wrote).toHaveLength(1);
      const [written] = wrote;
      expect(written).toBeDefined();
      for (const copy of written!.copies) {
        const sources = idsOf({ ...copy, ...copy.source });
        for (const [at, id] of idsOf(copy).entries()) stands.set(id, stands.get(sources[at]!) ?? sources[at]!);
      }
      return written!;
    },
    places: () => ids().map((id) => stands.get(id) ?? id),
  };
}

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type Written } from "../src/index";
import { body, BETWEEN, bullets, FAMILIES, item, open, p, pageOf, quote, textBlocks, type Node, type Part } from "./ranges-fixture";
import { idOf, idsOf, units } from "./written-fixture";

/**
 * What an edit across blocks tells of itself (`writtenBy`), for the records a strict update is judged by: what was typed,
 * which units are copies of the rest of the last block and of what moved up with it, and that all else is a removal. Each
 * runs on a page of different letters and on one of the same shape where every line is the same, on which a guess by
 * comparing text would go wrong.
 */

const PAGES = {
  "every letter another one": () => {
    let next = 0x4e00;
    return () => String.fromCharCode(next++, next++, next++);
  },
  "every line the same": () => () => "aba",
};
/** A page with other words in it; `words`: those it had, in order. */
function reworded(nodes: readonly Node[], word: () => string) {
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

function scene(nodes: Node[]) {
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

function check(nodes: Node[], [first, start]: [number, number], [last, end]: [number, number], text: string) {
  const { doc, model, history, ids, shows, told, places } = scene(nodes);
  const blocks = textBlocks(model);
  const before = ids();
  const line = blocks.map(({ length }) => length);
  const upTo = (index: number) => line.slice(0, index).reduce((sum, length) => sum + length, 0);
  const [from, to] = [upTo(first) + start, upTo(last) + end];
  const shown = shows();
  const clock = Y.getState(doc.store, doc.clientID);
  const range = { from: { block: blocks[first]!.ref, offset: start }, to: { block: blocks[last]!.ref, offset: end } };
  const written = told(() => expect(model.apply({ type: "replaceAcrossBlocks", ...range, text }, model.project().revision)).toMatchObject({ ok: true }));
  expect(shows()).toBe(shown.slice(0, from) + text + shown.slice(to));
  // The typed text is told as typed, at the place it was typed at, and every one of its units was inserted.
  const typed = written.typed.flatMap(idsOf);
  expect(typed).toEqual(ids().slice(from, from + text.length));
  expect(written.typed.every(({ inserted }) => inserted)).toBe(true);
  // Each other unit stands for the one the page had at that place, and every new one that is not typed is told as a copy.
  const left = [...before.slice(0, from), ...before.slice(to)];
  const now = places();
  expect([...now.slice(0, from), ...now.slice(from + text.length)]).toEqual(left);
  const copied = new Set(written.copies.flatMap(idsOf));
  const inserted = ids().filter((id) => Number(id.split(":")[1]) >= clock && id.startsWith(`${doc.clientID}:`));
  expect(new Set([...typed, ...copied])).toEqual(new Set(inserted));
  expect([written.gone, written.undone]).toEqual([[], false]);
  // What went is told as a removal: no copy stands for it.
  const gone = new Set(before.slice(from, to));
  expect(written.copies.flatMap((copy) => idsOf({ ...copy, ...copy.source })).filter((id) => gone.has(id))).toEqual([]);

  const undone = told(() => history.undo());
  expect(undone.undone).toBe(true);
  expect([shows(), places()]).toEqual([shown, before]);
  told(() => history.redo());
  expect(shows()).toBe(shown.slice(0, from) + text + shown.slice(to));
  // Text typed and undone comes back as a copy of the units that were typed.
  expect(places()).toEqual([...left.slice(0, from), ...typed, ...left.slice(from)]);
  model.destroy();
  history.destroy();
}

describe.each(Object.entries(PAGES))("%s", (_, letters) => {
  it.each(Object.keys(FAMILIES))("typed, copied and removed are told apart: %s first", (first) => {
    for (const last of Object.keys(FAMILIES)) {
      for (const middle of [undefined, "divider", "nested bullet", "quote"]) {
        const lines = [p("x"), FAMILIES[first]!("alpha"), ...(middle ? [BETWEEN[middle]!("middle")] : []), FAMILIES[last]!("omega"), p("x")];
        const { nodes, words } = reworded(lines, letters());
        for (const [start, end] of [
          [1, 1],
          [0, 1],
          [3, 0],
          [0, 3],
        ] as const)
          for (const text of ["", "ab"]) check(nodes, [words.indexOf("alpha"), start], [words.indexOf("omega"), end], text);
      }
    }
  });
});

it("a mention in the range is told as removed, and one after it as a copy", () => {
  const mention: Node = ["userMention", { id: "m", userId: "u", name: "Ann", by: "v" }];
  const doc = open(pageOf(p("ab", mention), quote(p(mention)), bullets(item(p("ab", mention, "c")))));
  const model = bindDocument(body(doc));
  let written: Written | undefined;
  doc.on("afterTransaction", (transaction: Y.Transaction) => void (written = writtenBy(body(doc), transaction)));
  const [first, , last] = textBlocks(model);
  const rest = body(doc).get(2) as Y.XmlElement;
  const nodes = ((rest.get(0) as Y.XmlElement).get(0) as Y.XmlElement).toArray() as (Y.XmlElement | Y.XmlText)[];
  const [atom, letter] = [nodes[1]!._item!.id, (nodes[2] as Y.XmlText)._start!.id];
  const range = { from: { block: first!.ref, offset: 1 }, to: { block: last!.ref, offset: 2 } };
  expect(model.apply({ type: "replaceAcrossBlocks", ...range, text: "" }, model.project().revision)).toMatchObject({ ok: true });
  expect(written!.typed).toEqual([]);
  expect(written!.copies.map(({ source, len }) => [idOf(source.client, source.clock), len])).toEqual(
    [atom, letter].map(({ client, clock }) => [idOf(client, clock), 1]),
  );
});

import { expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, DOCUMENT_FIELD, writtenBy, type Block, type EditIntent, type Written } from "../src/index";
import { flat, idsOf, isText, joinedInList, range, units } from "./written-fixture";

/**
 * `writtenBy` lines units up by their order. An edit that changed the order in a way it does not know would be told
 * wrongly where letters repeat, and nothing in it could notice. So each edit that can move content runs at every block of
 * every small page, on two pages of the same shape: one where every letter is another one, which shows where each went,
 * and one where all lines are equal, where what is told is held against that.
 *
 * `WRITTEN_PAGES=4,2` takes every page of up to 4 lines, nested 2 deep, also with quotes (about 20 times as many).
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;

/** A line, or a quote or a list with what it holds. */
type Shape = "line" | { quote: Shape[] } | { list: Shape[][] };
const upTo = (count: number) => Array.from({ length: count }, (_, index) => index + 1);
/** Every sequence of parts that hold as many lines together. */
function sequences<T>(lines: number, part: (lines: number) => T[]): T[][] {
  return upTo(lines).flatMap((first) =>
    part(first).flatMap((head) => (first === lines ? [[head]] : sequences(lines - first, part).map((rest) => [head, ...rest]))),
  );
}
const blocksOf = (lines: number, depth: number, quotes: boolean): Shape[] => [
  ...(lines === 1 ? ["line" as const] : []),
  ...(depth && quotes ? pagesOf(lines, depth - 1, quotes).map((quote) => ({ quote })) : []),
  ...(depth ? sequences(lines, (count) => itemsOf(count, depth - 1, quotes)).map((list) => ({ list })) : []),
];
const itemsOf = (lines: number, depth: number, quotes: boolean): Shape[][] =>
  lines === 1 ? [["line"]] : pagesOf(lines - 1, depth, quotes).map((rest) => ["line", ...rest]);
const pagesOf = (lines: number, depth: number, quotes: boolean): Shape[][] => sequences(lines, (count) => blocksOf(count, depth, quotes));

/** A page of a shape, by client 1. `letters`: two for each line. */
function stateOf(page: readonly Shape[], letters: () => string): Uint8Array {
  const element = (name: string, children: (Y.XmlElement | Y.XmlText)[]) => {
    const node = new Y.XmlElement(name);
    node.insert(0, children);
    return node;
  };
  const make = (shape: Shape): Y.XmlElement => {
    if (shape === "line") return element("paragraph", [new Y.XmlText(letters())]);
    if ("quote" in shape) return element("blockquote", shape.quote.map(make));
    return element(
      "bulletList",
      shape.list.map((item) => element("listItem", item.map(make))),
    );
  };
  const doc = new Y.Doc({ gc: false });
  doc.clientID = 1;
  doc.getXmlFragment(DOCUMENT_FIELD).insert(0, page.map(make));
  return Y.encodeStateAsUpdate(doc);
}

function open(state: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, state);
  doc.clientID = 9;
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  const model = bindDocument(fragment, undefined, { trailingParagraph: true });
  const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  let wrote: (Written | undefined)[] = [];
  doc.on("afterTransaction", (transaction: Y.Transaction) => wrote.push(writtenBy(fragment, transaction)));
  const ids = () => [...units(doc).keys()];
  /** What each unit stands for, as told. */
  let stands = new Map(ids().map((id) => [id, id]));
  return {
    model,
    history,
    blocks: () => model.project().blocks,
    ids,
    letters: () => [...units(doc).values()],
    /** What stands at each place of the page after an action, as told; undefined if nothing is. */
    after(act: () => unknown): (string | undefined)[] | undefined {
      wrote = [];
      act();
      if (wrote.includes(undefined)) return undefined;
      for (const copy of wrote.flatMap((written) => written!.copies)) {
        const sources = idsOf({ ...copy, ...copy.source });
        for (const [at, id] of idsOf(copy).entries()) stands.set(id, stands.get(sources[at]!)!);
      }
      return ids().map((id) => stands.get(id));
    },
    /** Goes on from what is known to stand at each place, where nothing was told. */
    know: (places: readonly string[]) => void (stands = new Map([...stands, ...ids().map((id, at) => [id, places[at]!] as const)])),
    close() {
      history.destroy();
      model.destroy();
    },
  };
}

/** The edits that can move what is on a page, at one of its blocks. */
function editsAt(all: readonly Block[], index: number): EditIntent[] {
  const { ref: block, name } = all[index]!;
  const edits: EditIntent[] = [
    { type: "deleteBlock", block },
    { type: "moveBlock", block, direction: "up" },
    { type: "moveBlock", block, direction: "down" },
    ...all.slice(index + 1).map(({ ref: to }) => ({ type: "moveBlock", block, to, direction: "up" }) as const),
  ];
  if (name === "bulletList") edits.push({ type: "convertToList", block, listType: "orderedList" }, { type: "convertToList", block, listType: "taskList" });
  if (name === "listItem") edits.push({ type: "indentListItem", block }, { type: "outdentListItem", block });
  if (!isText(all[index]!)) return edits;
  const next = all.slice(index + 1).find(isText);
  if (next) edits.push({ type: "joinBlocks", block, next: next.ref });
  return [
    ...edits,
    { type: "backspaceAtBlockStart", block },
    { type: "splitBlock", block, offset: 0 },
    { type: "splitBlock", block, offset: 1 },
    { type: "splitBlock", block, offset: 2 },
    { type: "setBlockType", block, blockType: "heading" },
    { type: "convertToList", block, listType: "bulletList" },
    { type: "convertToList", block, listType: "taskList" },
    { type: "wrapInQuote", block },
    { type: "liftFromQuote", block },
    { type: "replaceText", range: range(block, 0, 1), text: "" },
  ];
}

it("only a move and Backspace after a list change the order of a page, and what is told is right there too", () => {
  const [lines, depth] = (env.WRITTEN_PAGES ?? "").split(",").map(Number);
  const pages = depth
    ? upTo(lines!).flatMap((count) => pagesOf(count, depth, true))
    : [...upTo(4).flatMap((count) => pagesOf(count, 2, false)), ...upTo(3).flatMap((count) => pagesOf(count, 1, true))];
  const totals = { edits: 0, reordered: 0, moved: 0, untold: 0 };
  for (const page of pages) {
    let next = 0x4e00;
    const different = stateOf(page, () => String.fromCharCode(next++, next++));
    const equal = stateOf(page, () => "ab");
    const first = open(different);
    const count = flat(first.blocks()).length;
    first.close();
    for (let index = 0; index < count; index++) {
      for (let kind = 0; ; kind++) {
        const twins = [open(different), open(equal)] as const;
        const [shows] = twins;
        const at = shows.letters();
        const edits = twins.map((twin) => editsAt(flat(twin.blocks()), index)[kind]);
        const edit = edits[0];
        const holds = (what: string, value: unknown, expected: unknown) =>
          expect(value, `${what}: ${JSON.stringify(edit)} at block ${index} of ${JSON.stringify(page)}`).toEqual(expected);
        const joins = edit?.type === "backspaceAtBlockStart" && !!joinedInList(shows.blocks(), edit.block);
        const moves = edit?.type === "moveBlock";
        const before = twins.map((twin) => twin.ids());
        const told = twins.map((twin, which) => edits[which] && twin.after(() => twin.model.apply(edits[which]!, twin.model.project().revision)));
        /** Where each unit was before. */
        const from = shows.letters().map((letter) => at.indexOf(letter));
        const reorders = from.some((place, now) => now > 0 && place < from[now - 1]!);
        if (reorders) holds("only these edits change the order", joins || moves, true);
        totals.edits++;
        totals[moves ? "moved" : "reordered"] += Number(reorders);
        for (const [which, twin] of twins.entries()) {
          if (!edit) continue;
          const places = from.map((place) => before[which]![place]!);
          holds("what stands at each place", told[which], places);
          if (!twin.history.undoStack.length) continue;
          for (const [name, now] of [
            ["undo", before[which]!],
            ["redo", places],
          ] as const) {
            const again = twin.after(() => twin.history[name]());
            if (again) holds(`what stands at each place after its ${name}`, again, now);
            else {
              holds(`its ${name} is told where every letter is another one`, twin === shows, false);
              totals.untold++;
              twin.know(now);
            }
          }
        }
        for (const twin of twins) twin.close();
        if (!edit) break;
      }
    }
  }
  if (env.WRITTEN_PAGES) console.log(`${pages.length} pages: ${JSON.stringify(totals)}`);
  // The pages hold what they are there for.
  expect(Math.min(totals.reordered, totals.moved, totals.untold)).toBeGreaterThan(0);
}, 1_200_000);

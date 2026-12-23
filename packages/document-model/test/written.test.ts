import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type EditIntent, type UnitRange, type Written } from "../src/index";
import { noteMeaning, repairReport } from "../src/written";
import { base, field, ipad, pull, replica } from "./moves-fixture";
import { idsOf, range, units } from "./written-fixture";

/** What one edit wrote (`writtenBy`), case by case. The random walks are in written.random.test.ts and written.moves.test.ts. */

/** An editor of some paragraphs that client 1 wrote; its own edits are client 9's. */
const editor = (...paragraphs: string[]) => editorOf(replica(base(...paragraphs), false));
function editorOf(doc: Y.Doc) {
  doc.clientID = 9;
  const fragment = doc.getXmlFragment(field);
  const model = bindDocument(fragment);
  const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  let wrote: (Written | undefined)[] = [];
  doc.on("afterTransaction", (transaction: Y.Transaction) => wrote.push(writtenBy(fragment, transaction)));
  const shows = units(doc, true);
  const shown = (ranges: readonly UnitRange[]) =>
    ranges.map((part) =>
      idsOf(part)
        .map((id) => shows.get(id) ?? "?")
        .join(""),
    );
  return {
    doc,
    history,
    ref: (index: number) => model.project().blocks[index]!.ref,
    /** What an action's transactions wrote, in characters: each range of units, and for a copy what its source shows. */
    told(act: () => unknown) {
      wrote = [];
      act();
      for (const [id, character] of units(doc, true)) shows.set(id, character);
      return wrote.map(
        (written) =>
          written && {
            typed: shown(written.typed),
            copies: shown(written.copies),
            from: written.copies.map(({ source }) => `${source.client}:${source.clock}`),
            ...(written.typed.some(({ inserted }) => !inserted) ? { equal: shown(written.typed.filter(({ inserted }) => !inserted)) } : {}),
            ...(written.undone ? { undone: true } : {}),
          },
      );
    },
    apply: (intent: EditIntent) => expect(model.apply(intent, model.project().revision)).toMatchObject({ ok: true }),
  };
}
const nothing = { typed: [], copies: [], from: [] };

describe("an edit tells", () => {
  it("text typed, and nothing else of its line", () => {
    const page = editor("hello world");
    expect(page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 5), text: " big" }))).toEqual([{ ...nothing, typed: [" big"] }]);
  });

  it("text typed over a selection, also where letters stay", () => {
    const page = editor("hello world");
    const told = page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 0, 5), text: "jolly" }));
    // The reconciler keeps a letter that fits: it shows a typed one, which got no unit of its own.
    expect(told[0]!.typed.join("")).toBe("jolly");
    expect(told[0]!.copies).toEqual([]);
  });

  it("a letter typed over an equal one that stays, which gets no unit", () => {
    const page = editor("cat");
    // Beside a hard break the line's nodes are reconciled, and an equal letter keeps its unit.
    page.apply({ type: "insertHardBreak", block: page.ref(0), offset: 3 });
    const told = page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 1, 2), text: "ab" }));
    expect(told).toEqual([{ ...nothing, typed: ["a", "b"], equal: ["a"] }]);
  });

  it("text typed over a line break whose letters stay: what follows is a copy, not the typing", () => {
    const page = editor("abab");
    page.apply({ type: "insertHardBreak", block: page.ref(0), offset: 2 });
    // The reconciler keeps the first "ab" for the typed one and writes the second one again.
    const [told] = page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 0, 3), text: "ab" }));
    expect(told).toMatchObject({ typed: ["ab"], equal: ["ab"], copies: ["ab"] });
  });

  it("a hard break", () => {
    const page = editor("ab");
    const [told] = page.told(() => page.apply({ type: "insertHardBreak", block: page.ref(0), offset: 1 }));
    expect(told!.typed).toEqual(["<hardBreak>"]);
  });

  it("the half of a line that Enter writes again, as copies of it", () => {
    const page = editor("hello world");
    // "hello world" is 1:2 to 1:12.
    expect(page.told(() => page.apply({ type: "splitBlock", block: page.ref(0), offset: 6 }))).toEqual([{ typed: [], copies: ["world"], from: ["1:8"] }]);
  });

  it("known limit: with a hard break in the line, Enter can leave the typed letters below and copy equal ones of someone else's above", () => {
    const start = replica(base("The placex"), false);
    start.clientID = 2;
    const model = bindDocument(start.getXmlFragment(field));
    model.apply({ type: "insertHardBreak", block: model.project().blocks[0]!.ref, offset: 9 }, model.project().revision);
    const page = editorOf(start);
    const theirs = [...units(page.doc)].slice(0, 9).map(([id]) => id);
    page.apply({ type: "replaceText", range: range(page.ref(0), 0), text: "The plan" });
    const typed = [...units(page.doc)].slice(0, 8).map(([id]) => id);
    const [told] = page.told(() => page.apply({ type: "splitBlock", block: page.ref(0), offset: 8 }));
    // The new line shows "The plan", of which seven letters stand for someone else's; the typed ones show "The pla" below.
    const [above, below] = [[...units(page.doc)].slice(0, 8), [...units(page.doc)].slice(8, 15)];
    expect(above.map(([, character]) => character).join("")).toBe("The plan");
    expect(told).toMatchObject({ typed: [] });
    expect([told!.from[0], theirs.includes(told!.from[0]!)]).toEqual([theirs[0], true]);
    expect(below.map(([id]) => id)).toEqual(typed.slice(0, 7));
  });

  it("the line a join writes again, as copies of it", () => {
    const page = editor("one", "two");
    expect(page.told(() => page.apply({ type: "backspaceAtBlockStart", block: page.ref(1) }))).toEqual([{ typed: [], copies: ["two"], from: ["1:7"] }]);
  });

  it("a deletion and a mark, which insert no unit", () => {
    const page = editor("hello world");
    expect(page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 0, 5), text: "" }))).toEqual([nothing]);
    expect(page.told(() => page.apply({ type: "toggleMark", range: range(page.ref(0), 1, 4), mark: "bold" }))).toEqual([nothing]);
  });

  it("what an undo and a redo write again, as copies of what was deleted", () => {
    const page = editor("one", "two");
    page.apply({ type: "deleteBlock", block: page.ref(1) });
    expect(page.told(() => page.history.undo())).toEqual([{ typed: [], copies: ["two"], from: ["1:7"], undone: true }]);
    page.apply({ type: "replaceText", range: range(page.ref(0), 3), text: "!" });
    expect(page.told(() => page.history.undo())).toEqual([nothing]);
    const [again] = page.told(() => page.history.redo());
    expect([again!.copies, again!.undone]).toEqual([["!"], true]);
  });
});

it("tells the edits of a line that holds every UTF-16 unit a text can, one by one", () => {
  // A pair's halves are units of their own: every high half before a low one, every low half after a high one.
  const pairs = Array.from({ length: 1024 }, (_, at) => String.fromCharCode(0xd800 + at, 0xdc00 + at)).join("");
  const rest = Array.from({ length: 0x10000 - 2048 }, (_, at) => String.fromCharCode(at < 0xd800 ? at : at + 2048)).join("");
  const page = editor(pairs + rest);
  const count = (ranges: readonly string[]) => ranges.join("").length;
  const [split] = page.told(() => page.apply({ type: "splitBlock", block: page.ref(0), offset: 2 }));
  expect(count(split!.copies)).toBeGreaterThan(0);
  const [join] = page.told(() => page.apply({ type: "backspaceAtBlockStart", block: page.ref(1) }));
  expect(count(join!.copies)).toBeGreaterThan(0);
  const [over] = page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 0, 2048), text: pairs }));
  expect(over!.typed.join("")).toBe(pairs);
  const [undo] = page.told(() => page.history.undo());
  expect(undo!.copies.join("")).toBe(pairs);
});

describe("an edit does not tell", () => {
  it("a unit something else wrote in a transaction of this document", () => {
    const page = editor("one");
    const text = (page.doc.getXmlFragment(field).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    expect(page.told(() => text.insert(3, "!"))).toEqual([undefined]);
  });

  it("an edit that wrote something else than it says, or more", () => {
    const doc = replica(base("one", "two"), false);
    const fragment = doc.getXmlFragment(field);
    const paragraph = (index: number) => fragment.get(index) as Y.XmlElement;
    const text = (index: number) => paragraph(index).get(0) as Y.XmlText;
    const told = (act: (transaction: Y.Transaction) => void) => {
      let written: Written | undefined;
      doc.once("afterTransaction", (transaction: Y.Transaction) => (written = writtenBy(fragment, transaction)));
      doc.transact(act);
      return written;
    };
    const typing = (typed: string, length = 0) => ({ kind: "typed" as const, block: paragraph(0) as Y.AbstractType<unknown>, offset: 0, length, text: typed });
    const replace = (typed: string) => {
      text(0).delete(0, 1);
      text(0).insert(0, typed);
    };
    expect(told((transaction) => (noteMeaning(transaction, typing("x", 1)), replace("x")))).toMatchObject({ typed: [{ len: 1 }] });
    // Another letter, one more, one in another block, and typing past the end of its block.
    expect(told((transaction) => (noteMeaning(transaction, typing("x", 1)), replace("y")))).toBeUndefined();
    expect(told((transaction) => (noteMeaning(transaction, typing("x", 1)), replace("xy")))).toBeUndefined();
    expect(told((transaction) => (noteMeaning(transaction, typing("x", 1)), replace("x"), text(1).insert(0, "z")))).toBeUndefined();
    expect(told((transaction) => (noteMeaning(transaction, typing("x", 100)), replace("x")))).toBeUndefined();

    // A repair whose report leaves out what it wrote, or names units that do not show the same, or not as many.
    const copied = (count: number, clock = 2) => ({ sources: [{ client: 1, clock, len: count }] });
    const repair = (report: { sources: { client: number; clock: number; len: number }[] } | undefined, times = 1) =>
      told((transaction) => {
        const from = Y.getState(doc.store, doc.clientID);
        text(1).insert(0, "on");
        const { copied } = repairReport(transaction);
        if (report) for (let time = 0; time < times; time++) copied.push({ from, to: Y.getState(doc.store, doc.clientID), ...report });
      });
    expect(repair(copied(2))).toMatchObject({ copies: [{ len: 2, source: { client: 1, clock: 2 } }] });
    for (const report of [undefined, copied(1), copied(3), copied(2, 3)]) expect(repair(report)).toBeUndefined();
    // One that names what it wrote twice.
    expect(repair(copied(2), 2)).toBeUndefined();
  });

  it("anything of a transaction it cannot read, and it throws nothing into the edit", () => {
    const doc = replica(base("one", "two"), false);
    const model = bindDocument(doc.getXmlFragment(field));
    let asked = 0;
    const unreadable = {
      get _start() {
        asked++;
        throw new Error("unreadable");
      },
    } as unknown as Y.XmlFragment;
    const told: unknown[] = [];
    doc.on("afterTransaction", (transaction: Y.Transaction) => told.push(writtenBy(unreadable, transaction), writtenBy(unreadable, transaction)));
    const { revision, blocks } = model.project();
    expect(model.apply({ type: "splitBlock", block: blocks[0]!.ref, offset: 1 }, revision)).toMatchObject({ ok: true });
    expect([told, asked]).toEqual([[undefined, undefined], 1]);
  });
});

describe("a repair tells", () => {
  it.each([
    ["a sentence", "Beta line, a whole sentence"],
    // Nearly as long as a move the tracker follows.
    ["98,000 characters", Array.from({ length: 9_800 }, (_, at) => `word ${String(at).padStart(5, "0")}`).join("")],
  ])("the copies that go because the text they came from is gone, each with it: %s", (_, line) => {
    const start = base("Alpha", line, "Omega");
    const server = replica(start);
    const device = ipad(start);
    const wrote: (Written | undefined)[] = [];
    pull(device, server);
    expect(device.model.apply({ type: "backspaceAtBlockStart", block: device.model.project().blocks[1]!.ref }, device.model.project().revision)).toMatchObject({
      ok: true,
    });
    // The same paragraph was deleted elsewhere: the iPad's copy of it goes.
    server.getXmlFragment(field).delete(1, 1);
    const before = units(device.doc, true);
    device.doc.on(
      "afterTransaction",
      (transaction: Y.Transaction) => transaction.local && wrote.push(writtenBy(device.doc.getXmlFragment(field), transaction)),
    );
    expect(pull(device, server)).toBe(true);
    expect(wrote).toHaveLength(1);
    const [written] = wrote;
    const texts = (ranges: readonly UnitRange[]) =>
      ranges
        .flatMap(idsOf)
        .map((id) => before.get(id))
        .join("");
    expect(texts(written!.gone) === line).toBe(true);
    expect(texts(written!.gone.map((copy) => ({ ...copy, ...copy.source }))) === line).toBe(true);
    expect(written!.gone.every(({ client, source }) => client === device.doc.clientID && source.client === 1)).toBe(true);
    expect([written!.typed, written!.copies]).toEqual([[], []]);
  });
});

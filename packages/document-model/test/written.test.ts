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
    /** A block of the document, or a block inside it. */
    ref(index: number, inside?: number) {
      const block = model.project().blocks[index]!;
      return inside !== undefined && block.kind === "block" ? block.children[inside]!.ref : block.ref;
    },
    ids: () => [...units(doc).keys()],
    text: () => [...units(doc).values()].join(""),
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
    /** The copies an edit tells, unit by unit: each unit with the one it stands for. */
    copied(intent: EditIntent) {
      wrote = [];
      this.apply(intent);
      const { copies } = wrote[0]!;
      const sources = copies.flatMap((copy) => idsOf({ ...copy, ...copy.source }));
      return copies.flatMap(idsOf).map((id, at) => [id, sources[at]]);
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

/** Someone else's paragraph: their text, a hard break or whatever else a paragraph can hold, and four letters. */
function withNode(text: string, node: unknown = new Y.XmlElement("hardBreak")) {
  const doc = replica(base(text, "Next"), false);
  doc.clientID = 2;
  const end = new Y.XmlText();
  end.insert(0, "aaaa");
  (doc.getXmlFragment(field).get(0) as Y.XmlElement).insert(1, [node as Y.XmlElement, end]);
  return editorOf(doc);
}

describe("where equal letters change places", () => {
  /** Units, each with the one it stands for. */
  const each = (units: string[], sources: string[]) => units.map((id, at) => [id, sources[at]]);

  it("Enter: the new line stands for what was typed, and the typed letters it left below for someone else's", () => {
    const page = withNode("The place");
    page.apply({ type: "replaceText", range: range(page.ref(0), 0), text: "The plan" });
    const before = page.ids();
    const [typed, theirs] = [before.slice(0, 8), before.slice(8, 17)];
    const copied = page.copied({ type: "splitBlock", block: page.ref(0), offset: 8 });
    expect(page.text()).toBe("The planThe place<hardBreak>aaaaNext");
    const [above, below] = [page.ids().slice(0, 8), page.ids().slice(8, 17)];
    // "The pla" below is what the person typed: the model kept it there, and deleted "n" and the other "The pla".
    expect(below).toEqual([...typed.slice(0, 7), ...theirs.slice(7)]);
    expect(copied).toEqual([...each(above, typed), ...each(typed.slice(0, 7), theirs)]);
  });

  it("a deletion: the letters that stay stand for the equal ones that went", () => {
    const page = withNode("The place ");
    page.apply({ type: "replaceText", range: range(page.ref(0), 10), text: "The plan" });
    const before = page.ids();
    const copied = page.copied({ type: "replaceText", range: range(page.ref(0), 0, 10), text: "" });
    expect(page.text()).toBe("The plan<hardBreak>aaaaNext");
    expect(page.ids().slice(0, 8)).toEqual([...before.slice(0, 7), before[17]]);
    expect(copied).toEqual(each(before.slice(0, 7), before.slice(10)));
  });

  it("a deleted line of a quote that has an equal one under it", () => {
    const doc = replica(base("Next"), false);
    const lines = ["milk", "milk"].map((text) => {
      const [line, node] = [new Y.XmlElement("paragraph"), new Y.XmlText()];
      node.insert(0, text);
      line.insert(0, [node]);
      return line;
    });
    const quote = new Y.XmlElement("blockquote");
    quote.insert(0, lines);
    doc.getXmlFragment(field).insert(0, [quote]);
    const page = editorOf(doc);
    const before = page.ids();
    const copied = page.copied({ type: "deleteBlock", block: page.ref(0, 0) });
    expect(page.ids()).toEqual([...before.slice(0, 4), ...before.slice(8)]);
    expect(copied).toEqual(each(before.slice(0, 4), before.slice(4)));
  });

  it("Backspace that joins a line with a nested list, above the rest of its item: the line is what moved", () => {
    const line = (content = "") => {
      const node = new Y.XmlElement("paragraph");
      if (content) node.insert(0, [new Y.XmlText(content)]);
      return node;
    };
    const block = (name: string, ...children: Y.XmlElement[]) => {
      const node = new Y.XmlElement(name);
      node.insert(0, children);
      return node;
    };
    for (const last of ["milk", "eggs"]) {
      const doc = new Y.Doc({ gc: false });
      const fragment = doc.getXmlFragment(field);
      fragment.insert(0, [block("bulletList", block("listItem", line("x"), block("bulletList", block("listItem", line("y"))), line("milk"))), line(last)]);
      const model = bindDocument(fragment);
      const [, , , moved] = [...units(doc).keys()].join(" ").match(/(\S+ ){2}((?:\S+ ){4})(.*)/)!;
      let written: Written | undefined;
      doc.on("afterTransaction", (transaction: Y.Transaction) => (written = writtenBy(fragment, transaction)));
      const { blocks, revision } = model.project();
      expect(model.apply({ type: "backspaceAtBlockStart", block: blocks[1]!.ref }, revision)).toMatchObject({ ok: true });
      expect([...units(doc).values()].join("")).toBe(`xy${last}milk`);
      expect(written!.copies.flatMap(({ source, len }) => idsOf({ ...source, len })).join(" ")).toBe(moved);
    }
  });

  it("text typed over a selection: nothing is told where an equal old letter keeps a typed one from its place", () => {
    const page = withNode("The place");
    const before = page.ids();
    // The old " pla" stands where the typed one belongs, and the new " pla" after it.
    expect(page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 0, 3), text: "The pla" }))).toEqual([undefined]);
    expect(page.text()).toBe("The pla place<hardBreak>aaaaNext");
    const now = page.ids();
    expect(now.slice(0, 7)).toEqual(before.slice(0, 7));
    expect(now.slice(7, 11).some((id) => before.includes(id))).toBe(false);
    expect(page.told(() => page.history.undo())).toEqual([undefined]);
    expect(page.told(() => page.history.redo())).toEqual([undefined]);
    // With every typed letter in its place, or shown there by an equal one, it is told.
    const other = withNode("The place");
    const told = other.told(() => other.apply({ type: "replaceText", range: range(other.ref(0), 0, 4), text: "Them" }));
    expect([other.text(), told]).toEqual(["Themplace<hardBreak>aaaaNext", [{ ...nothing, typed: ["The", "m"], equal: ["The"] }]]);
  });

  it("an undo ends it and a redo starts it again, and neither tells anything", () => {
    const page = withNode("The place");
    page.apply({ type: "replaceText", range: range(page.ref(0), 0), text: "The plan" });
    page.apply({ type: "splitBlock", block: page.ref(0), offset: 8 });
    for (let round = 0; round < 2; round++) {
      expect(page.told(() => page.history.undo())).toEqual([undefined]);
      expect(page.told(() => page.history.redo())).toEqual([undefined]);
    }
    expect(page.told(() => page.history.undo())).toEqual([undefined]);
    // The letters it brought back stand for themselves, so what a later step does with them is told.
    page.apply({ type: "splitBlock", block: page.ref(0), offset: 15 });
    expect(page.told(() => page.history.undo())).toMatchObject([{ undone: true }]);
  });

  it("an undo ends it too where the letters that went were typed in the same step, so Yjs brings none back", () => {
    const page = withNode("The place ");
    page.history.captureTimeout = Number.POSITIVE_INFINITY;
    page.apply({ type: "replaceText", range: range(page.ref(0), 10), text: "The plan" });
    page.apply({ type: "replaceText", range: range(page.ref(0), 0, 10), text: "" });
    expect(page.history.undoStack).toHaveLength(1);
    expect(page.told(() => page.history.undo())).toEqual([undefined]);
    expect(page.text()).toBe("The place <hardBreak>aaaaNext");
    expect(page.told(() => page.history.redo())).toEqual([undefined]);
  });
});

it.each([
  ["a map", () => new Y.Map()],
  ["an array", () => Y.Array.from(["a", "b"])],
  ["a text of another kind", () => new Y.Text("aa")],
  ["a fragment", () => new Y.XmlFragment()],
  ["a plain value", () => "a"],
])("counts %s in a line as one unit, as its offsets do", (_, make) => {
  // No editor writes one there. Every letter is the same, so only its place tells which was typed.
  const page = withNode("aaaa", make());
  const over = page.told(() => page.apply({ type: "replaceText", range: range(page.ref(0), 7, 8), text: "aa" }));
  expect(over).toEqual([{ ...nothing, typed: ["aa"] }]);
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

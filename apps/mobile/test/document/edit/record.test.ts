import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Written } from "../../../src/reuse/document";
import {
  decodeRecord,
  emptyRecord,
  encodeRecord,
  joinRecords,
  NO_UNIT,
  RECORD_LIMIT,
  recorded,
  recordOf,
  recordsAfterNaming,
  ROW_KINDS,
  TypedHere,
  UNKNOWN,
  type NamingMoves,
  type RecordedRow,
  type RowRecord,
} from "../../../src/document/edit/record";
import { hardBreak, type Edit } from "../../../src/document/input/protocol";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { contentDocument, point, range } from "./helpers";
import { idsOf, recordingEditor, unitsOf, type Attempt } from "./record-fixture";

/** A journal row's record (record.ts): what it tells, its check of itself, merging, and its stored form. */

const OWN = 7;
/** An editor of a page client 1 wrote (a text is a paragraph), whose edits come back as attempts. */
function editor(...blocks: (string | ContentNode)[]) {
  const attempts: Attempt[] = [];
  const page = recordingEditor(
    contentDocument(
      blocks.map((block) => (typeof block === "string" ? content.paragraph(null, block) : block)),
      OWN,
    ),
    (attempt) => attempts.push(attempt),
  );
  const shows = new Map<string, string>();
  return {
    get doc() {
      return page.context.doc;
    },
    ref: (index: number) => page.replica.blocks[index]!.ref,
    texts: () => page.replica.blocks.map((block) => ("runs" in block ? block.runs.map(({ text }) => text).join("") : "")),
    /** One edit, as an undo step of its own or (`goesOn`) as part of the last one. */
    edit(edit: Edit, goesOn = false): Attempt {
      if (!goesOn) page.pause();
      for (const [id, character] of unitsOf(page.context.doc, true)) shows.set(id, character);
      expect(page.batch(edit).acks).toMatchObject([{ status: "applied" }]);
      for (const [id, character] of unitsOf(page.context.doc, true)) shows.set(id, character);
      return attempts.at(-1)!;
    },
    /** What some ranges show: "." for a character without a unit, "?" for an unknown one. */
    shown: (ranges: RowRecord["typed"]) =>
      ranges.flatMap((part) => idsOf(part).map((id) => (part.clock === NO_UNIT ? "." : part.clock === UNKNOWN ? "?" : (shows.get(id) ?? "!")))).join(""),
  };
}
const unknown = (length: number) => [{ client: 0, clock: UNKNOWN, len: length }];

describe("what an attempt's record tells", () => {
  it("typing: the units that show it", () => {
    const page = editor("hello");
    const { record } = page.edit({ type: "insert", at: point(page.ref(0), 5), text: "!!" });
    expect(record).toEqual({ ...emptyRecord(), typed: [{ client: OWN, clock: expect.any(Number), len: 2 }] });
    expect(page.shown(record.typed)).toBe("!!");
  });

  it("Enter: a line break no unit shows, and the rest of the line as copies", () => {
    const page = editor("hello world");
    const { typed, record } = page.edit({ type: "split", at: point(page.ref(0), 6) });
    expect([typed, page.shown(record.typed), page.shown(record.copies), record.complete]).toEqual(["\n", ".", "world", true]);
    expect(record.copies.every(({ client, source }) => client === OWN && source.client === 1)).toBe(true);
  });

  it("a paste of lines with hard breaks, each unit at its place in the text", () => {
    const page = editor("hello");
    const text = `a${hardBreak}bc${hardBreak}${hardBreak}d\r\n\r\nefg\n${hardBreak}h`;
    const { record } = page.edit({ type: "paste", range: range(page.ref(0), 2), text });
    expect(record.complete).toBe(true);
    expect(page.shown(record.typed)).toBe(text.replace(/[\r\n]/g, "."));
  });

  it("a paste with its structure, each unit at its place in the text, wherever it goes", () => {
    const line = (...inline: ContentNode[]) => ({ type: "paragraph", content: inline });
    const mention = content.node("userMention", { userId: "u", name: "Ada" });
    const copied = [
      line(content.text("ab", "bold"), content.node("hardBreak"), mention, content.text("c")),
      content.node("horizontalRule"),
      line(),
      content.node("bulletList", {}, content.node("listItem", {}, line(content.text("d")), content.node("codeBlock", {}, content.text("e\n\nf")))),
      line(content.text("gh")),
    ];
    const text = `ab${hardBreak}\ufffcc\n\nd\ne${hardBreak}${hardBreak}f\ngh`;
    const paste = { type: "paste", text: "in plain text", fragment: JSON.stringify({ version: 1, openStart: 1, openEnd: 1, content: copied }) } as const;
    for (const [from, to] of [
      [0, 0],
      [2, 2],
      [2, 9],
      [5, 9],
    ] as const) {
      const page = editor("hello", "world");
      const at = (offset: number) => (offset < 6 ? point(page.ref(0), offset) : point(page.ref(1), offset - 6));
      const { typed, record } = page.edit({ ...paste, range: { from: at(from), to: at(to) } });
      expect([typed, record.complete]).toEqual([text, true]);
      // A divider and the breaks between lines have no unit; one of code is a newline character.
      expect(page.shown(record.typed)).toBe(text.replaceAll("\n", ".").replace("\ufffc", "<userMention>").replace(`e${hardBreak}${hardBreak}f`, "e\n\nf"));
      expect(page.edit({ type: "undo" }).record.complete).toBe(true);
      expect(page.texts()).toEqual(["hello", "world"]);
    }
    // Where its structure cannot go, its text is what was typed.
    const code = editor(content.node("codeBlock", {}, content.text("ab")));
    expect(code.edit({ ...paste, range: range(code.ref(0), 1) }).typed).toBe("in plain text");
  });

  it("in code every character has a unit, its line breaks and the spaces of Tab too", () => {
    const page = editor("above", content.node("codeBlock", {}, content.text("ab\ncd")));
    const over = { from: point(page.ref(0), 5), to: point(page.ref(1), 1) };
    const edits: [Edit, typed: string][] = [
      [{ type: "split", at: point(page.ref(1), 1) }, "\n"],
      [{ type: "insert", at: point(page.ref(1), 0), text: `x${hardBreak}` }, "x\n"],
      [{ type: "paste", range: range(page.ref(1), 0, 2), text: "1\r\n\t2\n" }, "1\n\t2\n"],
      [{ type: "indentCode", range: range(page.ref(1), 0, 4) }, "    "],
      [{ type: "outdentCode", range: range(page.ref(1), 0) }, ""],
      [{ type: "exitCode", at: point(page.ref(1), 0) }, ""],
      [{ type: "replace", range: over, text: "Z" }, "Z"],
    ];
    for (const [edit, text] of edits) {
      const { typed, record } = page.edit(edit);
      expect([typed, page.shown(record.typed), record.complete], edit.type).toEqual([text, text, true]);
    }
  });

  it("text that becomes code or stops being it is a copy, each hard break of a newline character and the other way round", () => {
    const page = editor(content.node("codeBlock", {}, content.text("ab\ncd")), "end");
    for (const blockType of ["paragraph", "codeBlock"] as const) {
      const { typed, record } = page.edit({ type: "setBlockType", at: point(page.ref(0), 0), blockType });
      expect([typed, record.complete, record.copies.reduce((total, { len }) => total + len, 0)]).toEqual(["", true, 5]);
    }
  });

  it("a paste over letters equal to its own, which change places in a later step", () => {
    // Found by the walk (record.random.test.ts): after the split, the line below starts with a letter of the line above.
    for (const [start, text] of [
      ["bcab", "bca\nbba"],
      ["abcab", "ab\nab\nab"],
      ["aaaa", "aa\na\naaa"],
    ] as const) {
      const page = editor(start);
      const { record } = page.edit({ type: "paste", range: range(page.ref(0), 0, 3), text });
      expect([record.complete, page.shown(record.typed).length]).toEqual([true, text.length]);
      expect(page.texts().join("\n")).toBe(text + start.slice(3));
    }
  });

  it("an undo: `back` for the copies of what the person typed here, also through copies, and not for someone else's", () => {
    const page = editor("one two", "three");
    page.edit({ type: "insert", at: point(page.ref(0), 4), text: "MINE " });
    // Enter writes "NE two" again: those copies are the person's typing as well.
    page.edit({ type: "split", at: point(page.ref(0), 6) });
    page.edit({ type: "delete", range: range(page.ref(1), 0, 6) });
    const { record } = page.edit({ type: "undo" });
    expect([page.shown(record.copies), page.shown(record.back), record.complete]).toEqual(["NE two", "NE ", true]);
    // Written again by a redo of the deletion and another undo, it is still theirs.
    page.edit({ type: "redo" });
    expect(page.shown(page.edit({ type: "undo" }).record.back)).toBe("NE ");
    page.edit({ type: "delete", range: range(page.ref(2), 0, 5) });
    const other = page.edit({ type: "undo" }).record;
    expect([page.shown(other.copies), other.back]).toEqual(["three", []]);
  });

  it("equal letters that change places: what was typed is where it shows, until an undo ends that", () => {
    const page = editor("The placex");
    page.edit({ type: "insert", at: point(page.ref(0), 9), text: hardBreak });
    const [typed] = page.edit({ type: "insert", at: point(page.ref(0), 0), text: "The plan" }).record.typed;
    // The typed "The pla" stays below, as someone else's; the line above is written again, as what was typed.
    const { record } = page.edit({ type: "split", at: point(page.ref(0), 8) });
    expect(page.texts()).toEqual(["The plan", `The place${hardBreak}x`]);
    expect(record.complete).toBe(true);
    expect(record.copies).toMatchObject([
      { len: 8, source: { client: OWN, clock: typed!.clock } },
      { client: OWN, clock: typed!.clock, len: 7, source: { client: 1 } },
    ]);
    expect(page.shown(record.copies)).toBe("The planThe pla");
    // Deleted and brought back, the letters above are the person's and those below are not.
    for (const [line, back] of [
      [0, "The"],
      [1, ""],
    ] as const) {
      page.edit({ type: "delete", range: range(page.ref(line), 0, 3) });
      expect(page.shown(page.edit({ type: "undo" }).record.back)).toBe(back);
    }
    expect(page.edit({ type: "undo" }).record).toMatchObject({ complete: false, typed: [] });
    expect(page.texts()).toEqual([`The planThe place${hardBreak}x`]);
  });

  it("an undo of one step that typed letters and had them change places: nothing complete, and no `back`", () => {
    // Yjs brings none of the typed letters back, as they were typed and deleted in the same step.
    const page = editor("The place x");
    page.edit({ type: "insert", at: point(page.ref(0), 10), text: hardBreak });
    page.edit({ type: "insert", at: point(page.ref(0), 10), text: "The plan" });
    expect(page.edit({ type: "delete", range: range(page.ref(0), 0, 10) }, true).record.complete).toBe(true);
    expect(page.edit({ type: "undo" }).record).toMatchObject({ complete: false, copies: [], back: [] });
    expect(page.texts()).toEqual([`The place ${hardBreak}x`]);
  });

  it("Backspace after a list, which moves what was typed up past an equal line: the copies are of what was typed", () => {
    const item = (...blocks: ContentNode[]) => content.node("bulletList", {}, content.node("listItem", {}, ...blocks));
    const line = (text: string) => content.paragraph(null, text);
    const page = editor(item(line("Shopping"), item(line("Bread ")), line("Buy milk")), "");
    const [typed] = page.edit({ type: "insert", at: point(page.ref(3), 0), text: "Buy milk" }).record.typed;
    const { record } = page.edit({ type: "joinBackward", at: point(page.ref(3), 0) });
    expect(page.texts().slice(0, 3)).toEqual(["Shopping", "Bread Buy milk", "Buy milk"]);
    expect(record).toMatchObject({ complete: true, copies: [{ len: 8, source: { client: OWN, clock: typed!.clock } }] });
  });

  it("text typed over a selection, where an equal old letter keeps a typed one from its place: not complete", () => {
    const page = editor("The placex");
    page.edit({ type: "insert", at: point(page.ref(0), 9), text: hardBreak });
    const { record } = page.edit({ type: "replace", range: range(page.ref(0), 0, 3), text: "The pla" });
    expect(page.texts()).toEqual([`The pla place${hardBreak}x`]);
    expect(record).toEqual({ ...emptyRecord(), complete: false, typed: unknown("The pla".length) });
  });

  it("nothing complete about what an undo brings back, once an undo told nothing", () => {
    const page = editor("The place x");
    page.edit({ type: "insert", at: point(page.ref(0), 10), text: hardBreak });
    page.edit({ type: "insert", at: point(page.ref(0), 10), text: "The plan" });
    page.edit({ type: "delete", range: range(page.ref(0), 0, 10) });
    expect(page.edit({ type: "undo" }).record.complete).toBe(false);
    // Someone else's letters, which stood for the typed ones until that undo.
    expect(page.edit({ type: "delete", range: range(page.ref(0), 0, 7) }).record.complete).toBe(true);
    expect(page.edit({ type: "undo" }).record.complete).toBe(false);
  });

  it("a repair: its kind, and why its deletions are there", () => {
    const written: Written = { typed: [], copies: [], gone: [{ client: OWN, clock: 4, len: 2, source: { client: 1, clock: 9 } }], undone: false };
    expect(recordOf(new Y.Doc(), [written], "", "repair")).toEqual({ ...emptyRecord("repair"), gone: written.gone });
  });
});

describe("the record checks itself", () => {
  const page = editor("hello");
  const { client, clock } = page.edit({ type: "insert", at: point(page.ref(0), 2), text: "abc" }).record.typed[0]!;
  const typed = (at: number, len: number): Written => ({ typed: [{ client, clock: at, len, inserted: true }], copies: [], gone: [], undone: false });
  const told = typed(clock, 3);

  it("units that show exactly the text are named", () => {
    expect(recordOf(page.doc, [told], "abc")).toEqual({ ...emptyRecord(), typed: [{ client, clock, len: 3 }] });
  });

  it.each([
    ["another letter", [told], "abd"],
    ["the letters in another order", [told], "bac"],
    ["fewer letters", [told], "ab"],
    ["more letters", [told], "abca"],
    ["one unit further on", [typed(clock + 1, 3)], "abc"],
    ["one unit too few", [typed(clock, 2)], "abc"],
    ["a letter in two writes that is one of the text's", [typed(clock, 1), typed(clock + 1, 2)], "abc"],
    ["a line break where there is none", [told], "a\nbc"],
    ["nothing that was typed", [], "abc"],
    ["units this document does not have", [typed(clock + 1000, 3)], "abc"],
  ])("%s: the text is unknown", (_, writes, text) => {
    expect(recordOf(page.doc, writes, text)).toEqual({ ...emptyRecord(), complete: false, typed: unknown(text.length) });
  });

  it("units typed in an attempt that typed no text: incomplete", () => {
    expect(recordOf(page.doc, [told], "")).toEqual({ ...emptyRecord(), complete: false });
  });

  it("units that are deleted show nothing", () => {
    const other = editor("hello");
    const { record } = other.edit({ type: "insert", at: point(other.ref(0), 2), text: "abc" });
    other.edit({ type: "delete", range: range(other.ref(0), 3, 4) });
    expect(recordOf(other.doc, [{ ...told, typed: record.typed.map((part) => ({ ...part, inserted: true })) }], "abc").typed).toEqual(unknown(3));
  });

  it("a transaction nothing could tell: incomplete, and what the others wrote is kept", () => {
    expect(recordOf(page.doc, [told, undefined], "abc")).toEqual({ ...emptyRecord(), complete: false, typed: [{ client, clock, len: 3 }] });
  });

  it("an error in it: incomplete, with unknown text, and it never reaches the edit", () => {
    const broken = new Proxy(told, {
      get() {
        throw new Error("The model told something else.");
      },
    });
    const here = new TypedHere();
    expect(recordOf(page.doc, [broken], "abc", "edit", here)).toEqual({ ...emptyRecord(), complete: false, typed: unknown(3) });
    expect(here.lost).toBe(true);
  });

  it("typing it could not name is remembered: what a later undo brings back may be that", () => {
    const here = new TypedHere();
    recordOf(page.doc, [told], "abc", "edit", here);
    expect(here.lost).toBe(false);
    recordOf(page.doc, [told], "abd", "edit", here);
    expect(here.lost).toBe(true);
  });

  it("only complete records decide, and only all together", () => {
    const whole = emptyRecord();
    expect(recorded([])).toBe(true);
    expect(recorded([whole, whole])).toBe(true);
    expect(recorded([whole, undefined])).toBe(false);
    expect(recorded([whole, { ...whole, complete: false }])).toBe(false);
  });
});

describe("rows merged into one", () => {
  const units = (at: number, len: number, by = OWN) => ({ client: by, clock: at, len });
  const copies = (at: number, len: number, from: number) => ({ ...units(at, len), source: { client: 1, clock: from } });

  it("join their lists in row order; ranges that go on are one", () => {
    const first: RowRecord = { ...emptyRecord(), typed: [units(5, 2), units(NO_UNIT, 1, 0)], copies: [copies(9, 2, 40)], back: [units(9, 1)] };
    const second: RowRecord = {
      ...emptyRecord(),
      typed: [units(NO_UNIT, 1, 0), units(2, 1), units(7, 1)],
      copies: [copies(11, 1, 42), copies(12, 1, 50)],
      gone: [copies(20, 1, 60)],
      moved: [units(5, 1)],
      back: [units(10, 2)],
    };
    const typed = ["ab\n", "\ncd"];
    expect(
      joinRecords([
        { record: first, typed: typed[0]! },
        { record: second, typed: typed[1]! },
      ]),
    ).toEqual({
      kind: "edit",
      complete: true,
      typed: [units(5, 2), units(NO_UNIT, 2, 0), units(2, 1), units(7, 1)],
      copies: [copies(9, 3, 40), copies(12, 1, 50)],
      gone: [copies(20, 1, 60)],
      moved: [units(5, 1)],
      back: [units(9, 3)],
    });
    // The rows' own records stay as they were.
    expect(first.typed).toEqual([units(5, 2), units(NO_UNIT, 1, 0)]);
  });

  it("keep a copy of what an earlier row copied apart from it, so that one range never names what it wrote itself", () => {
    const own = (at: number, from: number) => ({ ...units(at, 4), source: { client: OWN, clock: from } });
    const row = (copy: RowRecord["copies"][number]) => ({ record: { ...emptyRecord(), copies: [copy] }, typed: "" });
    expect(joinRecords([row(own(4, 0)), row(own(8, 4))])!.copies).toEqual([own(4, 0), own(8, 4)]);
    // Read as a whole, these say the same as one by one.
    expect(joinRecords([row(own(10, 0)), row(own(14, 4))])!.copies).toEqual([{ ...own(10, 0), len: 8 }]);
    expect(joinRecords([row(own(0, 2)), row(own(4, 6))])!.copies).toEqual([{ ...own(0, 2), len: 8 }]);
  });

  it("keep their kind only if they agree", () => {
    const row = (kind: (typeof ROW_KINDS)[number]) => ({ record: emptyRecord(kind), typed: "" });
    expect(joinRecords([row("repair"), row("repair")])!.kind).toBe("repair");
    expect(joinRecords([row("repair"), row("edit")])!.kind).toBe("edit");
  });

  it("decide nothing if only some of them are the sender's naming rows", () => {
    const row = (kind: (typeof ROW_KINDS)[number]) => ({ record: emptyRecord(kind), typed: "" });
    for (const kind of ["edit", "repair", "server"] as const) {
      expect(joinRecords([row("naming"), row(kind)])).toMatchObject({ kind: "edit", complete: false });
      expect(joinRecords([row(kind), row("naming")])).toMatchObject({ kind: "edit", complete: false });
    }
    expect(joinRecords([row("naming"), row("naming")])).toMatchObject({ kind: "naming", complete: true });
  });

  it("count a row without a record as unknown text of its length, and the whole as incomplete", () => {
    const row = { record: { ...emptyRecord(), typed: [units(5, 2)] }, typed: "ab" };
    expect(joinRecords([row, { typed: "xyz" }])).toMatchObject({ complete: false, typed: [units(5, 2), ...unknown(3)] });
    // Also one that typed nothing: its units are of unknown origin.
    expect(joinRecords([row, { typed: "" }])).toMatchObject({ complete: false, typed: [units(5, 2)] });
    expect(joinRecords([{ typed: "ab" }, { typed: "c" }])).toBeUndefined();
  });

  it("stay incomplete if one of them is", () => {
    const whole = { record: { ...emptyRecord(), typed: [units(5, 2)] }, typed: "ab" };
    const part = { record: { ...whole.record, complete: false }, typed: "ab" };
    for (const rows of [[whole, part], [part, whole], [part]]) expect(joinRecords(rows)!.complete).toBe(false);
    expect(joinRecords([whole, whole])!.complete).toBe(true);
  });

  it("count a record that does not add up to its row's text as none", () => {
    const record = { ...emptyRecord(), typed: [units(5, 2)], copies: [copies(9, 2, 40)] };
    expect(
      joinRecords([
        { record, typed: "abc" },
        { record, typed: "ab" },
      ]),
    ).toEqual({
      ...emptyRecord(),
      complete: false,
      typed: [...unknown(3), units(5, 2)],
      copies: [copies(9, 2, 40)],
    });
  });
});

describe("the records after a naming plan, which found the text by comparing it", () => {
  const units = (at: number, len: number, client = OWN) => ({ client, clock: at, len });
  const copies = (at: number, len: number, from: number, by = 1) => ({ ...units(at, len), source: { client: by, clock: from } });
  const row = (operationId: string, typed: string, record: Partial<RowRecord>): RecordedRow => ({
    operationId,
    typed,
    record: { ...emptyRecord(), ...record },
  });
  const plan = (typed: [string, string][], moved: [string, RowRecord["typed"]][], named: RowRecord["typed"]): NamingMoves => ({
    typed: new Map(typed),
    moved: new Map(moved),
    named,
  });
  const nothing = () => false;
  const all = () => true;

  it("typing that became recovery text leaves `typed` for `moved`, and is why its units are named", () => {
    const rows = [row("a", "one two", { typed: [units(5, 4), units(20, 3)] }), row("b", "three", { typed: [units(30, 5)] })];
    const after = recordsAfterNaming(rows, plan([["a", "one "]], [["a", [units(20, 1), units(21, 1), units(22, 1)]]], [units(20, 3)]), nothing);
    expect(after.rows).toEqual(new Map([["a", { text: "one ", record: { ...emptyRecord(), typed: [units(5, 4)], moved: [units(20, 3)] } }]]));
    expect(after.naming).toEqual(emptyRecord("naming"));
    // The rows' own records stay as they were: nothing is written yet.
    expect(rows[0]!.record!.typed).toEqual([units(5, 4), units(20, 3)]);
  });

  it("text taken from the middle of a row's, twice: what is left keeps its order, and `moved` keeps what an earlier plan took", () => {
    const first = recordsAfterNaming([row("a", "abcdef", { typed: [units(5, 6)] })], plan([["a", "abef"]], [["a", [units(7, 2)]]], [units(7, 2)]), nothing);
    expect(first.rows.get("a")!.record).toMatchObject({ typed: [units(5, 2), units(9, 2)], moved: [units(7, 2)] });
    const second = recordsAfterNaming(
      [{ operationId: "a", typed: "abef", record: first.rows.get("a")!.record }],
      // The second plan names again what the first took: it is recovery text already.
      plan([["a", "ab"]], [["a", [units(9, 2)]]], [units(7, 4)]),
      nothing,
    );
    expect(second.rows.get("a")).toMatchObject({ text: "ab", record: { complete: true, typed: [units(5, 2)], moved: [units(7, 4)] } });
    expect(second.naming.complete).toBe(true);
  });

  it("a copy of typing in a later row stands for the typing: the row that typed it gives it", () => {
    const rows = [
      row("a", "xy", { typed: [units(5, 2)] }),
      row("b", "", { copies: [copies(40, 2, 5, OWN)] }),
      row("c", "", { copies: [copies(50, 2, 40, OWN)] }),
    ];
    const after = recordsAfterNaming(rows, plan([["a", ""]], [["a", [units(50, 2)]]], [units(50, 2)]), nothing);
    expect(after.rows.get("a")!.record).toEqual({ ...emptyRecord(), moved: [units(5, 2)] });
    expect(after.naming).toEqual(emptyRecord("naming"));
  });

  it("the plan took a letter for typing that the record says is another one: neither record is complete, and the text is unknown", () => {
    // "a" was typed at 5; the plan took the "a" at 40, a copy of someone else's.
    const rows = [row("a", "ab", { typed: [units(5, 2)], copies: [copies(40, 1, 90)] })];
    const after = recordsAfterNaming(rows, plan([["a", "b"]], [["a", [units(40, 1)]]], [units(40, 1)]), nothing);
    expect(after.rows.get("a")).toEqual({ text: "b", record: { ...emptyRecord(), complete: false, typed: unknown(1), copies: [copies(40, 1, 90)] } });
    expect(after.naming.complete).toBe(false);
    // Nor where the units are right and the text the plan left is not: "ba" typed, and "b" taken by the wrong "b".
    const swapped = recordsAfterNaming([row("a", "bab", { typed: [units(5, 3)] })], plan([["a", "ba"]], [["a", [units(5, 1)]]], [units(5, 1)]), nothing);
    expect(swapped.rows.get("a")!.record).toMatchObject({ complete: false, typed: unknown(2), moved: [] });
    expect(swapped.naming.complete).toBe(false);
  });

  it("a named copy goes with what it stands for, when that is gone from the server: the pair is told", () => {
    const rows = [row("a", "", { copies: [copies(40, 3, 90)] }), row("b", "", { copies: [copies(60, 3, 40, OWN)] })];
    const { naming, rows: changed } = recordsAfterNaming(rows, plan([], [], [units(60, 3)]), all);
    expect(changed.size).toBe(0);
    expect(naming).toEqual({ ...emptyRecord("naming"), gone: [copies(60, 3, 90)] });
    // One letter of it is still there: naming its copy is not explained.
    const live = recordsAfterNaming(rows, plan([], [], [units(60, 3)]), ({ clock }) => clock !== 91);
    expect(live.naming).toEqual({ ...emptyRecord("naming"), complete: false, gone: [copies(60, 1, 90), copies(62, 1, 92)] });
  });

  it("a named copy of what an earlier plan took is explained by that: it is recovery text already", () => {
    // Nothing is taken now, and the server's state says of every unit that it is gone: that is not the reason here.
    const rows = [row("a", "ab", { typed: [units(5, 2)], moved: [units(7, 2)] }), row("b", "", { copies: [copies(50, 2, 7, OWN)] })];
    for (const deleted of [nothing, all]) expect(recordsAfterNaming(rows, plan([], [], [units(50, 2)]), deleted).naming).toEqual(emptyRecord("naming"));
  });

  it("a named block is no unit; named typing that is not recovery text is not explained", () => {
    const rows = [row("a", "x", { typed: [units(5, 1)] })];
    expect(recordsAfterNaming(rows, plan([], [], [units(4, 1)]), nothing).naming).toEqual(emptyRecord("naming"));
    expect(recordsAfterNaming(rows, plan([], [], [units(4, 2)]), all).naming).toEqual({ ...emptyRecord("naming"), complete: false });
  });

  it("with one row nothing is known of, no record is complete; units the row does not type cannot leave it", () => {
    const rows = [row("a", "xy", { typed: [units(5, 2)] }), { operationId: "b", typed: "" }];
    const moves = plan([["a", ""]], [["a", [units(5, 2)]]], [units(5, 2)]);
    const after = recordsAfterNaming(rows, moves, nothing);
    expect([after.rows.get("a")!.record.complete, after.naming.complete]).toEqual([false, false]);
    expect(recordsAfterNaming(rows.slice(0, 1), moves, nothing).naming.complete).toBe(true);
    // The row without a record is the one that gives its text.
    const none = recordsAfterNaming([{ operationId: "b", typed: "xy" }], plan([["b", "x"]], [["b", [units(6, 1)]]], [units(6, 1)]), nothing);
    expect(none.rows.get("b")).toEqual({ text: "x", record: { ...emptyRecord(), complete: false, typed: unknown(1) } });
    // The text leaves every row the plan says, whatever is known of the row: it is recovery text now.
    expect(recordsAfterNaming([], moves, nothing).rows).toEqual(new Map([["a", { text: "", record: { ...emptyRecord(), complete: false } }]]));
  });
});

function random(seed: number) {
  let state = Math.imul(seed, 0x9e3779b1);
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % below;
  };
}

describe("what was typed here", () => {
  it("is what a plain set of units says, whatever the order and the overlaps", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed);
      const here = new TypedHere();
      const plain = new Set<string>();
      for (let step = 0; step < 12; step++) {
        const part = { client: 1 + r(2), clock: r(40), len: 1 + r(8) };
        if (r(2)) {
          here.add({ ...emptyRecord(), typed: [part, { client: 0, clock: r(2) ? NO_UNIT : UNKNOWN, len: 2 }] });
          for (const id of idsOf(part)) plain.add(id);
        } else {
          // A new unit, or one that was there and may have been typed here.
          const copy = { ...part, clock: r(3) ? 100 * (step + 1) : r(40), source: { client: part.client, clock: part.clock } };
          here.add({ ...emptyRecord(), copies: [copy] });
          const typed = idsOf(part).map((id) => plain.has(id));
          for (const [offset, id] of idsOf(copy).entries()) plain[typed[offset] ? "add" : "delete"](id);
        }
        const asked = { client: 1 + r(2), clock: r(2) ? r(50) : 100 * (1 + r(step + 1)) + r(9), len: 1 + r(20) };
        const found = here.partsOf(asked, asked.len);
        expect(found.every(({ len }) => len > 0)).toBe(true);
        const parts = found.flatMap((part) => idsOf({ client: asked.client, ...part }));
        expect(parts, `seed ${seed}`).toEqual(idsOf(asked).filter((id) => plain.has(id)));
      }
    }
  });
});

/** A record of random ranges, and its typed text. */
function anyRecord(r: (below: number) => number): { record: RowRecord; typed: string } {
  const clients = Array.from({ length: 1 + r(4) }, () => (r(4) ? r(2 ** 31) : r(2 ** 31) * 2 ** 21));
  const near = clients.map(() => r(100_000));
  const unit = () => {
    const at = r(clients.length);
    if (!r(6)) near[at] = r(2) ? r(2 ** 31) : r(2 ** 31) * 2 ** 20;
    return { client: clients[at]!, clock: Math.max(0, near[at]! + r(200) - 100) };
  };
  const list = <T>(make: () => T) => Array.from({ length: r(6) }, make);
  const units = () => ({ ...unit(), len: 1 + r(r(3) ? 5 : 3000) });
  const copy = () => ({ ...units(), source: unit() });
  const typed = list(() => (r(4) ? units() : { client: 0, clock: r(3) ? NO_UNIT : UNKNOWN, len: 1 + r(4) }));
  const complete = !typed.some(({ clock }) => clock === UNKNOWN) && r(5) > 0;
  const record = { kind: ROW_KINDS[r(4)]!, complete, typed, copies: list(copy), gone: list(copy), moved: list(units), back: list(units) };
  return { record, typed: "x".repeat(typed.reduce((sum, { len }) => sum + len, 0)) };
}

/** Bytes that count how often one is read. */
function counted(bytes: Uint8Array) {
  const count = { reads: 0 };
  const watched = new Proxy(bytes, {
    get(target, name) {
      if (typeof name === "string" && /^\d+$/.test(name)) count.reads++;
      return Reflect.get(target, name, target) as unknown;
    },
  });
  return { watched, count };
}

/** Decodes bytes that can hold anything: never an error, a bounded number of steps, and only a record that adds up. */
function decodeSafely(bytes: Uint8Array, typed: string | undefined): RowRecord | undefined {
  const { watched, count } = counted(bytes);
  const record = decodeRecord(watched, typed);
  expect(count.reads).toBeLessThanOrEqual(bytes.length + 4);
  if (!record) return undefined;
  const lists = [record.typed, record.copies, record.gone, record.moved, record.back];
  const length = record.typed.reduce((sum, { len }) => sum + len, 0);
  if (typed !== undefined) expect(length).toBe(typed.length);
  expect(lists.flat().reduce((sum, { len }) => sum + len, 0)).toBeLessThanOrEqual(1 << 20);
  for (const [index, list] of lists.entries()) {
    for (const part of list) {
      const named = "source" in part ? [part, (part as RowRecord["copies"][number]).source] : [part];
      expect(part.len).toBeGreaterThan(0);
      for (const { clock } of named) expect(Number.isSafeInteger(clock + part.len) && clock >= (index === 0 ? UNKNOWN : 0)).toBe(true);
    }
  }
  expect(record.complete && record.typed.some(({ clock }) => clock === UNKNOWN)).toBe(false);
  expect(decodeRecord(encodeRecord(record), typed)).toEqual(record);
  return record;
}

describe("the stored form", () => {
  const units = (clock: number, len: number, client = 3) => ({ client, clock, len });
  const varint = (value: number) => {
    const bytes: number[] = [];
    for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
    return [...bytes, value];
  };

  it("is what the README describes, byte by byte", () => {
    const record: RowRecord = {
      kind: "naming",
      complete: false,
      typed: [units(10, 3), units(NO_UNIT, 1, 0), units(UNKNOWN, 2, 0), units(13, 1), units(200, 1, 300)],
      copies: [{ ...units(9, 2), source: { client: 300, clock: 201 } }],
      gone: [],
      moved: [],
      back: [units(10, 1)],
    };
    // prettier-ignore
    const bytes = [
      1, 2 * 2 + 0, // version, kind "naming" and not complete
      2, 3, 0xac, 0x02, // two clients: 3 and 300
      5, // typed: length, tag, distance
      3, 2, 20, /**/ 1, 0, /**/ 2, 1, /**/ 1, 2, 0, /**/ 1, 3, 0x90, 0x03,
      1, 2, 2, 2 * 5 - 1, 3, 0, // copies: with their sources
      0, 0, // gone, moved
      1, 1, 2, 2 * 1 - 1, // back
    ];
    expect([...encodeRecord(record)!]).toEqual(bytes);
    expect(decodeRecord(Uint8Array.from(bytes), "abc\nxyde")).toEqual(record);
  });

  it("keeps any record", () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const { record, typed } = anyRecord(random(seed));
      expect(decodeSafely(encodeRecord(record)!, typed), `seed ${seed}`).toEqual(record);
    }
  });

  it("is no record for a row whose typed text it does not add up to", () => {
    const bytes = encodeRecord({ ...emptyRecord(), typed: [units(5, 3)] })!;
    expect(decodeRecord(bytes, "abc")).toBeDefined();
    for (const text of ["", "ab", "abcd"]) expect(decodeRecord(bytes, text)).toBeUndefined();
    // An acknowledged row's text is no longer kept.
    expect(decodeRecord(bytes, undefined)).toBeDefined();
  });

  it("is not made for a record over 64 KiB or over a million units, and not read", () => {
    // One unit in every two: three bytes each, but for what stands around them.
    const apart = (count: number) => ({ ...emptyRecord(), moved: Array.from({ length: count }, (_, index) => units(index * 2, 1)) });
    const stored = (count: number) => [1, 1, 1, 3, 0, 0, 0, ...varint(count), 1, 2, 0, ...Array.from({ length: count - 1 }, () => [1, 2, 2]).flat(), 0];
    const most = Math.floor((RECORD_LIMIT - 11) / 3);
    const longest = encodeRecord(apart(most))!;
    expect([longest.length <= RECORD_LIMIT, stored(most + 1).length > RECORD_LIMIT]).toEqual([true, true]);
    expect(Buffer.from(longest).equals(Buffer.from(stored(most)))).toBe(true);
    expect(decodeRecord(longest, "")).toEqual(apart(most));
    expect(encodeRecord(apart(most + 1))).toBeUndefined();
    expect(encodeRecord(apart(most * 3))).toBeUndefined();
    expect(decodeRecord(Uint8Array.from(stored(most + 1)), "")).toBeUndefined();

    expect(encodeRecord({ ...emptyRecord(), typed: [units(0, 1 << 20)] })).toBeDefined();
    expect(encodeRecord({ ...emptyRecord(), typed: [units(0, 1 << 20)], moved: [units(0, 1)] })).toBeUndefined();
  });

  const largest = varint(Number.MAX_SAFE_INTEGER);
  const empty = [0, 0, 0, 0, 0];
  it.each<[string, number[]]>([
    ["nothing", []],
    ["only a version", [1]],
    ["another version", [2, 1, 0, ...empty]],
    ["version 0", [0, 1, 0, ...empty]],
    ["a kind there is not", [1, 8, 0, ...empty]],
    ["a list missing", [1, 1, 0, 0, 0, 0, 0]],
    ["a byte too many", [1, 1, 0, ...empty, 0]],
    ["a list cut short", [1, 1, 1, 3, 2, 1, 2, 0]],
    ["more clients than bytes", [1, 1, ...largest, ...empty]],
    ["more ranges than bytes", [1, 1, 0, ...largest, 0, 0, 0, 0]],
    ["a number that does not end", [1, 1, 0xff, 0xff, 0xff]],
    ["a number that does not fit", [1, 1, 1, ...Array.from({ length: 20 }, () => 0xff), 1, ...empty]],
    ["a client above 2^53 - 1", [1, 1, 1, ...Array.from({ length: 7 }, () => 0xff), 0x7f, ...empty]],
    ["an empty range", [1, 1, 1, 3, 1, 0, 2, 0, 0, 0, 0, 0]],
    ["a client that is not listed", [1, 1, 1, 3, 1, 1, 3, 0, 0, 0, 0, 0]],
    ["a clock below 0", [1, 1, 1, 3, 1, 1, 2, 1, 0, 0, 0, 0]],
    ["a clock that does not fit", [1, 1, 1, 3, 2, 1, 2, ...varint(Number.MAX_SAFE_INTEGER - 1), 1, 2, ...varint(Number.MAX_SAFE_INTEGER - 1), 0, 0, 0, 0]],
    ["more units than a row can hold", [1, 1, 1, 3, 1, ...varint((1 << 20) + 1), 2, 0, 0, 0, 0, 0]],
    ["a copy without a unit", [1, 1, 1, 3, 0, 1, 1, 0, 2, 0, 0, 0, 0]],
    ["a copy of no unit", [1, 1, 1, 3, 0, 1, 1, 2, 0, 0, 0, 0, 0]],
    ["unknown text in a complete record", [1, 1, 0, 1, 1, 1, 0, 0, 0, 0]],
  ])("is no record: %s", (_, bytes) => {
    expect(decodeSafely(Uint8Array.from(bytes), undefined)).toBeUndefined();
  });

  it("is no record, and no error, for null and for an empty record with nothing changed it is one", () => {
    expect([decodeRecord(null, ""), decodeRecord(undefined, "")]).toEqual([undefined, undefined]);
    expect(decodeSafely(Uint8Array.from([1, 1, 0, ...empty]), "")).toEqual(emptyRecord());
  });

  /** Records of real edits, alone and merged. */
  function realRecords() {
    const page = editor("hello world", "one two three", "");
    const rows: { record: RowRecord; typed: string }[] = [];
    const edits: (() => Edit)[] = [
      () => ({ type: "insert", at: point(page.ref(0), 5), text: "abc" }),
      () => ({ type: "split", at: point(page.ref(0), 4) }),
      () => ({ type: "paste", range: range(page.ref(1), 1, 3), text: `x${hardBreak}y\nzz\n\nlast` }),
      () => ({ type: "joinBackward", at: point(page.ref(1), 0) }),
      () => ({ type: "delete", range: range(page.ref(0), 1, 6) }),
      () => ({ type: "undo" }),
      () => ({ type: "insert", at: point(page.ref(2), 0), text: "a line of some length" }),
    ];
    for (const edit of edits) rows.push(page.edit(edit()));
    rows.push({ record: joinRecords(rows)!, typed: rows.map(({ typed }) => typed).join("") });
    return rows;
  }

  it("never fails on damaged records, and never gives one that does not add up to its text", () => {
    const real = realRecords().map(({ record, typed }) => ({ bytes: encodeRecord(record)!, typed }));
    let read = 0;
    for (let seed = 1; seed <= 20_000; seed++) {
      const r = random(seed);
      const { bytes, typed } = real[r(real.length)]!;
      let damaged = [...bytes];
      for (let changes = 1 + r(3); changes > 0; changes--) {
        const at = r(damaged.length || 1);
        const how = r(6);
        if (how === 0) damaged[at] = r(256);
        else if (how === 1) damaged[at] = (damaged[at] ?? 0) ^ (1 << r(8));
        else if (how === 2) damaged.splice(at, 1 + r(3));
        else if (how === 3) damaged.splice(at, 0, ...Array.from({ length: 1 + r(3) }, () => r(256)));
        else if (how === 4) damaged = damaged.slice(0, at);
        else damaged.splice(at, 0, ...damaged.slice(at, at + r(8)));
      }
      if (decodeSafely(Uint8Array.from(damaged), r(3) ? typed : undefined)) read++;
    }
    // Some damage leaves a record of the same form with other numbers: those are read, and were checked above.
    expect(read).toBeGreaterThan(100);
    expect(read).toBeLessThan(10_000);
  });

  it("never fails on random bytes, and ends however long they are", () => {
    for (let seed = 1; seed <= 20_000; seed++) {
      const r = random(seed);
      const small = r(2) ? 4 : 256;
      const bytes = Uint8Array.from({ length: r(60) }, () => r(small));
      if (r(4)) bytes.set([1, r(8)].slice(0, bytes.length));
      decodeSafely(bytes, r(2) ? "x".repeat(r(5)) : undefined);
    }
    for (const fill of [0, 1, 2, 3, 127, 128, 255]) {
      const bytes = new Uint8Array(RECORD_LIMIT).fill(fill);
      bytes.set([1, 1]);
      decodeSafely(bytes, undefined);
      // As many ranges as the bytes can hold.
      bytes.set([1, 1, 1, 3, 0x80, 0x80, 0x01]);
      decodeSafely(bytes, undefined);
    }
  });
});

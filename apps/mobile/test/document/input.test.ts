import { describe, expect, it } from "vitest";
import { FixtureDocument, listMarkers, scriptedRemote } from "../../src/document/input/fixtureModel";
import { longNote, longNoteMiddle } from "../../src/document/input/longNote";
import { sampleNote } from "../../src/document/input/sampleNote";
import {
  applyPatch,
  at,
  atom,
  blockText,
  hardBreak,
  mapOffset,
  plainText,
  validRun,
  rebaseRange,
  scalarBoundary,
  validText,
  type Acknowledgment,
  type Block,
  type Edit,
  type Patch,
  type Selection,
  type Snapshot,
} from "../../src/document/input/protocol";

const point = (block: string, offset: number) => ({ block, offset });
const select = (block: string, from: number, to: number): Selection => ({ from: point(block, from), to: point(block, to) });
const paragraph = (ref: string, text: string): Block => ({ ref, kind: "paragraph", runs: [{ text }] });
const blocks: Block[] = [
  paragraph("a", "a👩🏽‍🚀é雨"),
  { ref: "opaque", kind: "card", runs: [], label: "Database" },
  { ...paragraph("task", "pack"), kind: "task", checked: false, depth: 0 },
];

describe("document input protocol", () => {
  it("uses scalar-aligned UTF-16 offsets with native grapheme deletion", () => {
    const text = blockText(blocks[0]);
    expect(text.length).toBe(11);
    expect([2, 4, 7].map((offset) => scalarBoundary(text, offset))).toEqual([false, false, false]);
    expect([1, 3, 5, 6, 8, 9, 10, 11].every((offset) => scalarBoundary(text, offset))).toBe(true);
    expect(validText("👩🏽‍🚀é雨" + hardBreak)).toBe(true);
    expect(["\ud800x", "x\udc00", atom, "\n", "\r"].every((text) => !validText(text))).toBe(true);
    const graphemes = [...new Intl.Segmenter("ja", { granularity: "grapheme" }).segment(text)].map(({ segment, index }) => [segment, index]);
    expect(graphemes).toEqual([
      ["a", 0],
      ["👩🏽‍🚀", 1],
      ["é", 8],
      ["雨", 10],
    ]);
  });

  it("applies structural, text and attribute-only operations in order", () => {
    const snapshot: Snapshot = { revision: 3, blocks };
    const next = applyPatch(snapshot, {
      base: 3,
      revision: 4,
      operations: [
        { type: "replaceBlocks", index: 1, count: 0, blocks: [paragraph("new", "")] },
        { type: "replaceRuns", block: "new", range: { from: 0, to: 0 }, runs: [{ text: "新" }] },
        { type: "attributes", block: "new", range: { from: 0, to: 1 }, runs: [{ text: "新", marks: [{ type: "bold" }] }] },
      ],
    });
    expect(next.revision).toBe(4);
    expect(next.blocks.map(blockText)).toEqual([blockText(blocks[0]), "新", atom, "pack"]);
    expect(next.blocks[1].runs).toEqual([{ text: "新", marks: [{ type: "bold" }] }]);
    expect(next.blocks[2]).toBe(blocks[1]);
  });

  it("rejects revision gaps, replacement text in an attribute op and partial surrogates", () => {
    const snapshot: Snapshot = { revision: 0, blocks };
    expect(() => applyPatch(snapshot, { base: 1, revision: 2, operations: [] })).toThrow("revision");
    expect(() =>
      applyPatch(snapshot, { base: 0, revision: 1, operations: [{ type: "attributes", block: "a", range: { from: 0, to: 1 }, runs: [{ text: "b" }] }] }),
    ).toThrow("characters");
    expect(() =>
      applyPatch(snapshot, { base: 0, revision: 1, operations: [{ type: "replaceRuns", block: "a", range: { from: 1, to: 2 }, runs: [] }] }),
    ).toThrow("UTF-16");
  });

  it("maps caret affinity, pending edits and overlapping composition", () => {
    const insert = { from: 2, to: 2 };
    expect(mapOffset(2, insert, 1, "before")).toBe(2);
    expect(mapOffset(2, insert, 1, "after")).toBe(3);
    const target = { from: 3, to: 8 };
    expect(rebaseRange(target, insert, 1)).toEqual({ from: 4, to: 9 });
    expect(rebaseRange(target, { from: 8, to: 8 }, 2)).toEqual(target);
    expect(rebaseRange(target, { from: 3, to: 3 }, 2)).toEqual({ from: 5, to: 10 });
    expect(rebaseRange(target, { from: 4, to: 6 }, 1)).toBeNull();
    expect(rebaseRange(target, { from: 4, to: 6 }, 1, true)).toEqual({ from: 3, to: 3 });
  });
});

describe("fixture document", () => {
  function fixture(seed = blocks) {
    const model = new FixtureDocument(seed);
    let sequence = 0;
    const edit = (operation: Edit) => model.apply({ edit: operation, revision: model.project().revision, sequence: ++sequence });
    return { model, edit };
  }

  it("round trips insert, replace and grapheme-sized deletion with a mapped caret", () => {
    const { model, edit } = fixture();
    const before = model.project();
    const inserted = edit({ type: "insert", at: point("a", 11), text: "文" });
    expect(inserted).toMatchObject({ status: "applied", selection: at(point("a", 12)) });
    if (inserted.status !== "applied" || !inserted.patch) throw new Error("Missing patch");
    expect(applyPatch(before, inserted.patch)).toEqual(model.project());
    expect(edit({ type: "delete", range: select("a", 1, 8) })).toMatchObject({ status: "applied" });
    expect(edit({ type: "replace", range: select("a", 1, 3), text: "é" })).toMatchObject({ status: "applied" });
    expect(blockText(model.project().blocks[0])).toBe("aé雨文");
  });

  it("keeps a styled range through text changes and protects atom and inline spans", () => {
    const protectedBlock: Block = { ...paragraph("a", "abcde"), protected: [{ from: 2, to: 4 }] };
    const { model, edit } = fixture([protectedBlock, ...blocks.slice(1)]);
    const toggle: Edit = { type: "toggleMark", range: select("a", 0, 2), mark: { type: "bold" } };
    expect(edit(toggle)).toMatchObject({ status: "applied", patch: { operations: [{ type: "attributes" }] } });
    expect(model.project().blocks[0].runs[0].marks).toEqual([{ type: "bold" }]);
    expect(edit(toggle)).toMatchObject({ status: "applied" });
    expect(edit({ type: "insert", at: point("a", 0), text: "!" })).toMatchObject({ status: "applied" });
    expect(model.project().blocks[0].protected).toEqual([{ from: 3, to: 5 }]);
    for (const operation of [
      { type: "delete", range: select("a", 2, 4) },
      { type: "joinForward", at: point("a", 6) },
      { type: "insert", at: point("a", 4), text: "x" },
      { type: "delete", range: { from: point("a", 6), to: point("task", 0) } },
    ] satisfies Edit[]) {
      expect(edit(operation)).toMatchObject({ status: "refused", reason: "protected" });
    }
  });

  it("splits, joins, indents and toggles tasks, and refuses a redo with nothing undone", () => {
    const { model, edit } = fixture();
    const split = edit({ type: "split", at: point("task", 2) });
    expect(split).toMatchObject({ status: "applied", selection: at(point("fixture-1", 0)) });
    expect(model.project().blocks.slice(2).map(blockText)).toEqual(["pa", "ck"]);
    expect(edit({ type: "joinForward", at: point("task", 2) })).toMatchObject({ status: "applied", selection: at(point("task", 2)) });
    expect(edit({ type: "indent", at: point("task", 0) })).toMatchObject({ status: "applied" });
    expect(edit({ type: "toggleTask", at: point("task", 0) })).toMatchObject({ status: "applied" });
    expect(model.project().blocks[2]).toMatchObject({ checked: true, depth: 1 });
    expect(edit({ type: "redo" })).toMatchObject({ status: "refused", reason: "undo-unavailable" });
  });

  it("reconciles an unacknowledged insertion after an intervening fixture patch", () => {
    const { model, edit } = fixture([paragraph("a", "test"), paragraph("b", "second")]);
    let display = model.project();
    const pending = { revision: display.revision, sequence: 1, edit: { type: "insert", at: point("a", 4), text: "!" } } as const;
    const remote = model.remoteText("a", { from: 0, to: 0 }, "R ")!;
    expect(model.apply(pending)).toEqual({ status: "refused", sequence: 1, reason: "stale" });
    display = applyPatch(display, remote);
    const rebased = rebaseRange({ from: 4, to: 4 }, { from: 0, to: 0 }, 2)!;
    const ack = model.apply({ revision: display.revision, sequence: 2, edit: { ...pending.edit, at: point("a", rebased.from) } });
    expect(ack).toMatchObject({ status: "applied", selection: at(point("a", 7)) });
    if (ack.status !== "applied" || !ack.patch) throw new Error("Missing acknowledgment patch");
    expect(applyPatch(display, ack.patch)).toEqual(model.project());
    expect(blockText(model.project().blocks[0])).toBe("R test!");
    expect(scriptedRemote(model, point("a", 7), "after")?.operations).toMatchObject([{ block: "b" }]);
    expect(edit({ type: "insert", at: point("a", 0), text: "\ud800" })).toMatchObject({ reason: "invalid-text" });
  });
});

describe("batches", () => {
  const insert = (block: string, offset: number, text: string): Edit => ({ type: "insert", at: point(block, offset), text });
  const remove = (block: string, from: number, to: number): Edit => ({ type: "delete", range: select(block, from, to) });
  const batch = (revision: number, ...edits: Edit[]) => ({ revision, edits: edits.map((edit, index) => ({ sequence: index + 1, edit })) });
  const patches = (acks: readonly Acknowledgment[]) => acks.flatMap((ack): Patch[] => (ack.status === "applied" && ack.patch ? [ack.patch] : []));
  const replay = (display: Snapshot, acks: readonly Acknowledgment[]) => patches(acks).reduce(applyPatch, display);
  const text = (model: FixtureDocument, index = 0) => blockText(model.project().blocks[index]);

  it("coalesces keys typed at the landing point into one model edit acknowledged on the last member", () => {
    const model = new FixtureDocument([paragraph("a", "ab"), paragraph("b", "")]);
    const display = model.project();
    const acks = model.applyBatch(batch(0, insert("a", 2, "c"), insert("a", 3, "d"), insert("a", 4, hardBreak), insert("a", 5, "e")));
    expect(acks).toEqual([
      { sequence: 1, status: "applied" },
      { sequence: 2, status: "applied" },
      { sequence: 3, status: "applied" },
      expect.objectContaining({ sequence: 4, status: "applied", selection: at(point("a", 6)) }),
    ]);
    expect(patches(acks)).toHaveLength(1);
    expect(patches(acks)[0]).toMatchObject({ base: 0, revision: 1, operations: [{ type: "replaceRuns", range: { from: 2, to: 2 } }] });
    expect(text(model)).toBe(`abcd${hardBreak}e`);
    expect(replay(display, acks)).toEqual(model.project());
  });

  it("coalesces consecutive backward deletions and keeps other members as separate edits", () => {
    const model = new FixtureDocument([paragraph("a", "a👩🏽‍🚀e\u0301雨xyz"), paragraph("b", "")]);
    const display = model.project();
    // Three backspaces from the end of 雨, then a key at the landing point, then a split.
    const acks = model.applyBatch(
      batch(0, remove("a", 10, 11), remove("a", 8, 10), remove("a", 1, 8), insert("a", 1, "b"), { type: "split", at: point("a", 2) }),
    );
    expect(acks.map((ack) => ack.status)).toEqual(["applied", "applied", "applied", "applied", "applied"]);
    expect(acks.map((ack) => (ack.status === "applied" ? ack.patch?.revision : undefined))).toEqual([undefined, undefined, 1, 2, 3]);
    expect(patches(acks)[0].operations).toMatchObject([{ type: "replaceRuns", range: { from: 1, to: 11 }, runs: [] }]);
    expect(model.project().blocks.slice(0, 2).map(blockText)).toEqual(["ab", "xyz"]);
    expect(acks.at(-1)).toMatchObject({ selection: at(point("fixture-1", 0)) });
    expect(replay(display, acks)).toEqual(model.project());
  });

  it("refuses the member that fails inside a coalesced group and the rest of the batch as stale", () => {
    const model = new FixtureDocument([{ ...paragraph("a", "abcdef"), protected: [{ from: 1, to: 3 }] }, paragraph("b", "")]);
    const display = model.project();
    const acks = model.applyBatch(
      batch(0, remove("a", 5, 6), remove("a", 4, 5), remove("a", 3, 4), remove("a", 2, 3), insert("a", 2, "z"), { type: "split", at: point("a", 3) }),
    );
    expect(acks).toEqual([
      expect.objectContaining({ sequence: 1, status: "applied", selection: at(point("a", 5)) }),
      expect.objectContaining({ sequence: 2, status: "applied", selection: at(point("a", 4)) }),
      expect.objectContaining({ sequence: 3, status: "applied", selection: at(point("a", 3)) }),
      { sequence: 4, status: "refused", reason: "protected" },
      { sequence: 5, status: "refused", reason: "stale" },
      { sequence: 6, status: "refused", reason: "stale" },
    ]);
    expect(text(model)).toBe("abc");
    expect(replay(display, acks)).toEqual(model.project());
  });

  it("leaves a member computed from a refused member to native as stale instead of applying it", () => {
    const model = new FixtureDocument([paragraph("a", "ab"), paragraph("b", "")]);
    // The backspace was computed against the scratch copy that held the refused key.
    const acks = model.applyBatch(batch(0, insert("a", 2, "\ud800"), remove("a", 2, 3), insert("a", 2, "c")));
    expect(acks).toEqual([
      { sequence: 1, status: "refused", reason: "invalid-text" },
      { sequence: 2, status: "refused", reason: "stale" },
      { sequence: 3, status: "refused", reason: "stale" },
    ]);
    expect(model.project().revision).toBe(0);
    expect(text(model)).toBe("ab");
  });

  it("refuses a batch shaped against the protocol and a batch at an old revision", () => {
    const model = new FixtureDocument([paragraph("a", "ab"), paragraph("b", "cd")]);
    expect(model.applyBatch(batch(0, { type: "split", at: point("a", 1) }, insert("a", 1, "x")))).toEqual([
      { sequence: 1, status: "refused", reason: "unsupported" },
      { sequence: 2, status: "refused", reason: "stale" },
    ]);
    expect(model.applyBatch(batch(0, insert("a", 2, "x"), insert("b", 0, "y")))).toMatchObject([
      { sequence: 1, status: "applied" },
      { sequence: 2, status: "refused", reason: "unsupported" },
    ]);
    expect(model.applyBatch(batch(0, insert("a", 0, "!"), insert("a", 1, "?")))).toEqual([
      { sequence: 1, status: "refused", reason: "stale" },
      { sequence: 2, status: "refused", reason: "stale" },
    ]);
    expect(model.project().blocks.map(blockText)).toEqual(["abx", "cd"]);
  });

  it("refuses a batch after a remote patch as stale and applies it again with its rebased ranges", () => {
    const model = new FixtureDocument([paragraph("a", "test"), paragraph("b", "")]);
    let display = model.project();
    const first = model.applyBatch(batch(0, insert("a", 4, "!")));
    display = replay(display, first);
    // A remote patch lands between batches, before the next batch reaches the model.
    const remote = model.remoteText("a", { from: 0, to: 0 }, "R ")!;
    const queued = [insert("a", 5, "?"), insert("a", 6, "?"), remove("a", 6, 7)];
    const stale = model.applyBatch(batch(display.revision, ...queued));
    expect(stale.every((ack) => ack.status === "refused" && ack.reason === "stale")).toBe(true);
    display = applyPatch(display, remote);
    // Native rebases the first member's target through the remote patch and recomputes the rest against its scratch copy.
    const moved = rebaseRange({ from: 5, to: 5 }, { from: 0, to: 0 }, 2)!.from;
    const retried = model.applyBatch(batch(display.revision, insert("a", moved, "?"), insert("a", moved + 1, "?"), remove("a", moved + 1, moved + 2)));
    expect(retried.map((ack) => ack.status)).toEqual(["applied", "applied", "applied"]);
    expect(patches(retried)).toHaveLength(2);
    expect(retried.at(-1)).toMatchObject({ selection: at(point("a", 8)) });
    expect(replay(display, retried)).toEqual(model.project());
    expect(text(model)).toBe("R test!?");
  });
});

describe("presentation and commands", () => {
  const known = { text: atom, atom: { kind: "known" as const, label: "@Ada" } };
  const opaque = { text: atom, atom: { kind: "opaque" as const, label: "Plugin" } };
  const item = (ref: string, kind: "bullet" | "ordered" | "task", text: string, depth = 0): Block => ({ ref, kind, depth, runs: [{ text }] });
  function fixture(seed: Block[]) {
    const model = new FixtureDocument(seed);
    let sequence = 0;
    const display = { current: model.project() };
    const edit = (operation: Edit) => {
      const ack = model.apply({ edit: operation, revision: model.project().revision, sequence: ++sequence });
      if (ack.status === "applied" && ack.patch) display.current = applyPatch(display.current, ack.patch);
      return ack;
    };
    const texts = () => model.project().blocks.map(blockText);
    return { model, edit, display, texts, block: (ref: string) => model.project().blocks.find((entry) => entry.ref === ref) };
  }

  it("allows U+FFFC only as a whole atom run and copies labels and previews in its place", () => {
    expect(validRun(known)).toBe(true);
    expect(validRun({ text: atom })).toBe(false);
    expect(validRun({ text: atom + "x", atom: { kind: "known", label: "x" } })).toBe(false);
    const snapshot: Snapshot = { revision: 0, blocks: [paragraph("a", "ab")] };
    expect(() =>
      applyPatch(snapshot, { base: 0, revision: 1, operations: [{ type: "replaceRuns", block: "a", range: { from: 1, to: 1 }, runs: [{ text: atom }] }] }),
    ).toThrow("display text");
    expect(
      applyPatch(snapshot, { base: 0, revision: 1, operations: [{ type: "replaceRuns", block: "a", range: { from: 1, to: 1 }, runs: [known] }] }).blocks[0]
        .runs,
    ).toEqual([{ text: "a" }, known, { text: "b" }]);
    const card: Block = { ref: "c", kind: "card", label: "Database", preview: "Sightings", runs: [] };
    expect(plainText([{ ...paragraph("a", ""), runs: [{ text: "with " }, known, { text: "." }] }, { ref: "d", kind: "divider", runs: [] }, card])).toBe(
      "with @Ada.\n\nSightings",
    );
  });

  it("computes list markers per depth and renumbers them when items move", () => {
    expect(
      listMarkers([item("a", "ordered", "1"), item("b", "bullet", "x", 1), item("c", "ordered", "2"), paragraph("p", ""), item("d", "ordered", "1")]),
    ).toEqual(["1.", "•", "2.", undefined, "1."]);
    expect(
      listMarkers([item("a", "ordered", "1"), { ...paragraph("m", "more"), continuation: true }, item("b", "ordered", "2"), item("t", "task", "do")]),
    ).toEqual(["1.", undefined, "2.", undefined]);
    const { model, edit, display } = fixture([item("a", "ordered", "first"), item("b", "ordered", "second")]);
    expect(model.project().blocks.map((block) => block.marker)).toEqual(["1.", "2."]);
    const split = edit({ type: "split", at: point("a", 5) });
    if (split.status !== "applied" || !split.patch) throw new Error("split was refused");
    expect(split.patch.operations.flatMap((operation) => (operation.type === "attributes" ? [[operation.block, operation.style?.marker]] : []))).toEqual([
      ["fixture-1", "2."],
      ["b", "3."],
    ]);
    expect(model.project().blocks.map((block) => block.marker)).toEqual(["1.", "2.", "3."]);
    expect(display.current).toEqual(model.project());
  });

  it("keeps markers and undo when an edit only changes text, and numbers the long check Document", () => {
    const { model, edit, display, texts } = fixture([item("a", "ordered", "first"), item("b", "ordered", "second")]);
    const typed = edit({ type: "insert", at: point("b", 6), text: "!" });
    if (typed.status !== "applied" || !typed.patch) throw new Error("typing was refused");
    expect(typed.patch.operations.map((operation) => operation.type)).toEqual(["replaceRuns"]);
    expect(model.project().blocks.map((block) => block.marker)).toEqual(["1.", "2."]);
    expect(model.state()).toEqual({ canUndo: true, canRedo: false });
    edit({ type: "undo" });
    expect(texts()).toEqual(["first", "second"]);
    expect(display.current).toEqual(model.project());

    const long = new FixtureDocument(longNote()).project().blocks;
    expect(long).toHaveLength(5_015);
    expect(new Set(long.map((block) => block.ref)).size).toBe(long.length);
    const byRef = new Map(long.map((block) => [block.ref, block]));
    expect(byRef.get(longNoteMiddle)).toMatchObject({ kind: "ordered", depth: 1 });
    expect([byRef.get("item-2497")?.marker, byRef.get("item-2498")?.marker]).toEqual(["1.", "2."]);
    expect(byRef.get("item-3")).toMatchObject({ kind: "task", checked: false });
    expect(byRef.get("item-3")?.marker).toBeUndefined();
    expect(long.filter((block) => block.kind === "card")).toHaveLength(4);
    expect(long.filter((block) => block.quote === 2)).toHaveLength(4);
  });

  it("deletes a divider as a unit, refuses deleting a card, and adds a paragraph after either on Enter", () => {
    const card: Block = { ref: "card", kind: "card", label: "Database", runs: [] };
    const { edit, texts, block, display, model } = fixture([paragraph("a", "ab"), { ref: "rule", kind: "divider", runs: [] }, card, paragraph("b", "cd")]);
    expect(edit({ type: "deleteBlock", block: "card" })).toMatchObject({ status: "refused", reason: "protected" });
    expect(edit({ type: "deleteBlock", block: "a" })).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(edit({ type: "split", at: point("card", 1) })).toMatchObject({ status: "applied", selection: at(point("fixture-1", 0)) });
    expect(edit({ type: "insert", at: point("card", 0), text: "x" })).toMatchObject({ status: "refused", reason: "protected" });
    expect(edit({ type: "deleteBlock", block: "rule" })).toMatchObject({ status: "applied", selection: at(point("fixture-1", 0)) });
    expect(block("rule")).toBeUndefined();
    expect(texts()).toEqual(["ab", atom, "", "cd"]);
    expect(display.current).toEqual(model.project());
  });

  it("inserts a divider or a quoted paragraph after the caret's block and changes block types", () => {
    const { edit, model, block } = fixture([paragraph("a", "ab"), paragraph("b", "cd")]);
    expect(edit({ type: "insertBlock", at: point("a", 1), blockType: "divider" })).toMatchObject({ status: "applied", selection: at(point("b", 0)) });
    expect(model.project().blocks.map((entry) => entry.kind)).toEqual(["paragraph", "divider", "paragraph"]);
    expect(edit({ type: "insertBlock", at: point("b", 2), blockType: "divider" })).toMatchObject({ status: "applied", selection: at(point("fixture-3", 0)) });
    expect(model.project().blocks.map((entry) => entry.kind)).toEqual(["paragraph", "divider", "paragraph", "divider", "paragraph"]);
    expect(edit({ type: "insertBlock", at: point("a", 0), blockType: "quote" })).toMatchObject({ status: "applied" });
    expect(model.project().blocks[1]).toMatchObject({ kind: "paragraph", quote: 1, runs: [] });
    expect(edit({ type: "setBlockType", at: point("a", 0), blockType: "ordered" })).toMatchObject({ status: "applied" });
    expect(block("a")).toMatchObject({ kind: "ordered", depth: 0, marker: "1." });
    expect(edit({ type: "setBlockType", at: point("a", 0), blockType: "task" })).toMatchObject({ status: "applied" });
    expect(block("a")).toMatchObject({ kind: "task", checked: false, marker: undefined });
    expect(edit({ type: "setBlockType", at: point("a", 0), blockType: "heading2" })).toMatchObject({ status: "applied" });
    expect(block("a")).toMatchObject({ kind: "heading2", depth: undefined, checked: undefined });
  });

  it("sets, replaces and removes a link with the read view's rules, and toggles highlight and strike", () => {
    const { edit, block } = fixture([paragraph("a", "river bank")]);
    const range = select("a", 0, 5);
    expect(edit({ type: "setLink", range, href: "example.com/map" })).toMatchObject({ status: "applied", selection: range });
    expect(block("a")!.runs[0]).toEqual({ text: "river", marks: [{ type: "link", href: "https://example.com/map" }] });
    expect(edit({ type: "setLink", range, href: "javascript:alert(1)" })).toMatchObject({ status: "refused", reason: "invalid-text" });
    expect(edit({ type: "setLink", range, href: "/page/00000000-0000-4000-8000-000000000000" })).toMatchObject({ status: "applied" });
    expect(block("a")!.runs[0].marks).toEqual([{ type: "link", href: "/page/00000000-0000-4000-8000-000000000000" }]);
    expect(edit({ type: "setLink", range, href: null })).toMatchObject({ status: "applied" });
    expect(block("a")!.runs[0].marks).toEqual([]);
    expect(edit({ type: "setLink", range: select("a", 2, 2), href: "example.com" })).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(edit({ type: "toggleMark", range, mark: { type: "highlight", color: "yellow" } })).toMatchObject({ status: "applied" });
    expect(edit({ type: "toggleMark", range, mark: { type: "strike" } })).toMatchObject({ status: "applied" });
    expect(block("a")!.runs[0].marks).toEqual([{ type: "highlight", color: "yellow" }, { type: "strike" }]);
  });

  it("marks and links the text of several blocks in one patch, passing over a divider and refusing a card", () => {
    const rule: Block = { ref: "rule", kind: "divider", runs: [] };
    const card: Block = { ref: "card", kind: "card", label: "Database", runs: [] };
    const { edit, block, display, model } = fixture([paragraph("a", "river bank"), rule, paragraph("empty", ""), item("b", "bullet", "old bridge"), card]);
    const range = { from: point("a", 6), to: point("b", 3) };
    const bold = { type: "toggleMark", range, mark: { type: "bold" } } as const;
    expect(edit({ type: "toggleMark", range: select("a", 6, 10), mark: { type: "bold" } })).toMatchObject({ status: "applied" });
    // Not all of it is bold, so all of it becomes bold.
    const ack = edit(bold);
    expect(ack).toMatchObject({ status: "applied", selection: range });
    expect(ack.status === "applied" && ack.patch!.operations.map((op) => op.type)).toEqual(["attributes", "attributes"]);
    expect(block("a")!.runs).toEqual([
      { text: "river ", marks: undefined },
      { text: "bank", marks: [{ type: "bold" }] },
    ]);
    expect(block("b")!.runs[0]).toEqual({ text: "old", marks: [{ type: "bold" }] });
    expect(edit(bold)).toMatchObject({ status: "applied" });
    expect([...block("a")!.runs, ...block("b")!.runs].every((run) => !run.marks?.length)).toBe(true);
    expect(edit({ type: "undo" })).toMatchObject({ status: "applied", selection: range });
    expect(block("b")!.runs[0].marks).toEqual([{ type: "bold" }]);
    expect(edit({ type: "setLink", range, href: "example.com" })).toMatchObject({ status: "applied", selection: range });
    expect(block("b")!.runs[0].marks).toEqual([{ type: "bold" }, { type: "link", href: "https://example.com" }]);
    expect(edit({ type: "setLink", range, href: null })).toMatchObject({ status: "applied" });
    expect(block("b")!.runs[0].marks).toEqual([{ type: "bold" }]);
    expect(edit({ ...bold, range: { from: point("a", 6), to: point("card", 1) } })).toMatchObject({ status: "refused", reason: "protected" });
    expect(edit({ ...bold, range: { from: point("rule", 0), to: point("empty", 0) } })).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(display.current).toEqual(model.project());
  });

  it("pastes each further line as a new block, as Enter would, in one patch", () => {
    const { edit, texts, model, display } = fixture([item("a", "bullet", "one"), paragraph("b", "end")]);
    const ack = edit({ type: "paste", range: select("a", 3, 3), text: " two\nthree\r\nfour" });
    expect(ack).toMatchObject({ status: "applied", patch: { revision: 1 }, selection: at(point("fixture-2", 4)) });
    expect(texts()).toEqual(["one two", "three", "four", "end"]);
    expect(
      model
        .project()
        .blocks.slice(0, 3)
        .map((block) => block.kind),
    ).toEqual(["bullet", "bullet", "bullet"]);
    expect(display.current).toEqual(model.project());
    expect(edit({ type: "paste", range: select("b", 0, 0), text: "x\n".repeat(200) })).toMatchObject({ status: "refused", reason: "too-large" });
    expect(edit({ type: "paste", range: select("b", 0, 0), text: "x".repeat(24_001) })).toMatchObject({ status: "refused", reason: "too-large" });
    expect(edit({ type: "insert", at: point("b", 0), text: "x".repeat(24_001) })).toMatchObject({ status: "refused", reason: "too-large" });
    expect(edit({ type: "paste", range: select("b", 0, 0), text: "a" + atom })).toMatchObject({ status: "refused", reason: "invalid-text" });
  });

  it("puts a line in a callout, splits it there and lifts it out by the command or Backspace at its start", () => {
    const { edit, block, model, display } = fixture([paragraph("a", "river bank"), paragraph("b", "end")]);
    const edges = () => model.project().blocks.map((entry) => entry.callouts?.map(({ ref, first, last }) => [ref, !!first, !!last]));
    const own = "a:callout";
    expect(edit({ type: "toggleCallout", at: point("a", 2) })).toMatchObject({ status: "applied", selection: at(point("a", 2)) });
    expect(block("a")!.callouts).toEqual([{ ref: own, emoji: "💡", first: true, last: true }]);
    expect(edit({ type: "split", at: point("a", 5) })).toMatchObject({ status: "applied" });
    expect(edges()).toEqual([[[own, true, false]], [[own, false, true]], undefined]);
    expect(edit({ type: "toggleCallout", at: point("a", 0) })).toMatchObject({ status: "applied" });
    expect(edit({ type: "joinBackward", at: point("fixture-1", 0) })).toMatchObject({ status: "applied" });
    expect(edges()).toEqual([undefined, undefined, undefined]);
    expect(display.current).toEqual(model.project());
  });

  it("keeps Return, Tab, pasted lines and plain text in a code block, and leaves it after two empty lines or with Shift", () => {
    const code: Block = { ref: "c", kind: "codeBlock", label: "Python", runs: [{ text: `if x:${hardBreak}  go()` }] };
    const { edit, block, texts, model, display } = fixture([code, paragraph("b", "end")]);
    const text = () => blockText(block("c")!).replaceAll(hardBreak, "|");
    expect(edit({ type: "split", at: point("c", 13) })).toMatchObject({ status: "refused" });
    expect(edit({ type: "split", at: point("c", 12) })).toMatchObject({ status: "applied", selection: at(point("c", 13)) });
    expect(edit({ type: "paste", range: select("c", 13, 13), text: "a\r\n\tb" })).toMatchObject({ status: "applied", selection: at(point("c", 17)) });
    expect(text()).toBe("if x:|  go()|a|\tb");
    expect(edit({ type: "indentCode", range: select("c", 0, 12) })).toMatchObject({ status: "applied", selection: select("c", 0, 16) });
    expect(text()).toBe("  if x:|    go()|a|\tb");
    expect(edit({ type: "outdentCode", range: select("c", 14, 14) })).toMatchObject({ status: "applied", selection: at(point("c", 12)) });
    expect(text()).toBe("  if x:|  go()|a|\tb");
    expect(edit({ type: "toggleMark", range: select("c", 0, 4), mark: { type: "bold" } })).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(edit({ type: "indentCode", range: select("b", 0, 1) })).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(plainText(model.project().blocks)).toBe("  if x:\n  go()\na\n\tb\nend");

    const end = () => point("c", blockText(block("c")!).length);
    for (let count = 0; count < 2; count++) edit({ type: "split", at: end() });
    expect(edit({ type: "split", at: end() })).toMatchObject({ status: "applied", selection: at(point("fixture-1", 0)) });
    expect(text()).toBe("  if x:|  go()|a|\tb");
    expect(edit({ type: "exitCode", at: point("c", 0) })).toMatchObject({ status: "applied", selection: at(point("fixture-2", 0)) });
    expect(texts().slice(1)).toEqual(["", "", "end"]);
    expect(display.current).toEqual(model.project());
  });

  it("deletes a known atom as one character and refuses one under a protected span", () => {
    const { edit, block } = fixture([{ ref: "a", kind: "paragraph", runs: [{ text: "x" }, known, { text: "y" }, opaque], protected: [{ from: 3, to: 4 }] }]);
    expect(edit({ type: "delete", range: select("a", 3, 4) })).toMatchObject({ status: "refused", reason: "protected" });
    expect(edit({ type: "insert", at: point("a", 2), text: "z" })).toMatchObject({ status: "applied" });
    expect(block("a")!.runs[2]).toEqual({ text: "z", marks: undefined });
    expect(edit({ type: "delete", range: select("a", 1, 2) })).toMatchObject({ status: "applied" });
    expect(block("a")!.runs).toEqual([{ text: "x" }, { text: "z", marks: undefined }, { text: "y" }, opaque]);
    expect(block("a")!.protected).toEqual([{ from: 3, to: 4 }]);
  });

  it("lifts a list item or a quoted line out on Backspace at its start", () => {
    const { edit, block } = fixture([paragraph("p", "top"), item("a", "task", "do"), { ...paragraph("q", "said"), quote: 2 }]);
    expect(edit({ type: "joinBackward", at: point("a", 0) })).toMatchObject({ status: "applied", selection: at(point("a", 0)) });
    expect(block("a")).toMatchObject({ kind: "paragraph", depth: undefined, checked: undefined });
    expect(edit({ type: "joinBackward", at: point("q", 0) })).toMatchObject({ status: "applied" });
    expect(block("q")!.quote).toBe(1);
    expect(edit({ type: "joinBackward", at: point("q", 0) })).toMatchObject({ status: "applied" });
    expect(block("q")!.quote).toBeUndefined();
    expect(edit({ type: "joinBackward", at: point("q", 0) })).toMatchObject({ status: "applied", selection: at(point("a", 2)) });
    expect(
      block("a")!
        .runs.map((run) => run.text)
        .join(""),
    ).toBe("dosaid");
  });

  it("undoes and redoes edits with the selection from before them, and reports what it can do", () => {
    const { edit, texts, model, display } = fixture([paragraph("a", "ab")]);
    expect(model.state()).toEqual({ canUndo: false, canRedo: false });
    edit({ type: "insert", at: point("a", 2), text: "c" });
    edit({ type: "split", at: point("a", 1) });
    expect(texts()).toEqual(["a", "bc"]);
    expect(model.state()).toEqual({ canUndo: true, canRedo: false });
    expect(edit({ type: "undo" })).toMatchObject({ status: "applied", selection: at(point("a", 1)) });
    expect(texts()).toEqual(["abc"]);
    expect(model.state()).toEqual({ canUndo: true, canRedo: true });
    expect(edit({ type: "redo" })).toMatchObject({ status: "applied" });
    expect(texts()).toEqual(["a", "bc"]);
    expect(display.current).toEqual(model.project());
    model.remoteText("a", { from: 0, to: 0 }, "R");
    expect(model.state()).toEqual({ canUndo: false, canRedo: false });
  });

  it("refuses every edit while read-only", () => {
    const { edit, model } = fixture([paragraph("a", "ab")]);
    model.readOnly = true;
    expect(edit({ type: "insert", at: point("a", 0), text: "x" })).toMatchObject({ status: "refused", reason: "read-only" });
    expect(edit({ type: "undo" })).toMatchObject({ status: "refused", reason: "read-only" });
  });

  it("ships a sample with every presentation the input draws", () => {
    const blocks = new FixtureDocument(sampleNote).project().blocks;
    const has = (test: (block: Block) => boolean) => blocks.some(test);
    expect(has((block) => block.kind === "divider") && has((block) => block.kind === "card" && !!block.icon && !!block.preview)).toBe(true);
    expect(has((block) => (block.quote ?? 0) > 1) && has((block) => !!block.continuation) && has((block) => !!block.align && !!block.color)).toBe(true);
    expect(has((block) => block.kind === "task" && !!block.checked) && has((block) => block.kind === "task" && !block.checked)).toBe(true);
    expect(blocks.filter((block) => block.kind === "ordered").map((block) => block.marker)).toEqual(["1.", "2."]);
    expect(has((block) => block.kind === "bullet" && (block.depth ?? 0) > 0)).toBe(true);
    const atoms = blocks.flatMap((block) => block.runs.filter((run) => run.atom));
    expect(atoms.some((run) => run.atom!.kind === "known") && atoms.some((run) => run.atom!.kind === "opaque")).toBe(true);
    const mentions = blocks.find((block) => block.ref === "mentions")!;
    const offset = blockText(mentions).lastIndexOf(atom);
    expect(mentions.protected).toEqual([{ from: offset, to: offset + 1 }]);
    expect(blocks.every((block) => block.runs.every(validRun))).toBe(true);
  });
});

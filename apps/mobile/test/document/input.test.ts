import { describe, expect, it } from "vitest";
import { FixtureDocument, scriptedRemote } from "../../src/document/input/fixtureModel";
import {
  applyPatch,
  at,
  atom,
  blockText,
  hardBreak,
  mapOffset,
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
  { ref: "opaque", kind: "opaque", runs: [], label: "Database" },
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
      { type: "joinBackward", at: point("task", 0) },
      { type: "insert", at: point("a", 4), text: "x" },
      { type: "delete", range: { from: point("a", 6), to: point("task", 0) } },
    ] satisfies Edit[]) {
      expect(edit(operation)).toMatchObject({ status: "refused", reason: "protected" });
    }
  });

  it("splits, joins, indents, toggles tasks and returns an undo hook refusal", () => {
    const { model, edit } = fixture();
    const split = edit({ type: "split", at: point("task", 2) });
    expect(split).toMatchObject({ status: "applied", selection: at(point("fixture-1", 0)) });
    expect(model.project().blocks.slice(2).map(blockText)).toEqual(["pa", "ck"]);
    expect(edit({ type: "joinBackward", at: point("fixture-1", 0) })).toMatchObject({ status: "applied", selection: at(point("task", 2)) });
    expect(edit({ type: "indent", at: point("task", 0) })).toMatchObject({ status: "applied" });
    expect(edit({ type: "toggleTask", at: point("task", 0) })).toMatchObject({ status: "applied" });
    expect(model.project().blocks[2]).toMatchObject({ checked: true, depth: 1 });
    expect(edit({ type: "undo" })).toMatchObject({ status: "refused", reason: "undo-unavailable" });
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

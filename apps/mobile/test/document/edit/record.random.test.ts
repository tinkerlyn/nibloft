import { expect, it } from "vitest";
import * as Y from "yjs";
import { decodeRecord, encodeRecord, joinRecords, NO_UNIT, recorded, type RowRecord } from "../../../src/document/edit/record";
import { blockText, hardBreak, scalarBoundary, type Edit } from "../../../src/document/input/protocol";
import { content } from "../../../src/document/input/prototypeDocument";
import { bytes, contentDocument, editorFamilies, loadDocument, point, range } from "./helpers";
import { idsOf, recordingEditor, shownBy, unitsOf, type Attempt } from "./record-fixture";

/**
 * The record of every attempt of a random walk through the controller, on the documents of the web's editor (marks, lists,
 * quotes, inline nodes, protected and unknown blocks): batches as the input view sends them, pastes of several lines with
 * hard breaks over ranges, Enter, joins, block types, undo and redo.
 *
 * `different`: every character typed is another one, so what a unit is follows from its character alone. `repeated`: only
 * three letters are typed; there each unit told must show its character, and none may be left out. Which of two equal
 * letters stands for which is checked by place in the document model's own walks.
 *
 * NIBLOFT_RECORD_SEEDS (300) and NIBLOFT_RECORD_FIRST_SEED (1) choose the seeds, and print what the run held.
 */
const SEEDS = Number(process.env.NIBLOFT_RECORD_SEEDS ?? 300);
const FIRST = Number(process.env.NIBLOFT_RECORD_FIRST_SEED ?? 1);
const STEPS = 40;

function random(seed: number) {
  let state = Math.imul(seed, 0x9e3779b1);
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number) => Math.floor(next() * below);
  return { next, int, pick: <T>(values: readonly T[]): T => values[int(values.length)]!, chance: (share: number) => next() < share };
}

/** A hard break and the newline character that stands for one in code show the same: a line break. */
const asBreak = (character: string | undefined) => (character === "\n" ? hardBreak : character);

function walk(seed: number, different: boolean, totals: Record<string, number>) {
  const r = random(seed);
  const add = (name: string, count = 1) => (totals[name] = (totals[name] ?? 0) + count);
  let next = 0;
  // Characters of one unit: two of a surrogate pair's halves would not be different.
  const token = (size: number) => Array.from({ length: size }, () => (different ? String.fromCharCode(0x4e00 + next++) : r.pick(["a", "b", "c"]))).join("");
  const client = 100_000 + seed;
  const own = [content.paragraph(null, token(8)), content.paragraph(null, token(6)), content.paragraph(null, "")];
  const doc = r.chance(0.8) ? loadDocument(bytes(r.pick(Object.values(editorFamilies) as string[])), client) : contentDocument(own, client);

  const log: string[] = [];
  const shows = new Map<string, string>();
  /** The unit that first showed a character; undefined for one the document began with more than once. */
  const first = new Map<string, string | undefined>();
  for (const [id, character] of unitsOf(doc, true)) {
    shows.set(id, character);
    first.set(character, first.has(character) ? undefined : id);
  }
  /** What the records say a unit is: typed, or the unit it stands for. */
  const says = new Map<string, string>();
  const rows: { typed: string; record: RowRecord }[] = [];
  /** Whether equal letters have changed places so far, or something was written that nothing tells. */
  let equal = false;
  const holds = (what: string, value: unknown, expected: unknown) => {
    if (!Object.is(value, expected)) expect(value, `seed ${seed}, ${what}, after ${log.slice(-4).join("; ")}`).toEqual(expected);
  };

  const attempted = ({ edits, updates, typed, record }: Attempt) => {
    log.push(edits.map((edit) => ("text" in edit ? `${edit.type} ${JSON.stringify(edit.text)}` : edit.type)).join(" + "));
    add("attempts");
    if (edits[0]!.type === "undo" || edits[0]!.type === "redo") add("undone");
    if (edits[0]!.type === "paste" && /[\r\n]/.test(typed)) add("pastes of lines");
    const undone = edits[0]!.type === "undo" || edits[0]!.type === "redo";
    const broken = edits.some((edit) => "fragment" in edit) ? asBreak : (character: string | undefined) => character;
    const live = unitsOf(editor.context.doc);
    const inserted = new Set<string>();
    for (const item of updates.flatMap((update) => Y.decodeUpdate(update).structs)) {
      if (!(item instanceof Y.Item)) continue;
      const ids = idsOf({ client: item.id.client, clock: item.id.clock, len: item.length });
      for (const id of ids) inserted.add(id);
      for (const [offset, character] of shownBy(item).entries()) shows.set(ids[offset]!, character);
    }
    for (const [id, character] of live) shows.set(id, character);
    rows.push({ typed, record });
    if (!record.complete) {
      // Equal letters that had changed places are back in their own: no copy says that. Or text was typed over a
      // selection, and an old letter stands in the place of a typed one.
      const over = edits.some((edit) => "range" in edit && "text" in edit && edit.text && edit.range.from.offset !== edit.range.to.offset);
      holds("complete", undone ? equal : over && (!different || typed.includes(hardBreak)), true);
      equal = true;
      add(undone ? "undone with nothing told" : "typed over with nothing told");
      for (const id of inserted) says.set(id, says.get(id) ?? "unknown");
      return;
    }

    let at = 0;
    for (const range of record.typed) {
      if (range.clock === NO_UNIT) {
        for (const character of typed.slice(at, at + range.len)) {
          if (different) holds("only a line break has no unit", /[\r\n]/.test(character), true);
          add(/[\r\n]/.test(character) ? "line breaks" : "shown by an equal unit");
        }
      } else {
        for (const [offset, id] of idsOf(range).entries()) {
          // What was pasted with its structure has the line breaks of code as the display writes them.
          holds("the unit shows what was typed", broken(shows.get(id)), broken(typed[at + offset]));
          holds("a typed unit is new and told once", inserted.has(id) && !says.has(id), true);
          says.set(id, "typed");
        }
        add("typed", range.len);
      }
      at += range.len;
    }
    holds("all of the typed text", at, typed.length);
    const back = new Set(record.back.flatMap(idsOf));
    const stood = new Set<string>();
    for (const copy of record.copies) {
      const sources = idsOf({ ...copy, ...copy.source });
      for (const [offset, id] of idsOf(copy).entries()) {
        const source = sources[offset]!;
        holds("a copy shows what its source does", asBreak(shows.get(id)), asBreak(shows.get(source)));
        if (!inserted.has(id) || says.has(id)) {
          // One that was there, or that an earlier step of a paste wrote, in an equal one's place.
          holds("an edit did it, no undo", undone, false);
          if (different) holds("what is typed has no equal one", /[\u4e00-\u9fff]/.test(shows.get(id)!), false);
          stood.add(id);
          equal = true;
          continue;
        }
        says.set(id, source);
        // Every typed character is another one: a copy is of typing if its character was typed.
        if (different && rootOf(id) !== "unknown") holds("back", back.has(id), undone && rootOf(id) === "typed");
      }
      add("copied", copy.len);
    }
    const sources = record.copies.flatMap((copy) => idsOf({ ...copy, ...copy.source }));
    for (const id of sources) if (live.has(id)) holds("its source went, or stands for another one now", stood.has(id), true);
    add("in an equal one's place", stood.size);
    add("back", back.size);
    for (const id of inserted) if (live.has(id)) holds("every unit told", says.has(id), true);
    if (different) {
      for (const [id, character] of live) {
        if (!first.has(character)) first.set(character, id);
        const original = first.get(character);
        if (!original || character.length !== 1 || asBreak(character) === hardBreak) continue;
        // What such an undo brought back is not told.
        const [is, was] = [rootOf(id), rootOf(original)];
        if (is !== "unknown" && was !== "unknown") holds(`what ${character} is`, is, was);
      }
    }
    expect(decodeRecord(encodeRecord(record), typed)).toEqual(record);
  };
  const rootOf = (id: string) => {
    const ends = new Set(["typed", "unknown"]);
    for (let next = says.get(id); next && !ends.has(next); next = says.get(id)) id = next;
    return says.get(id) ?? id;
  };

  const editor = recordingEditor(doc, attempted);
  const lines = () => {
    const line = () => (r.chance(0.2) ? "" : r.chance(0.3) ? Array.from({ length: 1 + r.int(4) }, () => token(r.int(3))).join(hardBreak) : token(1 + r.int(3)));
    return Array.from({ length: 1 + r.int(5) }, line).join(r.pick(["\n", "\r\n"]));
  };
  /** Lines with their structure, cut open at both ends or not at all. */
  const copied = () => {
    const inline = () =>
      Array.from({ length: r.int(4) }, () =>
        r.chance(0.2) ? { type: "hardBreak" } : { type: "text", text: token(1 + r.int(3)), marks: r.chance(0.3) ? [{ type: "bold" }] : [] },
      );
    const line = () => ({ type: "paragraph", content: inline() });
    const block = () =>
      r.pick([
        line,
        () => ({ ...line(), type: "heading", attrs: { level: 1 + r.int(3) } }),
        () => ({ type: "bulletList", content: Array.from({ length: 1 + r.int(2) }, () => ({ type: "listItem", content: [line()] })) }),
        () => ({ type: "blockquote", content: [line()] }),
        () => ({ type: "codeBlock", content: [{ type: "text", text: [token(1), token(1 + r.int(2))].join("\n") }] }),
        () => ({ type: "horizontalRule" }),
      ])();
    const open = r.int(2);
    add("pastes with structure");
    return JSON.stringify({
      version: 1,
      openStart: open,
      openEnd: open,
      content: open ? [line(), ...Array.from({ length: r.int(3) }, block), line()] : [block()],
    });
  };
  for (let step = 0; step < STEPS; step++) {
    if (r.chance(0.6)) editor.pause();
    const block = r.pick(editor.replica.blocks);
    const { ref } = block;
    const text = blockText(block);
    const offset = () => {
      const at = r.int(text.length + 1);
      return scalarBoundary(text, at) ? at : at - 1;
    };
    const at = offset();
    const span = () => {
      const other = offset();
      return range(ref, Math.min(at, other), Math.max(at, other));
    };
    const typing = () => {
      const edits: Edit[] = [];
      let place = at;
      for (let count = 1 + r.int(6); count > 0; count--) {
        const text = r.chance(0.1) ? hardBreak : token(1 + r.int(2));
        edits.push({ type: "insert", at: point(ref, place), text });
        place += text.length;
      }
      if (r.chance(0.3)) edits.push({ type: "split", at: point(ref, place) });
      return edits;
    };
    const kind = block.kind === "codeBlock" && r.chance(0.15) ? -1 : r.int(100);
    if (kind < 0) add("code indented");
    const below = editor.replica.blocks[editor.replica.blocks.indexOf(block) + 1 + r.int(3)];
    const format = r.pick(["paragraph", "heading1", "bullet", "ordered", "task", "quote", "callout", "indent", "outdent"] as const);
    const lineFormats = below && r.chance(0.05);
    const edits: Edit[] = lineFormats
      ? [{ type: "formatBlocks", range: { from: point(ref, at), to: point(below.ref, r.int(2) && blockText(below).length) }, format }]
      : kind < 0
        ? [{ type: r.pick(["indentCode", "indentCode", "outdentCode"] as const), range: span() }]
        : kind < 12
          ? [{ type: "replace", range: span(), text: r.chance(0.2) ? token(1) + hardBreak + token(1) : token(1 + r.int(3)) }]
          : kind < 22
            ? [{ type: "split", at: point(ref, at) }]
            : kind < 32
              ? [{ type: "joinBackward", at: point(ref, 0) }]
              : kind < 38
                ? [{ type: "joinForward", at: point(ref, text.length) }]
                : kind < 43
                  ? [{ type: "toggleMark", range: span(), mark: r.pick([{ type: "bold" }, { type: "code" }, { type: "color", color: "red" }] as const) }]
                  : kind < 45
                    ? [{ type: "setLink", range: span(), href: "https://example.org/x" }]
                    : kind < 50
                      ? [{ type: r.pick(["indent", "outdent", "toggleTask"] as const), at: point(ref, at) }]
                      : kind < 56
                        ? [
                            {
                              type: "setBlockType",
                              at: point(ref, at),
                              blockType: r.pick(["paragraph", "heading1", "bullet", "ordered", "task", "codeBlock"] as const),
                            },
                          ]
                        : kind < 68
                          ? [{ type: "paste", range: span(), text: lines(), ...(r.chance(0.4) && { fragment: copied() }) }]
                          : kind < 71
                            ? [{ type: "insertBlock", at: point(ref, at), blockType: r.pick(["divider", "quote"] as const) }]
                            : kind < 73
                              ? [{ type: "deleteBlock", block: ref }]
                              : kind < 87
                                ? [{ type: r.chance(0.6) ? "undo" : "redo" }]
                                : typing();
    const { acks, took } = editor.batch(...edits);
    for (const { status } of acks) add(status);
    if (lineFormats && acks[0].status === "applied") add("several formatted");
    holds("nothing written outside an attempt", took.length, 0);
  }

  // The rows the attempts become, merged as a journal merges them: neighbours, some and then all of them.
  for (let size = 1 + r.int(6); rows.length > 1; size = rows.length) {
    const taken = rows.splice(0, size);
    const typed = taken.map((row) => row.typed).join("");
    const joined = joinRecords(taken)!;
    const listed = (record: RowRecord) =>
      [record.typed, record.copies, record.copies.map((copy) => ({ ...copy, ...copy.source })), record.back].map((ranges) => ranges.flatMap(idsOf));
    const each = taken.map(({ record }) => listed(record));
    for (const [list, ids] of listed(joined).entries()) holds("the units of merged rows, in order", ids.join(), each.flatMap((lists) => lists[list]!).join());
    holds("merged rows decide", recorded([joined]), recorded(taken.map(({ record }) => record)));
    expect(decodeRecord(encodeRecord(joined), typed)).toEqual(joined);
    rows.unshift({ typed, record: joined });
    add("merged");
  }
  editor.destroy();
}

it.each([
  ["different", true],
  ["repeated", false],
])(
  "the record of every attempt of the controller is complete, or tells nothing for a reason, with %s characters",
  (name, different) => {
    const totals: Record<string, number> = {};
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) walk(seed, different, totals);
    if (process.env.NIBLOFT_RECORD_SEEDS) console.log(`${name}, seeds ${FIRST} to ${FIRST + SEEDS - 1}: ${JSON.stringify(totals)}`);
    // The walk holds what it is there for.
    if (SEEDS < 300) return;
    expect(Math.min(totals.typed!, totals.copied!, totals.back!, totals["pastes of lines"]!)).toBeGreaterThan(100);
    const untold = (totals["undone with nothing told"] ?? 0) + (totals["typed over with nothing told"] ?? 0);
    expect(untold / totals.attempts!).toBeLessThan(0.05);
  },
  600_000,
);

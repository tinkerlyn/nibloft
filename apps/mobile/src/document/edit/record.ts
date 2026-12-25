import * as Y from "yjs";
import { standsFor, type CopyRange, type UnitRange, type Written } from "../../reuse/document";
import { atom, hardBreak } from "../input/protocol";

/**
 * What the units a journal row inserted are, told by the edits themselves (`writtenBy` of the document model) and never
 * found by comparing text. IDs only, no text. Every editor row is written with one (`document_updates.written`), and a
 * build replays the iPad's own rows by them (moves.ts): see "Records of edits" in this folder's README. The model's README
 * says what each part means and how it is stored.
 */
export type RowRecord = {
  kind: RowKind;
  /** Every inserted unit that shows is told, and every character of the row's typed text. Only then may a record decide. */
  complete: boolean;
  /**
   * The units that show the row's typed text, in its order; their lengths add up to its length. `NO_UNIT` for a
   * character no unit of this row shows (a line break Enter made, a letter an equal one stands for), `UNKNOWN` for text
   * the write point could not line up.
   */
  typed: UnitRange[];
  /**
   * Units that stand for another unit from this row on: Enter, a join, a block made another one, an undo, a repair. Most
   * are the row's own; one that was there can take an equal one's place. In order: each names what its source stood for
   * until then. No range names what it wrote earlier in itself, so one can be read as a whole.
   */
  copies: CopyRange[];
  /** Units the row deletes only because the unit they are a copy of is gone from the server's state. */
  gone: CopyRange[];
  /** Units whose text is recovery text now. */
  moved: UnitRange[];
  /** The copies an undo or a redo made of what this person typed in this opening of the page. */
  back: UnitRange[];
};
/** Who wrote the row: the person, the tracker's repair, the sender's naming row, or what the server lost and this iPad sends back. */
export const ROW_KINDS = ["edit", "repair", "naming", "server"] as const;
export type RowKind = (typeof ROW_KINDS)[number];

/** Clocks of ranges in `typed` that name no unit; their client is 0. */
export const NO_UNIT = -1;
export const UNKNOWN = -2;

export const emptyRecord = (kind: RowKind = "edit"): RowRecord => ({ kind, complete: true, typed: [], copies: [], gone: [], moved: [], back: [] });

/**
 * Whether records may decide for these rows: each has one, and it is complete. Otherwise none decides, so a page with
 * rows of an earlier build is treated as that build would have.
 */
export const recorded = (records: readonly (RowRecord | undefined)[]) => records.every((record) => !!record?.complete);

/**
 * How many letters a row's record says stand in another one's place though the row (`bytes`) did not write them: equal
 * letters that were there and stayed, as after an Enter in "the the the place". None for bytes that cannot be read, which
 * no build applies either.
 */
export function stayedIn({ copies }: RowRecord, bytes: Uint8Array): number {
  if (!copies.length) return 0;
  try {
    const { from, to } = Y.parseUpdateMeta(bytes);
    return copies.reduce((count, { client, clock, len }) => {
      const written = Math.min(clock + len, to.get(client) ?? 0) - Math.max(clock, from.get(client) ?? 0);
      return count + len - Math.max(0, written);
    }, 0);
  } catch {
    return 0;
  }
}

type Id = { client: number; clock: number };
const keyOf = ({ client, clock }: Id) => `${client}:${clock}`;
const follows = (last: UnitRange, { client, clock }: Id) =>
  last.client === client && (clock < 0 ? last.clock === clock : last.clock >= 0 && last.clock + last.len === clock);
const nowhere = { client: 0, clock: NO_UNIT };
const unknownText = (text: string): UnitRange[] => (text ? [{ client: 0, clock: UNKNOWN, len: text.length }] : []);
const lengthOf = (ranges: readonly UnitRange[]) => ranges.reduce((sum, { len }) => sum + len, 0);

function push(list: UnitRange[], { client, clock, len }: UnitRange) {
  const last = list[list.length - 1];
  if (!len) return;
  if (last && follows(last, { client, clock })) last.len += len;
  else list.push({ client, clock, len });
}

function pushCopy(list: CopyRange[], { client, clock, len, source }: CopyRange) {
  const last = list[list.length - 1];
  const goesOn = last && follows(last, { client, clock }) && last.source.client === source.client && last.source.clock + last.len === source.clock;
  // Rows merged into one: what a later one copied can be what an earlier one had written right before.
  const fromLast = last && source.client === last.client && source.clock < clock && source.clock + len > last.clock;
  if (goesOn && !fromLast) last.len += len;
  else list.push({ client, clock, len, source: { client: source.client, clock: source.clock } });
}

/** The units the person typed in this opening of the page, and their copies: in memory, as an undo reaches no further back. */
export class TypedHere {
  /** Set by a write nothing tells: from then on it is not known what was typed here, so no `back` is. */
  lost = false;
  /** Per client, sorted by clock; no two touch. */
  private readonly clients = new Map<number, { clock: number; end: number }[]>();

  add({ typed, copies }: RowRecord) {
    for (const range of typed) if (range.clock >= 0) this.put(range);
    // A copy of something typed here is typed here too, so nothing has to follow copies later. One that was typed here
    // and stands for something else now is not.
    for (const { client, clock, len, source } of copies) {
      const parts = this.partsOf(source, len);
      this.cut({ client, clock, len });
      for (const part of parts) this.put({ client, clock: clock + part.clock - source.clock, len: part.len });
    }
  }

  /** The parts of the units from one on that were typed here. */
  partsOf({ client, clock }: Id, len: number): { clock: number; len: number }[] {
    const list = this.clients.get(client) ?? [];
    const parts: { clock: number; len: number }[] = [];
    for (let at = firstReaching(list, clock + 1); at < list.length && list[at]!.clock < clock + len; at++) {
      const from = Math.max(clock, list[at]!.clock);
      parts.push({ clock: from, len: Math.min(clock + len, list[at]!.end) - from });
    }
    return parts;
  }

  private cut({ client, clock, len }: UnitRange) {
    const list = this.clients.get(client) ?? [];
    const from = firstReaching(list, clock + 1);
    let to = from;
    while (to < list.length && list[to]!.clock < clock + len) to++;
    if (to === from) return;
    const rest = [
      { clock: list[from]!.clock, end: clock },
      { clock: clock + len, end: list[to - 1]!.end },
    ];
    list.splice(from, to - from, ...rest.filter((part) => part.clock < part.end));
  }

  private put({ client, clock, len }: UnitRange) {
    let list = this.clients.get(client);
    if (!list) this.clients.set(client, (list = []));
    const from = firstReaching(list, clock);
    let to = from;
    const range = { clock, end: clock + len };
    for (; to < list.length && list[to]!.clock <= clock + len; to++) {
      range.clock = Math.min(range.clock, list[to]!.clock);
      range.end = Math.max(range.end, list[to]!.end);
    }
    list.splice(from, to - from, range);
  }
}

/** The first of some sorted ranges that ends at a clock or after it. */
function firstReaching(list: readonly { end: number }[], clock: number): number {
  let [low, high] = [0, list.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle]!.end < clock) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** A typed character: the unit it was typed as (`NO_UNIT`: an equal one was there), and the unit that shows it now. */
type Typed = { own: Id; shown: Id };

/**
 * The record of one attempt (an edit, a paste, an undo) or repair. `writes`: what each of its transactions wrote, in
 * order, undefined for one the model could not tell; `text`: what the person typed in it; `here`: what was typed since
 * the page was opened, for `back`, to which this adds what the attempt typed.
 *
 * It checks itself: units that do not show exactly `text` are written as `UNKNOWN`, and the record is not complete. An
 * error in it gives such a record too, and never reaches the edit.
 */
export function recordOf(doc: Y.Doc, writes: readonly (Written | undefined)[], text: string, kind: RowKind = "edit", here?: TypedHere): RowRecord {
  try {
    return told(doc, writes, text, kind, here);
  } catch {
    if (here) here.lost = true;
    return { ...emptyRecord(kind), complete: false, typed: unknownText(text) };
  }
}

function told(doc: Y.Doc, writes: readonly (Written | undefined)[], text: string, kind: RowKind, here: TypedHere | undefined): RowRecord {
  const record = emptyRecord(kind);
  /** The characters each write typed. */
  const typed: Typed[][] = [];
  /** The typed characters by the unit that shows each now: a later step of a paste can move what an earlier one typed. */
  const shown = new Map<string, Typed>();
  const moves = writes.some((written) => written?.copies.length);
  for (const written of writes) {
    if (!written) {
      record.complete = false;
      if (here) here.lost = true;
      continue;
    }
    if (written.undone && here?.lost) record.complete = false;
    for (const copy of written.copies) {
      const { client, clock, len, source } = copy;
      pushCopy(record.copies, copy);
      if (written.undone && here) {
        for (const part of here.partsOf(source, len)) push(record.back, { client, clock: clock + part.clock - source.clock, len: part.len });
      }
      for (let offset = 0; shown.size && offset < len; offset++) {
        const from = keyOf({ client: source.client, clock: source.clock + offset });
        const character = shown.get(from);
        if (!character) continue;
        shown.delete(from);
        character.shown = { client, clock: clock + offset };
        shown.set(keyOf(character.shown), character);
      }
    }
    for (const copy of written.gone) pushCopy(record.gone, copy);
    const characters: Typed[] = [];
    for (const { client, clock, len, inserted } of written.typed) {
      for (let offset = 0; offset < len; offset++) {
        const unit = { client, clock: clock + offset };
        const character = { own: inserted ? unit : nowhere, shown: unit };
        characters.push(character);
        if (moves) shown.set(keyOf(unit), character);
      }
    }
    if (characters.length) typed.push(characters);
  }
  const units = lineUp(doc, typed, text);
  record.typed = units ?? unknownText(text);
  if (!units) {
    record.complete = false;
    // Something was typed here that this does not name, so an undo of its undo could not say what it brings back.
    if (here) here.lost = true;
  }
  here?.add(record);
  return record;
}

/**
 * The stretches of `text` in the order the controller writes them (`pasteLines` and `insertText` in controller.ts): line by
 * line, and of a line with hard breaks the last one before the others. Line breaks are no stretch: Enter makes blocks.
 */
function* stretchesOf(text: string): Generator<{ from: number; to: number }> {
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    const breaks: number[] = [];
    for (let at = line[0].indexOf(hardBreak); at >= 0; at = line[0].indexOf(hardBreak, at + 1)) breaks.push(line.index + at);
    const end = line.index + line[0].length;
    const last = breaks.pop();
    const first = breaks[0] ?? last ?? end;
    if (first > line.index) yield { from: line.index, to: first };
    if (last === undefined) continue;
    yield { from: last, to: last + 1 };
    for (const [index, at] of breaks.entries()) {
      const next = breaks[index + 1] ?? last;
      yield { from: at, to: at + 1 };
      if (next > at + 1) yield { from: at + 1, to: next };
    }
    if (end > last + 1) yield { from: last + 1, to: end };
  }
}

/**
 * The units of each character of `text`, from what each write typed, in order; undefined if they do not show exactly it.
 * Into code, text goes in one write, and a line break in it is a character like any other. Copied content goes in one
 * write too, in reading order.
 */
function lineUp(doc: Y.Doc, written: readonly Typed[][], text: string): UnitRange[] | undefined {
  const inLines = placesOf(doc, written, text, stretchesOf(text));
  return inLines ?? (text.includes("\n") ? placesOf(doc, written, text, [{ from: 0, to: text.length }]) : undefined) ?? inOneWrite(doc, written, text);
}

/** Each line is in a block of its own, or the line breaks between them are none. */
function inOneWrite(doc: Y.Doc, [characters, ...others]: readonly Typed[][], text: string): UnitRange[] | undefined {
  if (!characters || others.length) return undefined;
  const lines = [...text.matchAll(/[^\n]+/g)].map(({ index, 0: line }) => ({ from: index, to: index + line.length }));
  let at = 0;
  const written = lines.map(({ from, to }) => characters.slice(at, (at += to - from)));
  if (at !== characters.length) return undefined;
  const blocks = written.map((line) => new Set(line.map(({ shown }) => blockOf(doc, shown))));
  if (blocks.some(({ size }) => size !== 1) || new Set(blocks.flatMap((block) => [...block])).size !== lines.length) return undefined;
  return placesOf(doc, written, text, lines);
}

/** The block a unit is in the text of. */
function blockOf(doc: Y.Doc, unit: Id) {
  const parent = itemOf(doc, unit)?.parent;
  return parent instanceof Y.XmlText ? parent.parent : parent;
}

function placesOf(doc: Y.Doc, written: readonly Typed[][], text: string, stretches: Iterable<{ from: number; to: number }>): UnitRange[] | undefined {
  const places = new Array<Typed | undefined>(text.length);
  let next = 0;
  for (const { from, to } of stretches) {
    const characters = written[next++];
    if (characters?.length !== to - from) return undefined;
    for (const [offset, character] of characters.entries()) {
      const shows = characterOf(doc, character.shown);
      // A line break of code, as the display writes it.
      if (shows !== text[from + offset] && !(shows === "\n" && text[from + offset] === hardBreak)) return undefined;
      places[from + offset] = character;
    }
  }
  if (next < written.length) return undefined;
  const units: UnitRange[] = [];
  for (const character of places) push(units, { ...(character?.own ?? nowhere), len: 1 });
  return units;
}

/** The item that holds a unit, unless it is deleted or this document does not have it. */
function itemOf(doc: Y.Doc, { client, clock }: Id): Y.Item | undefined {
  const structs = doc.store.clients.get(client);
  if (!structs || clock < 0 || clock >= Y.getState(doc.store, client)) return undefined;
  const item = structs[Y.findIndexSS(structs as never, clock)];
  return item instanceof Y.Item && !item.deleted ? item : undefined;
}

/** The character a unit shows, a hard break and any other inline item (a mention, a date) as the display protocol writes them. */
function characterOf(doc: Y.Doc, unit: Id): string | undefined {
  const item = itemOf(doc, unit);
  if (item?.content instanceof Y.ContentString) return item.content.str[unit.clock - item.id.clock];
  const node = item?.content instanceof Y.ContentType ? item.content.type : undefined;
  if (!(node instanceof Y.XmlElement)) return undefined;
  return node.nodeName === "hardBreak" ? hardBreak : atom;
}

/**
 * The record of rows merged into one, whose typed texts are joined in the same order; undefined if none has a record.
 * A row without one, or whose record does not add up to its typed text, counts as `UNKNOWN` text of its length. A naming
 * row belongs with no other kind: merged with one, nothing would say any more that the sender wrote it, so the result is
 * not complete and decides nothing.
 */
export function joinRecords(rows: readonly { record?: RowRecord; typed: string }[]): RowRecord | undefined {
  if (rows.every(({ record }) => !record)) return undefined;
  const kind = rows[0]!.record?.kind;
  const joined = emptyRecord(rows.every(({ record }) => record?.kind === kind) ? kind : "edit");
  if (joined.kind !== "naming" && rows.some(({ record }) => record?.kind === "naming")) joined.complete = false;
  for (const { record, typed } of rows) {
    if (!record?.complete) joined.complete = false;
    if (!record || lengthOf(record.typed) !== typed.length) {
      joined.complete = false;
      for (const range of unknownText(typed)) push(joined.typed, range);
      continue;
    }
    for (const range of record.typed) push(joined.typed, range);
    for (const copy of record.copies) pushCopy(joined.copies, copy);
    for (const copy of record.gone) pushCopy(joined.gone, copy);
    for (const range of record.moved) push(joined.moved, range);
    for (const range of record.back) push(joined.back, range);
  }
  return joined;
}

/** A row of a page as it is stored: its typed text and, when it has one that can be read, its record. */
export type RecordedRow = { operationId: string; typed: string; record?: RowRecord };

/**
 * What a naming plan (strict.ts, `planNames`) does to the rows it was made for, which it finds by comparing text.
 * `typed`: the new typed text of each row that gave some to the recovery text, by operation ID; `moved`: the units whose
 * text that is, by the row it was taken from; `named`: every unit the naming row names.
 */
export type NamingMoves = {
  typed: ReadonlyMap<string, string>;
  moved: ReadonlyMap<string, readonly UnitRange[]>;
  named: readonly UnitRange[];
};

/**
 * The records after a naming plan, for the write that carries it out: of each row in `plan.typed`, whose units leave
 * `typed` and enter `moved`, and of the naming row. `rows`: every unacknowledged row of the page when the plan is carried
 * out, in order, so also what was typed since it was made: that can only make a record incomplete without need.
 * `deleted`: whether the server's state has a unit and shows it deleted.
 *
 * The naming row's `gone` pairs a copy it names with the unit that copy stands for, when that is gone from the server's
 * state. It is complete if that or recovery text is the reason for every unit it names; a block is no unit, and goes with
 * what it held.
 *
 * The plan compares text, and the records say what each unit is. A record is complete only where the two agree: they
 * can take two equal letters for each other. Nor is one where a row of the page has no complete record.
 */
export function recordsAfterNaming(
  rows: readonly RecordedRow[],
  plan: NamingMoves,
  deleted: (unit: Id) => boolean,
): { rows: Map<string, { text: string; record: RowRecord }>; naming: RowRecord } {
  const whole = recorded(rows.map(({ record }) => record));
  const copies = rows.flatMap(({ record }) => record?.copies ?? []);
  const naming = { ...emptyRecord("naming"), complete: whole };
  const changed = new Map<string, { text: string; record: RowRecord }>();
  /** Typing that is recovery text, of this plan and earlier ones. */
  const recovery = rows.flatMap(({ record }) => record?.moved ?? []);
  const stored = new Map(rows.map((row) => [row.operationId, row]));
  for (const [operationId, text] of plan.typed) {
    const { typed: before = "", record } = stored.get(operationId) ?? {};
    // The plan names them one by one; joined first, the lists below are gone through once per run, not once per character.
    const ranges: UnitRange[] = [];
    for (const range of plan.moved.get(operationId) ?? []) push(ranges, range);
    const units = ranges.flatMap((range) => standsFor(copies, range).map(({ source }) => source));
    const parts = record && whole ? without(record.typed, before, units) : undefined;
    if (record && parts?.text === text) {
      const moved = [...record.moved];
      for (const range of parts.taken) push(moved, range);
      recovery.push(...parts.taken);
      changed.set(operationId, { text, record: { ...record, typed: parts.left, moved } });
    } else {
      naming.complete = false;
      changed.set(operationId, { text, record: { ...(record ?? emptyRecord()), complete: false, typed: unknownText(text) } });
    }
  }
  const typed = rows.flatMap(({ record }) => record?.typed ?? []);
  for (const range of plan.named) {
    for (const { unit, source } of standsFor(copies, range)) {
      for (let offset = 0; offset < source.len; offset++) {
        const at = { client: source.client, clock: source.clock + offset };
        const copy = { client: unit.client, clock: unit.clock + offset };
        if (within(recovery, at)) continue;
        if (within(typed, at)) naming.complete = false;
        // Neither typed nor a copy: a block.
        else if (keyOf(at) === keyOf(copy)) continue;
        else if (deleted(at)) pushCopy(naming.gone, { ...copy, len: 1, source: at });
        else naming.complete = false;
      }
    }
  }
  return { rows: changed, naming };
}

const within = (ranges: readonly UnitRange[], { client, clock }: Id) =>
  ranges.some((range) => range.client === client && range.clock <= clock && clock < range.clock + range.len);

/**
 * A row's typed text without the characters some units show, and the units on both sides; undefined unless each of
 * `units` shows one of its own.
 */
function without(typed: readonly UnitRange[], text: string, units: readonly UnitRange[]): { text: string; left: UnitRange[]; taken: UnitRange[] } | undefined {
  const wanted = new Set(units.flatMap(({ client, clock, len }) => Array.from({ length: len }, (_, offset) => keyOf({ client, clock: clock + offset }))));
  if (wanted.size !== lengthOf(units)) return undefined;
  const [left, taken]: [UnitRange[], UnitRange[]] = [[], []];
  let [rest, at] = ["", 0];
  for (const { client, clock, len } of typed) {
    for (let offset = 0; offset < len; offset++, at++) {
      const unit = { client, clock: clock < 0 ? clock : clock + offset, len: 1 };
      if (clock >= 0 && wanted.delete(keyOf(unit))) push(taken, unit);
      else {
        push(left, unit);
        rest += text[at];
      }
    }
  }
  return wanted.size ? undefined : { text: rest, left, taken };
}

const VERSION = 1;
/** A record that would take more is not stored: the row then has none. */
export const RECORD_LIMIT = 64 * 1024;
/** More units than a row can hold (its update is at most 128 KiB), and few enough to go through one by one. */
const UNIT_LIMIT = 1 << 20;
const LISTS = ["typed", "copies", "gone", "moved", "back"] as const;
/** What stands before a range: one of these two, or the index of its client plus `CLIENTS`. */
const [TAG_NO_UNIT, TAG_UNKNOWN, CLIENTS] = [0, 1, 2];

/** The stored form of a record, as the model's README describes it; undefined for one over the limits. */
export function encodeRecord(record: RowRecord): Uint8Array | undefined {
  const bytes = [VERSION, ROW_KINDS.indexOf(record.kind) * 2 + (record.complete ? 1 : 0)];
  const write = (value: number) => {
    for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
    bytes.push(value);
  };
  const lists: readonly (readonly (UnitRange & { source?: Id })[])[] = LISTS.map((name) => record[name]);
  const indexes = new Map<number, number>();
  for (const list of lists) {
    for (const { client, clock, source } of list) {
      if (clock >= 0 && !indexes.has(client)) indexes.set(client, indexes.size);
      if (source && !indexes.has(source.client)) indexes.set(source.client, indexes.size);
    }
  }
  write(indexes.size);
  for (const client of indexes.keys()) write(client);
  const ends = new Map<number, number>();
  const writeUnit = ({ client, clock }: Id, len: number) => {
    const step = clock - (ends.get(client) ?? 0);
    write(indexes.get(client)! + CLIENTS);
    write(step < 0 ? -2 * step - 1 : 2 * step);
    ends.set(client, clock + len);
  };
  let units = 0;
  for (const list of lists) {
    write(list.length);
    for (const { client, clock, len, source } of list) {
      units += len;
      if (units > UNIT_LIMIT || bytes.length > RECORD_LIMIT) return undefined;
      write(len);
      if (clock < 0) write(clock === NO_UNIT ? TAG_NO_UNIT : TAG_UNKNOWN);
      else writeUnit({ client, clock }, len);
      if (source) writeUnit(source, len);
    }
  }
  return bytes.length > RECORD_LIMIT ? undefined : Uint8Array.from(bytes);
}

/**
 * A stored record; undefined, and never an error, for bytes that are damaged, too long or in another version's form, and
 * for a record that does not add up to the row's typed text: the row then has none. `typed` is undefined for a row
 * whose typed text is no longer kept (an acknowledged one). Each step takes a byte, so it ends within the bytes' length.
 */
export function decodeRecord(bytes: Uint8Array | null | undefined, typed: string | undefined): RowRecord | undefined {
  if (!bytes || bytes.length > RECORD_LIMIT || bytes[0] !== VERSION) return undefined;
  const kind = ROW_KINDS[bytes[1]! >> 1];
  if (!kind) return undefined;
  const record = { ...emptyRecord(kind), complete: bytes[1]! % 2 === 1 };
  let at = 2;
  let sound = true;
  const wrong = () => {
    sound = false;
    return 0;
  };
  const read = (): number => {
    let value = 0;
    for (let scale = 1; at < bytes.length && value <= Number.MAX_SAFE_INTEGER; scale *= 128) {
      const byte = bytes[at++]!;
      value += (byte % 128) * scale;
      if (byte < 128) return value <= Number.MAX_SAFE_INTEGER ? value : wrong();
    }
    return wrong();
  };
  /** How many follow: each takes at least a byte. */
  const readCount = () => {
    const count = read();
    return count <= bytes.length - at ? count : wrong();
  };
  const clients = Array.from({ length: readCount() }, read);
  const ends = new Map<number, number>();
  const readUnit = (tag: number, len: number): Id => {
    const client = clients[tag - CLIENTS];
    const step = read();
    const clock = (ends.get(client!) ?? 0) + (step % 2 ? -(step + 1) / 2 : step / 2);
    if (client === undefined || clock < 0 || clock + len > Number.MAX_SAFE_INTEGER) wrong();
    else ends.set(client, clock + len);
    return { client: client ?? 0, clock };
  };
  let units = 0;
  for (const name of LISTS) {
    for (let left = readCount(); sound && left > 0; left--) {
      const len = read();
      const tag = read();
      units += len;
      if (!len || units > UNIT_LIMIT || (tag < CLIENTS && name !== "typed")) wrong();
      else if (tag < CLIENTS) record.typed.push({ client: 0, clock: tag === TAG_NO_UNIT ? NO_UNIT : UNKNOWN, len });
      else if (name === "copies" || name === "gone") record[name].push({ ...readUnit(tag, len), len, source: readUnit(read(), len) });
      else record[name].push({ ...readUnit(tag, len), len });
    }
  }
  if (!sound || at !== bytes.length) return undefined;
  if (record.complete && record.typed.some(({ clock }) => clock === UNKNOWN)) return undefined;
  return typed === undefined || lengthOf(record.typed) === typed.length ? record : undefined;
}

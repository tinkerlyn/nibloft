import * as Y from "yjs";
import { documentSchema } from "./schema";
import { repairReport, standsFor, type CopyRange, type UnitRange } from "./written";

/**
 * Moves and their repair. Yjs cannot move an item: an edit that changes a paragraph's shape deletes items and inserts
 * copies of their content elsewhere, and content another replica adds to the originals meanwhile is deleted on
 * arrival. `MoveTracker` infers those moves from each transaction of one document, its own and the ones it receives,
 * and repairs what they would lose once it knows what the server holds. See the README, "Moves".
 */

/** The origin of a repair transaction. Its update is an ordinary local update: it must be sent like an edit. */
export const DOCUMENT_REPAIR_ORIGIN = Symbol("Nibloft Document repair");

type DeleteSet = Y.Snapshot["ds"];
type Range = { clock: number; len: number };
/** One countable unit of an item: a UTF-16 code unit of text, an embed or a node. */
type Unit = { item: Y.Item; offset: number };
/**
 * Units consecutive in one parent, with one key character each, and how many of them a match took (`used`). Units
 * marked `evidence` are text deleted here before the transaction that the other replica could still have had
 * (`MoveTracker.deletedAlready`, `MoveTracker.movedAlready`): a match of them counts toward a copy's coverage and
 * makes no pair; `real` counts the others.
 */
type Run = { units: Unit[]; key: string; tagged: boolean; used: Uint8Array; taken: number; real: number; evidence?: Uint8Array; origin?: [Run, number][] };
/** A stretch of a deleted run (`from`, at `at`) matched to a stretch of an inserted run (`to`, at `into`). */
type Match = { from: Run; at: number; to: Run; into: number; len: number };
/** A run of source clocks mapped to consecutive copy clocks. */
type Mapping = { clock: number; len: number; client: number; to: number };
/** Where an own transaction's insertions end: its client and the clock after them. */
type End = { client: number; end: number };
/**
 * An own move: its copies' client and the clock after the last copy, and each source unit with its copy. `settles`
 * is false for a copy of content that was deleted already (a rescue): the server deletes that source through the own
 * move that deleted its node (`cause`), which may reach it before the rescue does. Until that move reaches the server,
 * the source deleted there was deleted or moved by another replica, and the rescue settles like a move.
 * `stayed`: the unit that showed the source (`unit`) was not deleted by the move, but took the place of an equal one
 * (`place`), which was, or stayed as well in the place of a third. The copy settles only once all of them are gone
 * (`placesGone`): where one is not, the units that are left show one text each. `settles` is about the place then.
 * `line` marks the copies of a line put back (`putBack`). `stood`: the copy of a pair with `stayed` is such a unit itself,
 * there before the move.
 */
type Pair = { source: Y.ID; copy: Y.ID; settles: boolean; cause?: End; line?: boolean; stayed?: { unit: Y.ID; place: Y.ID }; stood?: boolean };
/** `start`: of a stored row, where the row's insertions start. */
type Move = { client: number; start?: number; end: number; pairs: Pair[] };
/** What a replayed row's edits said they wrote (written.ts), the copies in order. */
type RowWritten = { typed: readonly UnitRange[]; copies: readonly CopyRange[]; gone?: readonly CopyRange[] };

/** The clock after the last copy of some pairs. */
function copiesEnd(pairs: readonly Pair[]): number {
  let end = 0;
  for (const { copy } of pairs) if (copy.clock + 1 > end) end = copy.clock + 1;
  return end;
}

/** Own transactions: the fewest units two runs share in one stretch that count as a moved piece (a whole run counts at any length). */
const MIN_PARTIAL = 4;
/** Another replica's transactions: the fewest units in one stretch of a copy, a whole run aside. */
const MIN_STRICT = 2;
/** A transaction with at most this many pairs of runs compares every pair for shared stretches; a larger one only finds runs whole. */
const ALL_PAIRS = 64;
/** Units, deleted and inserted, of one transaction beyond which no move is inferred from it. */
const MAX_UNITS = 200_000;
/** Units compared while matching one transaction; once they are spent, matching stops and keeps what it found. */
const MAX_WORK = 4_000_000;
/** Own transactions: the largest pair of stretches (units times units) compared for units shared with a few between. */
const MAX_NEAR = 250_000;
/**
 * A copy about to settle: the fewest characters of a stretch of text the server shows that count as its text seen there
 * (`seenUnits`). By accident a stretch of 8 occurs in 0.6 % of cases in 200 new characters of prose, one of 4 in 7 %.
 */
const MIN_SEEN = 8;
/** The stretches looked for first, in text that repeats short ones (indented code, a table). */
const LONG_SEEN = 64;
const MAX_CHAIN = 32;
const MAX_MOVES = 2_000;
/**
 * Pairs the own moves keep, about 160 bytes each: past it the oldest moves are forgotten whole, never the newest. A
 * forgotten move settles nothing, needs no read and names no copy (`copiedFrom`): what happens without the tracker.
 */
const MAX_PAIRS = 100_000;
/** Ranges of another replica's copies kept (`otherCopies`), the oldest forgotten first. */
const MAX_OTHER_COPY_RANGES = 100_000;
const MAX_DELETED_NODES = 20_000;
/** The repair rounds of one read: a rescue can anchor at a copy that the round before wrote. */
const REPAIR_ROUNDS = 4;
/**
 * What one repair transaction may write, estimated (`estimatedBytes`): a journal row and the update route take 128 KiB,
 * and the margin covers per-item overhead, as the editing context's 96 KiB does for edits. What does not fit goes in
 * the next transaction of the same repair, up to `MAX_REPAIR_TRANSACTIONS`; a piece no row could hold is not rescued
 * (delete wins).
 */
const MAX_REPAIR_BYTES = 96 * 1024;
/** Transactions one repair may write: rescues of up to about 6 MiB, in rows the journal and the update route take. */
const MAX_REPAIR_TRANSACTIONS = 64;

/** What kind of units an item holds: text, an embed, a text node or an element of some name. Undefined when they are not compared. */
function kindOf({ content }: Y.Item): string | undefined {
  if (content instanceof Y.ContentString) return "text";
  if (content instanceof Y.ContentEmbed) return "embed";
  if (content instanceof Y.ContentType) {
    const type = content.type;
    if (type instanceof Y.XmlText) return "text node";
    if (type instanceof Y.XmlElement) return `<${type.nodeName}>`;
  }
  return undefined;
}

/** What stands for a node or an embed in the keys of one comparison, by its kind (`kindOf`): a character none of its texts holds. */
type StandIns = ReadonlyMap<string, string>;

/**
 * The character a kind gets where no text holds it, always the same one. No match depends on which it is, but where the
 * work of `sharedStretches` runs out does, by a few units: it also spends some on hashes that are equal by accident.
 */
const usual = new Map([
  ["embed", "\uFFFC"],
  ["text node", "\uE000"],
]);
function usualFor(kind: string): string {
  let character = usual.get(kind);
  if (!character) usual.set(kind, (character = String.fromCharCode(0xe100 + ((usual.size - 2) % 0x1700))));
  return character;
}

/**
 * The stand-ins for the nodes and embeds among some units, all that one comparison looks at. A page can hold any
 * character, those of the private use area (icon fonts) and U+FFFC too: one that stood for a node whatever the texts
 * hold would be taken for that node, moved. Undefined when the texts leave too few characters: nothing is compared then.
 */
function standInsFor(...lists: (readonly Unit[])[]): StandIns | undefined {
  const items = new Set<Y.Item>();
  let last: Y.Item | undefined;
  for (const units of lists) for (const { item } of units) if (item !== last) items.add((last = item));
  const texts: string[] = [];
  const kinds = new Set<string>();
  for (const item of items) {
    const kind = kindOf(item);
    if (item.content instanceof Y.ContentString) texts.push(item.content.str);
    else if (kind !== undefined) kinds.add(kind);
  }
  const absent = kinds.size ? absentCharacters(kinds.size, texts, [...kinds].map(usualFor)) : [];
  return absent && new Map([...kinds].map((kind, k) => [kind, absent[k]!]));
}

/** One key character per unit of an item: its text, or what stands for its kind. Undefined when it is not compared. */
function keysOf(item: Y.Item, standIns: StandIns): string | undefined {
  if (item.content instanceof Y.ContentString) return item.content.str;
  const kind = kindOf(item);
  return kind === undefined ? undefined : standIns.get(kind);
}

/** Units in the order they were written, a list for each stretch written in one go. */
function successive(units: readonly Unit[]): Unit[][] {
  const lists: Unit[][] = [];
  let next: Y.ID | undefined;
  for (const unit of units) {
    const { client, clock } = unitId(unit);
    if (next && next.client === client && next.clock === clock) lists[lists.length - 1]!.push(unit);
    else lists.push([unit]);
    next = Y.createID(client, clock + 1);
  }
  return lists;
}

const keyOf = (client: number, clock: number) => `${client}:${clock}`;
const visibleIn = (server: Y.Snapshot, id: Y.ID) => id.clock < (server.sv.get(id.client) ?? 0) && !Y.isDeleted(server.ds, id);
const deletedIn = (server: Y.Snapshot, id: Y.ID) => id.clock < (server.sv.get(id.client) ?? 0) && Y.isDeleted(server.ds, id);
/** Whether a pair settles once the server has deleted its source: a rescue only until the move that is its cause gets there. */
const settlesIn = (server: Y.Snapshot, { settles, cause }: Pair) => settles || (!!cause && cause.end > (server.sv.get(cause.client) ?? 0));
const parentItem = (item: Y.Item) => (item.parent instanceof Y.AbstractType ? item.parent._item : null);
/**
 * Stretches of consecutive units of each parent, in its order, that `member` picks among the units `shown` counts:
 * another unit counted ends a stretch, one not counted is skipped.
 */
function stretchesIn(
  parents: Iterable<Y.AbstractType<unknown>>,
  shown: (id: Y.ID, item: Y.Item) => boolean,
  member: (id: Y.ID, item: Y.Item) => boolean,
): Y.ID[][] {
  const stretches: Y.ID[][] = [];
  for (const parent of parents) {
    let stretch: Y.ID[] = [];
    for (let item = parent._start; item; item = item.right) {
      if (!item.countable) continue;
      for (let offset = 0; offset < item.length; offset++) {
        const id = Y.createID(item.id.client, item.id.clock + offset);
        if (!shown(id, item)) continue;
        if (member(id, item)) stretch.push(id);
        else if (stretch.length) {
          stretches.push(stretch);
          stretch = [];
        }
      }
    }
    if (stretch.length) stretches.push(stretch);
  }
  return stretches;
}

/** A unit of a string item with the whole character it is of, so that half of an emoji is like no half of another; or undefined. */
function unitText(doc: Y.Doc, id: Y.ID): string | undefined {
  const unit = itemAt(doc, id);
  if (!(unit?.item.content instanceof Y.ContentString)) return undefined;
  const { str } = unit.item.content;
  return str[unit.offset]! + characterAt(str, unit.offset);
}

/** The struct that holds `clock` of `client`, or undefined. */
function structAt(doc: Y.Doc, client: number, clock: number): Y.Item | Y.GC | undefined {
  const structs = doc.store.clients.get(client) as (Y.Item | Y.GC)[] | undefined;
  if (!structs?.length) return undefined;
  const last = structs[structs.length - 1]!;
  if (clock >= last.id.clock + last.length || clock < structs[0]!.id.clock) return undefined;
  return structs[Y.findIndexSS(structs as never, clock)];
}

function itemAt(doc: Y.Doc, id: Y.ID): Unit | undefined {
  const struct = structAt(doc, id.client, id.clock);
  return struct instanceof Y.Item ? { item: struct, offset: id.clock - struct.id.clock } : undefined;
}

/** Every item that holds part of `ranges` of `client`, with the offsets inside it. */
function* itemsIn(doc: Y.Doc, client: number, ranges: readonly Range[]): Generator<{ item: Y.Item; from: number; to: number }> {
  const structs = doc.store.clients.get(client) as (Y.Item | Y.GC)[] | undefined;
  if (!structs?.length) return;
  const last = structs[structs.length - 1]!;
  const top = last.id.clock + last.length;
  for (const { clock, len } of ranges) {
    const end = Math.min(clock + len, top);
    if (clock >= end) continue;
    for (let index = Y.findIndexSS(structs as never, clock); index < structs.length; index++) {
      const struct = structs[index]!;
      if (struct.id.clock >= end) break;
      if (struct instanceof Y.Item) {
        yield { item: struct, from: Math.max(0, clock - struct.id.clock), to: Math.min(struct.length, end - struct.id.clock) };
      }
    }
  }
}

/** A sorted index of mappings by source client. */
class MappingIndex {
  private byClient = new Map<number, Mapping[]>();
  private unsorted = new Set<number>();
  size = 0;

  add(source: Y.ID, copy: Y.ID) {
    let list = this.byClient.get(source.client);
    if (!list) this.byClient.set(source.client, (list = []));
    const last = list[list.length - 1];
    if (last && last.clock + last.len === source.clock && last.client === copy.client && last.to + last.len === copy.clock) {
      last.len++;
      return;
    }
    if (last && last.clock > source.clock) this.unsorted.add(source.client);
    list.push({ clock: source.clock, len: 1, client: copy.client, to: copy.clock });
    this.size++;
  }

  get(client: number, clock: number): Y.ID | undefined {
    const list = this.byClient.get(client);
    if (!list) return undefined;
    if (this.unsorted.delete(client)) list.sort((a, b) => a.clock - b.clock);
    let low = 0;
    let high = list.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const entry = list[mid]!;
      if (clock < entry.clock) high = mid - 1;
      else if (clock >= entry.clock + entry.len) low = mid + 1;
      else return Y.createID(entry.client, entry.to + clock - entry.clock);
    }
    return undefined;
  }

  /** Keeps only mappings whose copies a document holds (`state`, its next clock per client). */
  retain(state: (client: number) => number) {
    this.size = 0;
    for (const [client, list] of this.byClient) {
      const kept: Mapping[] = [];
      for (const entry of list) {
        const len = Math.min(entry.len, state(entry.client) - entry.to);
        if (len <= 0) continue;
        entry.len = len;
        kept.push(entry);
      }
      if (kept.length) this.byClient.set(client, kept);
      else this.byClient.delete(client);
      this.size += kept.length;
    }
  }
}

/** Marks the units of a list by item, for membership tests that allocate nothing per unit. */
function membership(units: readonly Unit[]): Map<Y.Item, Uint8Array> {
  const marks = new Map<Y.Item, Uint8Array>();
  for (const { item, offset } of units) {
    let list = marks.get(item);
    if (!list) marks.set(item, (list = new Uint8Array(item.length)));
    list[offset] = 1;
  }
  return marks;
}

/** Groups units by parent type, in the parent's order, into runs broken by any live unit outside the set. */
function runsOf(units: readonly Unit[], standIns: StandIns, tagged: (parent: Y.AbstractType<unknown>) => boolean, evidence?: Map<Y.Item, Uint8Array>): Run[] {
  const marks = membership(units);
  const parents = new Set<Y.AbstractType<unknown>>();
  for (const { item } of units) if (item.parent instanceof Y.AbstractType) parents.add(item.parent);
  const runs: Run[] = [];
  for (const parent of parents) {
    const tag = tagged(parent);
    let current: { units: Unit[]; key: string } | undefined;
    const close = () => {
      if (current?.units.length) {
        const flags = evidence && Uint8Array.from(current.units, ({ item, offset }) => evidence.get(item)?.[offset] ?? 0);
        const extra = flags ? flags.reduce((sum, flag) => sum + flag, 0) : 0;
        runs.push({ ...current, tagged: tag, used: new Uint8Array(current.units.length), taken: 0, real: current.units.length - extra, ...(extra ? { evidence: flags } : {}) });
      }
      current = undefined;
    };
    for (let item = parent._start; item; item = item.right) {
      if (!item.countable) continue;
      const marked = marks.get(item);
      const keys = marked && keysOf(item, standIns);
      for (let offset = 0; offset < item.length; offset++) {
        if (keys !== undefined && marked?.[offset] === 1) {
          current ??= { units: [], key: "" };
          current.units.push({ item, offset });
          current.key += keys[offset];
        } else if (!item.deleted) close();
      }
    }
    close();
  }
  return runs;
}

/**
 * The units of inserted runs no match took, as runs of consecutive clocks of one client in one parent: what one
 * insertion wrote, with what was typed into it in the same transaction left out (a copy that another replica typed
 * into before this replica read either). Each unit remembers its place in its run (`origin`).
 */
function clockRuns(inserted: readonly Run[]): Run[] {
  const free: { unit: Unit; run: Run; index: number }[] = [];
  for (const run of inserted) for (let index = 0; index < run.units.length; index++) if (!run.used[index]) free.push({ unit: run.units[index]!, run, index });
  const clockOf = ({ unit }: (typeof free)[number]) => unit.item.id.clock + unit.offset;
  free.sort((a, b) => a.unit.item.id.client - b.unit.item.id.client || clockOf(a) - clockOf(b));
  const runs: Run[] = [];
  let current: Run | undefined;
  let last: (typeof free)[number] | undefined;
  for (const entry of free) {
    const follows =
      !!last && last.unit.item.id.client === entry.unit.item.id.client && clockOf(last) + 1 === clockOf(entry) && last.unit.item.parent === entry.unit.item.parent;
    if (!follows || !current) runs.push((current = { units: [], key: "", tagged: entry.run.tagged, used: new Uint8Array(0), taken: 0, real: 0, origin: [] }));
    current.units.push(entry.unit);
    current.key += entry.run.key[entry.index]!;
    current.origin!.push([entry.run, entry.index]);
    last = entry;
  }
  for (const run of runs) {
    run.used = new Uint8Array(run.units.length);
    run.real = run.units.length;
  }
  return runs;
}

/** What matching one transaction may still compare (`MAX_WORK`). */
class Work {
  private left = MAX_WORK;

  /** Spends `units`; false once the work is spent, and from then on. */
  spend(units: number) {
    this.left -= units;
    return this.left >= 0;
  }

  get spent() {
    return this.left < 0;
  }
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The longest common stretch of `a[a0, a1)` and `b[b0, b1)`, by dynamic programming over one row. It begins and ends with
 * a whole character: an emoji is two units, and two emoji often share one of them, which says nothing of the other.
 */
function longestCommon(a: string, a0: number, a1: number, b: string, b0: number, b1: number): { a: number; b: number; len: number } {
  let best = { a: a0, b: b0, len: 0 };
  const width = b1 - b0;
  if (a1 <= a0 || width <= 0) return best;
  let previous = new Uint32Array(width + 1);
  let row = new Uint32Array(width + 1);
  for (let i = a0; i < a1; i++) {
    const code = a.charCodeAt(i);
    const high = isHighSurrogate(code);
    // What a stretch that starts here counts for: nothing on the second half of an emoji.
    const first = isLowSurrogate(code) ? 0 : 1;
    for (let j = 1; j <= width; j++) {
      const before = previous[j - 1]!;
      row[j] = code === b.charCodeAt(b0 + j - 1) ? (before ? before + 1 : first) : 0;
      if (row[j]! > best.len && !high) best = { a: i + 1 - row[j]!, b: b0 + j - row[j]!, len: row[j]! };
    }
    [previous, row] = [row, previous];
    row.fill(0);
  }
  return best;
}

/**
 * The stretches two strings share, longest first and then in what lies before and after it, each at least `min`
 * long, as long as the work lasts.
 */
function commonStretches(a: string, b: string, min: number, work: Work): { a: number; b: number; len: number }[] {
  const found: { a: number; b: number; len: number }[] = [];
  const windows: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (windows.length) {
    const [a0, a1, b0, b1] = windows.pop()!;
    if (a1 - a0 < min || b1 - b0 < min) continue;
    if (!work.spend((a1 - a0) * (b1 - b0))) break;
    const best = longestCommon(a, a0, a1, b, b0, b1);
    if (best.len < min) continue;
    found.push(best);
    windows.push([a0, best.a, b0, best.b], [best.a + best.len, a1, best.b + best.len, b1]);
  }
  return found;
}

/** The whole character a unit of a text is of: an emoji for either half of it. */
function characterAt(text: string, at: number): string {
  const second = at > 0 && isLowSurrogate(text.charCodeAt(at)) && isHighSurrogate(text.charCodeAt(at - 1));
  return String.fromCodePoint(text.codePointAt(second ? at - 1 : at)!);
}

/** For each unit of a text the whole character it is of: half of an emoji is like no half of another. */
const byCharacter = (text: string) => Array.from(text).flatMap((character) => (character.length > 1 ? [character, character] : character));

/**
 * The units two segments share in order when little else lies between them (typing inside a copy, typing a step
 * undid along with the move): the offsets of each shared unit in `a` and in `b`, or undefined when they share fewer
 * than two or more than a few units lie between.
 */
function nearMatch(a: string, b: string): { as: number[]; bs: number[] } | undefined {
  if (a.length < 2 || b.length < 2 || a.length * b.length > MAX_NEAR) return undefined;
  const [left, right] = [byCharacter(a), byCharacter(b)];
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = left[i] === right[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const as: number[] = [];
  const bs: number[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (left[i] === right[j]) {
      as.push(i++);
      bs.push(j++);
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) i++;
    else j++;
  }
  const shared = as.length;
  if (shared < 2) return undefined;
  const between = as[shared - 1]! - as[0]! + 1 - shared + (bs[shared - 1]! - bs[0]! + 1 - shared);
  return between <= Math.max(2, Math.floor(shared / 4)) ? { as, bs } : undefined;
}

/** Whether `len` units of a run from `start` are all still free. */
function free(run: Run, start: number, len: number) {
  for (let k = 0; k < len; k++) if (run.used[start + k]) return false;
  return true;
}

const longestFirst = (runs: readonly Run[]) => [...runs].sort((a, b) => b.units.length - a.units.length);

/**
 * `count` characters that none of the texts holds, and none of them half of an emoji, which is compared in its own way:
 * those of `first` that are free in their places, else the last ones there are. A page can hold any character, U+FFFE
 * (text taken from a PDF) and U+FFFF too. Undefined when fewer are left.
 */
function absentCharacters(count: number, texts: readonly string[], first: readonly string[] = []): string[] | undefined {
  // Looked for among the last characters there are, `count` more than the texts have units, so that they lack `count` of
  // them. The last 8,192 come after the halves of emoji: past those, 2,048 more, as many as the halves. At most among all,
  // and among all where some are looked for first.
  const size = texts.reduce((units, text) => units + text.length, count);
  const held = new Uint8Array(Math.min(first.length ? 0x10000 : size > 0x2000 ? size + 0x800 : size, 0x10000));
  for (const text of texts)
    for (let k = 0; k < text.length; k++) {
      const place = 0xffff - text.charCodeAt(k);
      if (place < held.length) held[place] = 1;
    }
  const take = (code: number) => {
    if (held[0xffff - code] || isHighSurrogate(code) || isLowSurrogate(code)) return undefined;
    held[0xffff - code] = 1;
    return String.fromCharCode(code);
  };
  const absent = first.map((character) => take(character.charCodeAt(0)));
  for (let k = 0, place = 0; k < count; k++) {
    while (absent[k] === undefined && place < held.length) absent[k] = take(0xffff - place++);
    if (absent[k] === undefined) return undefined;
  }
  return absent as string[];
}

/**
 * What stands in the texts compared where there is nothing to compare, between two runs or for a unit taken: one for
 * each side, so that neither matches text or the other. Undefined when no two characters are left: nothing is compared
 * then, as one could count for two.
 */
function masksFor(...sides: (readonly Run[])[]): [string, string] | undefined {
  const absent = absentCharacters(
    2,
    sides.flatMap((runs) => runs.map(({ key }) => key)),
  );
  return absent && [absent[0]!, absent[1]!];
}

/**
 * A run's key with the units a match took replaced by `mask`, which matches nothing on the other side (`masksFor`):
 * unit by unit, as `used` counts them and matches name them, and not by the character, of which an emoji is one.
 */
const masked = (run: Run, mask: string) => (run.taken ? run.key.split("").map((unit, k) => (run.used[k] ? mask : unit)).join("") : run.key);

/**
 * Searches each whole needle run in the hay runs, and calls `accept` with the first place it lies free; `accept`
 * returns whether it took it. The search stops when the work is spent. `separator` stands between the hay runs: a needle
 * that held it would be found across two of them, which is no match and spends the work.
 */
function findWhole(needles: readonly Run[], hay: readonly Run[], separator: string, work: Work, accept: (needle: Run, run: Run, offset: number) => boolean) {
  if (!needles.length || !hay.length) return;
  const starts: number[] = [];
  let text = "";
  for (const run of hay) {
    starts.push(text.length);
    text += run.key + separator;
  }
  for (const needle of needles) {
    if (needle.taken) continue;
    for (let from = 0; ; ) {
      if (!work.spend(text.length - from + needle.key.length)) return;
      const at = text.indexOf(needle.key, from);
      if (at < 0) break;
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (starts[mid]! <= at) low = mid;
        else high = mid - 1;
      }
      const run = hay[low]!;
      const offset = at - starts[low]!;
      if (offset + needle.key.length <= run.key.length && free(run, offset, needle.units.length) && accept(needle, run, offset)) break;
      from = at + 1;
    }
  }
}

/** The match, once its units are marked as taken. */
function taken(match: Match): Match {
  const { from, at, to, into, len } = match;
  for (let k = 0; k < len; k++) {
    from.used[at + k] = 1;
    to.used[into + k] = 1;
    const origin = to.origin?.[into + k];
    if (origin) {
      origin[0].used[origin[1]] = 1;
      origin[0].taken++;
    }
  }
  from.taken += len;
  to.taken += len;
  return match;
}

/**
 * Matches deleted runs to inserted runs. A pair is considered only when the deleted run lies in a node the transaction
 * deleted or the inserted run in a node it created: text replaced within one live text node is never a move.
 *
 * Every transaction: a deleted run found whole as an inserted run (by key), then a whole run found inside one of the
 * other side. A small transaction (`ALL_PAIRS`) then compares every pair for shared stretches. Own transactions
 * (`strict` false) keep what they find: stretches of `MIN_PARTIAL` units, any whole segment left, and units shared in
 * order with a few between. Another replica's (`strict`) need a copy covering most of the node: stretches of
 * `MIN_STRICT` units, and each match is kept only while the matches cover more than half of its deleted run and of
 * each inserted item its copy lies in (`covering`). What is left is then matched against what each insertion wrote
 * in clock order (`clockRuns`); each match is extended over text deleted here already (`already`) where the copy
 * holds the same text beside it, and the text own moves deleted already (`moved`) is matched against inserted runs a
 * match lies in. Matches of `evidence` units only count toward coverage (`realStretches` drops them). Matching stops once `MAX_WORK` is spent and keeps what it found.
 * `found` are matches made before, whose units are taken. Where the runs leave no two characters free to stand for what
 * is taken (`masksFor`), nothing more is matched.
 */
function matchRuns(
  deleted: readonly Run[],
  inserted: readonly Run[],
  strict: boolean,
  moved: readonly Run[] = [],
  already?: { units: Map<Y.Item, Uint8Array>; standIns: StandIns },
  found: readonly Match[] = [],
): Match[] {
  const absent = masksFor(deleted, inserted, moved);
  if (!absent) return [...found];
  const [ofDeleted, ofInserted] = absent;
  const work = new Work();
  const matches: Match[] = [...found];
  const eligible = (from: Run, to: Run) => from.tagged || to.tagged;
  const take = (from: Run, at: number, to: Run, into: number, len: number) => void matches.push(taken({ from, at, to, into, len }));
  /** Takes the stretches two runs share in what is left of them. */
  const takeShared = (from: Run, to: Run) => {
    for (const { a, b, len } of commonStretches(masked(from, ofDeleted), masked(to, ofInserted), MIN_STRICT, work)) take(from, a, to, b, len);
  };
  const byKey = new Map<string, Run[]>();
  for (const run of inserted) {
    let list = byKey.get(run.key);
    if (!list) byKey.set(run.key, (list = []));
    list.push(run);
  }
  const deletedByLength = longestFirst(deleted);
  for (const from of deletedByLength) {
    const to = byKey.get(from.key)?.find((run) => !run.taken && eligible(from, run));
    if (to) take(from, 0, to, 0, from.units.length);
  }
  findWhole(deletedByLength, inserted, ofInserted, work, (from, to, into) => eligible(from, to) && (take(from, 0, to, into, from.units.length), true));
  findWhole(longestFirst(inserted), deleted, ofDeleted, work, (to, from, at) => eligible(from, to) && (take(from, at, to, 0, to.units.length), true));
  if (deleted.length * inserted.length <= ALL_PAIRS && !work.spent) {
    if (strict) {
      for (const from of deletedByLength) {
        for (const to of inserted) {
          if (!eligible(from, to) || from.taken === from.units.length || to.taken === to.units.length) continue;
          takeShared(from, to);
        }
      }
    } else pieces(deleted, inserted, eligible, work, take);
  }
  if (!strict) return matches;
  // What is left, against what each insertion wrote in clock order.
  const open = deletedByLength.filter((run) => run.taken < run.units.length);
  if (open.length && !work.spent) {
    const byClock = clockRuns(inserted);
    findWhole(open, byClock, ofInserted, work, (from, to, into) => eligible(from, to) && (take(from, 0, to, into, from.units.length), true));
    if (open.length * byClock.length <= ALL_PAIRS && !work.spent) {
      for (const from of open) {
        for (const to of byClock) {
          if (!eligible(from, to) || from.taken === from.units.length || to.taken === to.units.length) continue;
          takeShared(from, to);
        }
      }
    }
  }
  if (already?.units.size) {
    const members = membership(deleted.flatMap((run) => run.units));
    const extend = (match: Match, units: Generator<Unit>, step: number) => {
      let j = step < 0 ? match.into - 1 : match.into + match.len;
      for (const unit of units) {
        if (j < 0 || j >= match.to.units.length) return;
        if (!already.units.get(unit.item)?.[unit.offset]) {
          // Deleted text the other replica never had (own typing it does not hold) lies between; anything else ends it.
          if (unit.item.deleted && !members.get(unit.item)?.[unit.offset]) continue;
          return;
        }
        const keys = keysOf(unit.item, already.standIns);
        const key = keys?.[unit.offset];
        if (match.to.used[j] || keys === undefined || key === undefined || match.to.key[j] !== key) return;
        // Half of an emoji beside a match is no copy: what is typed next to a redo of it would land inside the other one.
        if (characterAt(match.to.key, j) !== characterAt(keys, unit.offset)) return;
        take({ units: [unit], key, tagged: match.from.tagged, used: new Uint8Array(1), taken: 0, real: 0, evidence: Uint8Array.of(1) }, 0, match.to, j, 1);
        j += step;
      }
    };
    for (const match of [...matches]) {
      extend(match, unitsBefore(match.from.units[match.at]!), -1);
      extend(match, unitsAfter(match.from.units[match.at + match.len - 1]!), 1);
    }
  }
  const touched = inserted.filter((run) => run.taken && run.taken < run.units.length);
  for (const from of longestFirst(moved)) {
    for (const to of touched) {
      if (!eligible(from, to) || to.taken === to.units.length) continue;
      takeShared(from, to);
    }
  }
  return covering(matches);
}

/** The countable units before a unit in its parent, nearest first. */
function* unitsBefore({ item, offset }: Unit): Generator<Unit> {
  for (let current: Y.Item | null = item, at = offset - 1; current; current = current.left, at = (current?.length ?? 0) - 1) {
    if (!current.countable) continue;
    for (; at >= 0; at--) yield { item: current, offset: at };
  }
}

/** The countable units after a unit in its parent, nearest first. */
function* unitsAfter({ item, offset }: Unit): Generator<Unit> {
  for (let current: Y.Item | null = item, at = offset + 1; current; current = current.right, at = 0) {
    if (!current.countable) continue;
    for (; at < current.length; at++) yield { item: current, offset: at };
  }
}

/** The stretches of matches that hold no evidence unit. */
function realStretches(matches: readonly Match[]): Match[] {
  const real: Match[] = [];
  for (const match of matches) {
    const flags = match.from.evidence;
    if (!flags) {
      real.push(match);
      continue;
    }
    let start = -1;
    for (let k = 0; k <= match.len; k++) {
      const isReal = k < match.len && !flags[match.at + k];
      if (isReal && start < 0) start = k;
      else if (!isReal && start >= 0) {
        real.push({ ...match, at: match.at + start, into: match.into + start, len: k - start });
        start = -1;
      }
    }
  }
  return real;
}

/**
 * Keeps the matches whose deleted run, and each inserted item their copy lies in, are covered more than half by the
 * matches kept. An inserted item is what one insertion wrote (y-prosemirror writes a joined or recreated node's text
 * as one): a short deleted run found inside a long new sentence covers little of it, while a copy that lands beside
 * copies of other text still covers its own item.
 */
function covering(matches: readonly Match[]): Match[] {
  const runs = new Map<Run, number>();
  const items = new Map<Y.Item, number>();
  const add = ({ from, at, to, into, len }: Match, sign: number) => {
    let real = len;
    if (from.evidence) for (let k = 0; k < len; k++) real -= from.evidence[at + k]!;
    runs.set(from, (runs.get(from) ?? 0) + sign * real);
    for (let k = 0; k < len; k++) {
      const { item } = to.units[into + k]!;
      items.set(item, (items.get(item) ?? 0) + sign);
    }
  };
  for (const match of matches) add(match, 1);
  const most = ({ from, to, into, len }: Match) => {
    if (from.real && 2 * (runs.get(from) ?? 0) <= from.real) return false;
    for (let k = 0; k < len; k++) {
      const { item } = to.units[into + k]!;
      if (2 * (items.get(item) ?? 0) <= item.length) return false;
    }
    return true;
  };
  let kept = [...matches];
  for (let changed = true; changed; ) {
    changed = false;
    kept = kept.filter((match) => {
      if (most(match)) return true;
      add(match, -1);
      changed = true;
      return false;
    });
  }
  return kept;
}

type Shared = { a: number; b: number; len: number };

/** The hash of each stretch of `size` characters of a text, by where it starts, for `sharedStretches`. */
function stretchHashes(text: string, size: number): Int32Array {
  const hashes = new Int32Array(Math.max(0, text.length - size + 1));
  let top = 1;
  for (let k = 1; k < size; k++) top = Math.imul(top, 0x01000193);
  let hash = 0;
  for (let k = 0; k < text.length; k++) {
    if (k >= size) hash = (hash - Math.imul(text.charCodeAt(k - size), top)) | 0;
    hash = (Math.imul(hash, 0x01000193) + text.charCodeAt(k)) | 0;
    if (k >= size - 1) hashes[k - size + 1] = hash;
  }
  return hashes;
}

/**
 * The stretches of at least `least` characters two texts share, each as long as it goes but for half of an emoji at an
 * end (`longestCommon`), found through an index of the second one's: the time grows with the texts, not with their
 * product, unless a stretch repeats in both. Stops when the work is spent (a character of a stretch found costs one),
 * with what it found.
 */
function sharedStretches(a: string, b: string, least: number, work: Work): Shared[] {
  const found: Shared[] = [];
  if (a.length < least || b.length < least) return found;
  const [of, wanted] = [stretchHashes(b, least), stretchHashes(a, least)];
  const mask = 2 ** Math.min(20, 32 - Math.clz32(of.length)) - 1;
  // Each bucket lists where its stretches start in `b`, in order: the first one, then from each one the next.
  const first = new Int32Array(mask + 1).fill(-1);
  const next = new Int32Array(of.length);
  for (let at = of.length - 1; at >= 0; at--) {
    next[at] = first[of[at]! & mask]!;
    first[of[at]! & mask] = at;
  }
  for (let at = 0; at < wanted.length; at++) {
    for (let into = first[wanted[at]! & mask]!; into >= 0; into = next[into]!) {
      // None starts at the second half of an emoji. It may start after it, where the two emoji share only that half.
      if (isLowSurrogate(a.charCodeAt(at))) continue;
      const shared = (back: number) => at >= back && into >= back && a[at - back] === b[into - back];
      // Part of one that started before it, whose length is spent already.
      if (shared(1) && (!isLowSurrogate(a.charCodeAt(at - 1)) || shared(2))) continue;
      let len = 0;
      while (at + len < a.length && a[at + len] === b[into + len]) len++;
      if (!work.spend(len)) return found;
      const whole = isHighSurrogate(a.charCodeAt(at + len - 1)) ? len - 1 : len;
      if (whole >= least) found.push({ a: at, b: into, len: whole });
    }
  }
  return found;
}

/**
 * The characters of deleted runs that the server shows elsewhere, in `shown`: in a stretch of at least `MIN_SEEN`
 * characters the two share, the longest first and, of equal ones, that of the earlier deleted run; else in a match by
 * the standard for another replica's moves (`matchRuns`) that takes the deleted run whole, where such matches cover
 * more than half of the shown run, or that lies beside such a stretch of the same two. Short stretches alone stand for
 * nothing: "Buy eggs and butter" is not "Buy milk and bread" moved. Each shown character stands for one deleted
 * character, so a phrase that repeats in a paragraph of which one half is shown does not stand for its twin in the
 * other half; and text moved from elsewhere stands for its own source, not for a similar one, also when it was typed
 * into: no other shares a longer stretch of what moved. Only characters are looked for, as `shown` holds nothing else:
 * an embed or a node is never seen. What is left when the work is spent counts as not seen. `others`, which `deleted`
 * holds as well, is what was deleted elsewhere: no copy of it is in question.
 */
function seenUnits(deleted: readonly Run[], others: readonly Run[], shown: readonly Run[]): Set<Unit> {
  const matches: Match[] = [];
  // Once the search has spent its work, what it found still counts.
  const work = new Work();
  // The runs one after the other: a character between two runs and a unit taken match nothing.
  type Place = { run: Run; at: number };
  const line = (runs: readonly Run[]) => runs.flatMap((run): (Place | undefined)[] => [...run.units.map((_, at) => ({ run, at })), undefined]);
  const [ours, theirs] = [line(deleted), line(shown)];
  const absent = masksFor(deleted, shown);
  if (!absent) return new Set();
  const text = (places: readonly (Place | undefined)[], none: string) =>
    places.map((place) => (place && !place.run.used[place.at] ? place.run.key[place.at]! : none)).join("");
  for (const least of [LONG_SEEN, MIN_SEEN]) {
    const byLength: Shared[][] = [];
    const add = (stretch: Shared) => (byLength[stretch.len] ??= []).push(stretch);
    for (const stretch of sharedStretches(text(ours, absent[0]), text(theirs, absent[1]), least, work)) add(stretch);
    for (let len = byLength.length - 1; len >= least; len--) {
      for (const { a, b } of byLength[len] ?? []) {
        const [from, to] = [ours[a]!, theirs[b]!];
        // What was taken before is as long or longer: of this stretch an end may be gone, or both, never the middle.
        const gone = (k: number) => from.run.used[from.at + k] || to.run.used[to.at + k];
        let [start, end] = [0, len];
        while (start < end && gone(start)) start++;
        while (start < end && gone(end - 1)) end--;
        if (end - start === len) matches.push(taken({ from: from.run, at: from.at, to: to.run, into: to.at, len }));
        // The rest has its turn among those of its length, if that is long enough.
        else add({ a: a + start, b: b + start, len: end - start });
      }
    }
  }
  // Then short text, by the standard for moves, what was deleted elsewhere first: typed into, such text is found whole no
  // more, while a short source may be, inside it. What does not count as its move is free again.
  const moved = new Set([...matches, ...matchRuns(others, shown, true, [], undefined, matches)]);
  for (const run of [...deleted, ...shown]) {
    run.used.fill(0);
    run.taken = 0;
  }
  const known = [...moved].map(taken);
  // Of a source: a run found whole, or what lies beside a long stretch of the same two.
  const long = new Map<Run, Set<Run>>();
  for (const { from, to } of matches) long.set(from, (long.get(from) ?? new Set()).add(to));
  const found = new Set([...known, ...matchRuns(deleted, shown, true, [], undefined, known)]);
  // A source found whole is most of the text it lies in, along with what else was moved there: not a word of a new line,
  // which an item of its own holds where it was typed later or is bold.
  const place = ({ to, into }: Match) => to.origin?.[into]?.[0] ?? to;
  const share = new Map<Run, number>();
  for (const match of found) share.set(place(match), (share.get(place(match)) ?? 0) + match.len);
  const counts = (match: Match) =>
    match.len === match.from.units.length ? 2 * share.get(place(match))! > place(match).units.length : !!long.get(match.from)?.has(place(match));
  const seen = new Set<Unit>();
  for (const { from, at, len } of [...matches, ...[...found].filter(counts)])
    for (let k = 0; k < len; k++) seen.add(from.units[at + k]!);
  return seen;
}

type Segment = { run: Run; start: number; end: number };

/**
 * Own transactions of a few runs: what is left of each run after the whole matches, matched in rounds. Each round
 * takes a whole segment found in the other side (the longest deleted segment first), else the longest common stretch
 * of at least `MIN_PARTIAL` units, else the units two segments share in order with a few between.
 */
function pieces(
  deleted: readonly Run[],
  inserted: readonly Run[],
  eligible: (from: Run, to: Run) => boolean,
  work: Work,
  take: (from: Run, at: number, to: Run, into: number, len: number) => void,
) {
  const segmentsOf = (runs: readonly Run[]) =>
    runs.flatMap((run) => {
      const found: Segment[] = [];
      let start = -1;
      for (let k = 0; k <= run.units.length; k++) {
        if (k < run.units.length && !run.used[k]) {
          if (start < 0) start = k;
        } else if (start >= 0) {
          found.push({ run, start, end: k });
          start = -1;
        }
      }
      return found;
    });
  let left = segmentsOf(deleted);
  let right = segmentsOf(inserted);
  const text = (segment: Segment) => segment.run.key.slice(segment.start, segment.end);
  const length = (segment: Segment) => segment.end - segment.start;
  /** Removes `[first, last)` of a segment, keeping what lies before and after it. */
  const cut = (list: Segment[], segment: Segment, first: number, last: number) =>
    list.flatMap((part) =>
      part === segment
        ? [
            { run: segment.run, start: segment.start, end: segment.start + first },
            { run: segment.run, start: segment.start + last, end: segment.end },
          ].filter((rest) => rest.end > rest.start)
        : [part],
    );
  const takeSpan = (l: Segment, li: number, r: Segment, ri: number, len: number) => {
    take(l.run, l.start + li, r.run, r.start + ri, len);
    left = cut(left, l, li, li + len);
    right = cut(right, r, ri, ri + len);
  };
  while (left.length && right.length) {
    let found = false;
    outer: for (const l of [...left].sort((a, b) => length(b) - length(a))) {
      const lt = text(l);
      for (const r of right) {
        if (!eligible(l.run, r.run)) continue;
        const rt = text(r);
        if (!work.spend(lt.length + rt.length)) return;
        const at = rt.indexOf(lt);
        if (at >= 0) {
          takeSpan(l, 0, r, at, lt.length);
          found = true;
          break outer;
        }
        const back = lt.indexOf(rt);
        if (back >= 0) {
          takeSpan(l, back, r, 0, rt.length);
          found = true;
          break outer;
        }
      }
    }
    if (found) continue;
    let best: { l: Segment; r: Segment; a: number; b: number; len: number } | undefined;
    for (const l of left)
      for (const r of right) {
        if (!eligible(l.run, r.run)) continue;
        if (!work.spend(length(l) * length(r))) return;
        const common = longestCommon(l.run.key, l.start, l.end, r.run.key, r.start, r.end);
        if (common.len >= MIN_PARTIAL && common.len > (best?.len ?? 0)) best = { l, r, ...common };
      }
    if (best) {
      takeSpan(best.l, best.a - best.l.start, best.r, best.b - best.r.start, best.len);
      continue;
    }
    let near: { l: Segment; r: Segment; as: number[]; bs: number[] } | undefined;
    for (const l of left)
      for (const r of right) {
        if (near || !eligible(l.run, r.run)) continue;
        if (!work.spend(length(l) * length(r))) return;
        const shared = nearMatch(text(l), text(r));
        if (shared) near = { l, r, ...shared };
      }
    if (!near) break;
    const { l, r, as, bs } = near;
    for (let k = 0; k < as.length; k++) take(l.run, l.start + as[k]!, r.run, r.start + bs[k]!, 1);
    // What lies outside the shared span stays to match; what lies between its units has no counterpart here.
    left = cut(left, l, as[0]!, as[as.length - 1]! + 1);
    right = cut(right, r, bs[0]!, bs[bs.length - 1]! + 1);
  }
}

const unitId = ({ item, offset }: Unit) => Y.createID(item.id.client, item.id.clock + offset);

/** Whether the type, or a type above it, is held by an item that `test` accepts. */
function under(type: Y.AbstractType<unknown>, test: (item: Y.Item) => boolean) {
  for (let item = type._item; item; item = parentItem(item)) if (test(item)) return true;
  return false;
}

function rangesOf(ds: DeleteSet): Map<number, Range[]> {
  return ds.clients as unknown as Map<number, Range[]>;
}

/** Every ID of a range. */
const idsIn = ({ client, clock, len }: { client: number; clock: number; len: number }) => Array.from({ length: len }, (_, k) => Y.createID(client, clock + k));

/** Inserted items of a transaction: everything from its before state to its after state, per client. */
function* insertedItems(doc: Y.Doc, transaction: Y.Transaction): Generator<Y.Item> {
  for (const [client, after] of transaction.afterState) {
    const before = transaction.beforeState.get(client) ?? 0;
    if (after <= before) continue;
    for (const { item } of itemsIn(doc, client, [{ clock: before, len: after - before }])) yield item;
  }
}

/** The stretches of a piece that a node copy planned in the same repair does not carry. */
function uncarried(piece: Piece, carried: IdSet): Piece[] {
  const parts: Piece[] = [];
  const { client, clock } = piece.item.id;
  for (let offset = piece.from; offset < piece.to; offset++) {
    if (carried.has(Y.createID(client, clock + offset))) continue;
    const last = parts[parts.length - 1];
    if (last && last.to === offset) last.to++;
    else parts.push({ item: piece.item, from: offset, to: offset + 1 });
  }
  return parts;
}

/** A set of item IDs by client and clock. */
class IdSet {
  private clients = new Map<number, Set<number>>();

  add(client: number, clock: number, len: number) {
    let clocks = this.clients.get(client);
    if (!clocks) this.clients.set(client, (clocks = new Set()));
    for (let k = 0; k < len; k++) clocks.add(clock + k);
  }

  has(id: Y.ID) {
    return !!this.clients.get(id.client)?.has(id.clock);
  }

  remove(predicate: (client: number, clock: number) => boolean) {
    for (const [client, clocks] of this.clients) {
      for (const clock of clocks) if (predicate(client, clock)) clocks.delete(clock);
      if (!clocks.size) this.clients.delete(client);
    }
  }

  get empty() {
    return !this.clients.size;
  }

  delete(client: number, clock: number, len: number) {
    const clocks = this.clients.get(client);
    if (!clocks) return;
    for (let k = 0; k < len; k++) clocks.delete(clock + k);
    if (!clocks.size) this.clients.delete(client);
  }

  /** The IDs as sorted ranges per client. */
  ranges(): Map<number, Range[]> {
    const result = new Map<number, Range[]>();
    for (const [client, clocks] of this.clients) {
      const ranges: Range[] = [];
      for (const clock of [...clocks].sort((a, b) => a - b)) {
        const last = ranges[ranges.length - 1];
        if (last && last.clock + last.len === clock) last.len++;
        else ranges.push({ clock, len: 1 });
      }
      result.set(client, ranges);
    }
    return result;
  }
}

/**
 * A set of item IDs kept as ranges per client, in the order they were added, holding at most `limit` ranges: past it
 * the oldest are forgotten. A range added right after the last one, same client and next clock, extends it.
 */
export class RangeBudget {
  private entries: { client: number; clock: number; len: number }[] = [];
  private head = 0;
  private readonly byClient = new Map<number, { clock: number; len: number }[]>();
  private readonly unsorted = new Set<number>();

  constructor(private readonly limit: number) {}

  /** Ranges kept. */
  get size() {
    return this.entries.length - this.head;
  }

  add(client: number, clock: number, len: number) {
    const last = this.size ? this.entries[this.entries.length - 1]! : undefined;
    if (last && last.client === client && last.clock + last.len === clock) {
      last.len += len;
      return;
    }
    const entry = { client, clock, len };
    this.entries.push(entry);
    let list = this.byClient.get(client);
    if (!list) this.byClient.set(client, (list = []));
    if (list.length && list[list.length - 1]!.clock > clock) this.unsorted.add(client);
    list.push(entry);
    if (this.size > this.limit) this.forgetOldest();
  }

  has(id: Y.ID) {
    const list = this.byClient.get(id.client);
    if (!list) return false;
    if (this.unsorted.delete(id.client)) list.sort((a, b) => a.clock - b.clock);
    let low = 0;
    let high = list.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const entry = list[mid]!;
      if (id.clock < entry.clock) high = mid - 1;
      else if (id.clock >= entry.clock + entry.len) low = mid + 1;
      else return true;
    }
    return false;
  }

  private forgetOldest() {
    while (this.size > this.limit) this.entries[this.head++]!.len = 0;
    if (this.head * 2 < this.entries.length) return;
    this.entries = this.entries.slice(this.head);
    this.head = 0;
    for (const [client, list] of this.byClient) {
      const kept = list.filter((entry) => entry.len > 0);
      if (kept.length) this.byClient.set(client, kept);
      else this.byClient.delete(client);
    }
  }
}

export interface MoveTrackerOptions {
  /** Client IDs whose items are this replica's own besides the document's current one (earlier builds, its rows). */
  own?: Iterable<number>;
}

/**
 * Infers the moves of every transaction of a document and repairs them against the server's state (`repair`). Own
 * transactions are the local ones and rows replayed with `replay`; every other transaction is server state.
 */
export class MoveTracker {
  private doc!: Y.Doc;
  private readonly own = new Set<number>();
  /** Own moves, oldest first, and the pairs they hold (`MAX_PAIRS`). */
  private moves: Move[] = [];
  private pairCount = 0;
  private readonly ownIndex = new MappingIndex();
  private readonly otherIndex = new MappingIndex();
  /** Items deleted together with a node that may need a copy: rescue (another replica's) or follow (own). */
  private readonly candidates = new IdSet();
  /**
   * Own unsent units that need a read before they leave: typed into a text node that follows another text node in its
   * parent (its creator may merge it away), or into a paragraph that held nothing the server holds (one another replica
   * removes, seeing it empty, is made again only if the typing was not sent).
   */
  private risky: Y.ID[] = [];
  /** The row being replayed: what it deletes, and what it inserted. */
  private replaying?: DeleteSet;
  /** What the person typed in the row being replayed, and where its insertions start, by client. */
  private typed = "";
  private readonly rowStarts = new Map<number, number>();
  /** What the row being replayed is known to have written, when it is (`replay`). */
  private replayedAs?: RowWritten;
  /** The copies replayed rows told, in order, and what those rows deleted. */
  private readonly recorded: CopyRange[] = [];
  private readonly rowsDeleted = new IdSet();
  /**
   * What the server had deleted when a replayed row, a repair's, let a copy go for it. Such a deletion took its letter
   * already, and takes no second one that the rows say stands for the same.
   */
  private readonly answered = new IdSet();
  /** The copies that repairs let go, also those of the replayed rows: a deletion of the server's took each (`answeredIn`). */
  private readonly letGo = new IdSet();
  /** Copies of the replayed rows whose move no record tells (`recordedMoves`). */
  private readonly untold = new IdSet();
  private replayedStructs: readonly object[] = [];
  /** The delete sets of replayed rows: what an own node held when another replica's deletion took it (`takenBy`). */
  private readonly replayed: DeleteSet[] = [];
  /** Nodes own moves deleted, by item ID, with where each move's insertions end. */
  private readonly deletedBy = new Map<string, End>();
  /**
   * Units another replica's moves copied, as ranges, the oldest forgotten first (`MAX_OTHER_COPY_RANGES`). A piece
   * whose copy is forgotten counts as typing: its paragraph is not made again (`rescueAnchor`), as without the tracker.
   */
  private readonly otherCopies = new RangeBudget(MAX_OTHER_COPY_RANGES);
  /** Text nodes own changes deleted (an undo of typing that made one). */
  private readonly ownDeletedTexts = new IdSet();
  /**
   * Text nodes and paragraphs another replica deleted holding text it could have had (everything but own text the
   * server did not hold): what was typed into them went with them, unless a copy covering most of them carries it.
   */
  private readonly deletedWithText = new IdSet();
  /** What the server had deleted at the last read or build (`serverHolds`), and the state vector it held then. */
  private serverDeletes?: DeleteSet;
  private serverVector?: Map<number, number>;
  /** The first state vector known: of the body this replica opened on. */
  private openedVector?: Map<number, number>;
  /**
   * Units a replayed row wrote again (an undo or redo) or wrote and moved on in one row, to what each is now: what
   * `redone` says while the page is open.
   */
  private readonly broughtBack = new MappingIndex();
  /** Own units an undo or redo wrote again, to the unit each wrote again (Yjs notes only the other way, `redone`). */
  private readonly rewrittenFrom = new MappingIndex();
  /** The deletions of other replicas that took a text node holding own unsent text: the marks it had until then are in them. */
  private readonly textTakenBy = new WeakMap<Y.XmlText, DeleteSet[]>();
  /** Own element nodes another replica's deletion took, by item ID: which items they held then, for their copy. */
  private readonly takenBy = new Map<string, (id: Y.ID, item: Y.Item) => boolean>();
  /**
   * Up to where the server holds each client's items: what it returned at a read and what it acknowledged since. Own
   * units below it were there for other replicas to see; delete wins for them.
   */
  private readonly held = new Map<number, number>();
  /**
   * Own copies a settle left: at the read that would settle them, the server showed their text only in another
   * replica's text that a node deleted here hides, and no rescue showed any of it. That text may be their source moved
   * (a move that matched nothing here, its source deleted here already), which goes with the node once this replica's
   * deletion reaches the server; or other text. Not knowing, the copy stays, as without the tracker.
   */
  private readonly keptCopies = new IdSet();
  /**
   * Own copies a settle left because another replica's units arrived collected and the copy's text was not seen: the
   * other copy may be among them, where the server shows it to nobody (`keepUnseen`).
   */
  private readonly unseenCopies = new IdSet();
  /** What `putBack` looks at, empty after every repair: own units the server did not hold when another replica's deletion took them with a node around them. */
  private goneWith = new IdSet();
  /** The moves of replayed rows whose copies arrived in such a node, which `moves` leaves out; at most `MAX_PAIRS`. */
  private readonly goneMoves: Pick<Pair, "source" | "copy">[] = [];
  /** Sources of the moves of replayed rows that `movedWhole` is not sure of; `putBack` passes them over. */
  private readonly doubtful = new RangeBudget(MAX_OTHER_COPY_RANGES);
  /** Nodes that replayed rows put a line back for and the person deleted that line since; `putBack` passes them over. */
  private readonly deletedAgain = new IdSet();
  /** While `writeLines` writes. */
  private puttingBack = false;
  /** The lines put back (`putBack`), each with the node it stands for, until the move that removed that node is held. */
  private linesAgain: { node: Y.ID; line: Y.ID; cause: End }[] = [];
  /** Until the first repair: units replayed rows list that the server has collected already, each with where the first of those rows ends (`noteCollected`). */
  private readonly collected = new Map<string, End>();
  /** What such a row wrote without a known source: typing, or a copy of one of those units. */
  private readonly unsure = new RangeBudget(MAX_OTHER_COPY_RANGES);
  private changes = 0;
  private readonly listener = (transaction: Y.Transaction) => this.observe(transaction);

  constructor(doc: Y.Doc, { own = [] }: MoveTrackerOptions = {}) {
    for (const client of own) this.own.add(client);
    this.attach(doc);
    const clients = [...doc.store.clients.keys()];
    if (clients.length) this.openedVector = new Map(clients.map((client) => [client, Y.getState(doc.store, client)]));
  }

  /** Follows a document that replaced the tracked one with the same items (a rebuilt editing document). */
  attach(doc: Y.Doc) {
    this.doc?.off("afterTransaction", this.listener);
    const replaced = !!this.doc && this.doc !== doc;
    this.doc = doc;
    this.own.add(doc.clientID);
    doc.on("afterTransaction", this.listener);
    if (replaced) this.forgetMissing();
  }

  /**
   * Forgets what the replaced document recorded beyond the new one: an edit the build refused and rolled back (an
   * attempt holding unknown content) leaves no copy, and a move pointing at none would keep its source from a rescue.
   */
  private forgetMissing() {
    const state = (client: number) => Y.getState(this.doc.store, client);
    const exists = (id: Y.ID) => id.clock < state(id.client);
    this.moves = this.moves.flatMap((move) => {
      const pairs = move.pairs.filter(({ copy }) => exists(copy));
      // Whole, it ends where it did: a row's move ends where the row does, or nowhere (`recordedMoves`).
      if (pairs.length === move.pairs.length) return [move];
      return pairs.length ? [{ ...move, pairs, end: copiesEnd(pairs) }] : [];
    });
    this.pairCount = this.moves.reduce((sum, move) => sum + move.pairs.length, 0);
    this.ownIndex.retain(state);
    this.otherIndex.retain(state);
    this.broughtBack.retain(state);
    this.risky = this.risky.filter(exists);
    for (const [key, end] of this.deletedBy) if (end.end > state(end.client)) this.deletedBy.delete(key);
  }

  /** Counts own moves and risky typing: a read before a send covers those up to its version. */
  get version() {
    return this.changes;
  }

  addOwn(client: number) {
    this.own.add(client);
  }

  destroy() {
    this.doc.off("afterTransaction", this.listener);
  }

  /**
   * Applies an own row (`apply`) as an own transaction whose deletions are the row's delete set. `typed`, what the person
   * typed in the row, never settles where moves are found by comparing text. With `written`, what the row's edits said they
   * wrote, its moves of text are read from that and not found by comparing text; it must be complete, naming every unit the
   * row inserts that shows.
   */
  replay<T>(update: Uint8Array, apply: () => T, typed = "", written?: RowWritten): T {
    const { structs, ds } = Y.decodeUpdate(update);
    for (const { id } of structs) {
      this.own.add(id.client);
      this.rowStarts.set(id.client, Math.min(this.rowStarts.get(id.client) ?? Infinity, id.clock));
    }
    this.typed = typed;
    this.replaying = ds;
    this.replayedAs = written;
    this.replayedStructs = structs;
    this.replayed.push(ds);
    try {
      return apply();
    } finally {
      this.replaying = undefined;
      this.replayedAs = undefined;
      this.replayedStructs = [];
      this.typed = "";
      this.rowStarts.clear();
    }
  }

  /**
   * Notes what the server holds (`stateVector`, a read's): before a build's or a read's server state is applied, and
   * by `repair`. Own units below it are held: delete wins for them. With `deleteSet`, what it had deleted then: after a
   * build, while a read's goes to `repair`, which looks at what changed since the last one.
   */
  serverHolds(stateVector: Map<number, number>, deleteSet?: DeleteSet) {
    for (const [client, clock] of stateVector) if (clock > (this.held.get(client) ?? 0)) this.held.set(client, clock);
    if (!deleteSet) return;
    this.serverDeletes = deleteSet;
    this.serverVector = stateVector;
    this.openedVector ??= stateVector;
  }

  /**
   * Notes server state that reached this replica as an update: an own row the server acknowledged, or a row it returned.
   * From now on its units are held, and so are the units it deletes, which the server had: as a read would show. A
   * stored read names in its delete set own units the server took without this replica hearing back (a lost reply).
   */
  acknowledged(update: Uint8Array) {
    const ends = new Map<number, number>();
    const note = (client: number, end: number) => ends.set(client, Math.max(ends.get(client) ?? 0, end));
    const { structs, ds } = Y.decodeUpdate(update);
    for (const { id, length } of structs) note(id.client, id.clock + length);
    for (const [client, ranges] of rangesOf(ds)) for (const { clock, len } of ranges) note(client, clock + len);
    this.serverHolds(ends);
  }

  /**
   * Whether a node held text another replica may have had when it deleted the node: another replica's text, or own text
   * the server held, that is deleted now (by that replica's transaction, or by this replica before) and whose deletion
   * the server did not have at the last read (`serverDeletes`; one it acknowledged since may have come after the other
   * replica's change). Past `MAX_UNITS` items looked at, it counts as holding such text.
   */
  private heldDeletedText(node: Y.Item, budget: { left: number }): boolean {
    if (!(node.content instanceof Y.ContentType)) return false;
    const type = node.content.type;
    if (type instanceof Y.XmlElement) {
      for (let child = type._start; child; child = child.right) if (this.heldDeletedText(child, budget)) return true;
      return false;
    }
    if (!(type instanceof Y.XmlText)) return false;
    for (let item = type._start; item; item = item.right) {
      if (--budget.left < 0) return true;
      if (!item.deleted || !item.countable || kindOf(item) === undefined) continue;
      for (let offset = 0; offset < item.length; offset++) {
        const id = Y.createID(item.id.client, item.id.clock + offset);
        if (!this.unheld(id.client, id.clock) && !(this.serverDeletes && Y.isDeleted(this.serverDeletes, id))) return true;
      }
    }
    return false;
  }

  /** Whether an own move, or own typing that needs a read (`risky`), is not known to be on the server. */
  unsettled(server?: Y.Snapshot): boolean {
    const holds = (client: number) => Math.max(this.held.get(client) ?? 0, server?.sv.get(client) ?? 0);
    if (this.goneMoves.some(({ copy }) => copy.clock >= holds(copy.client)) || this.moves.some((move) => move.end > holds(move.client))) return true;
    this.risky = this.risky.filter((id) => id.clock >= holds(id.client));
    return this.risky.length > 0;
  }

  /**
   * Whether an own move that is not known to be on the server took text the server holds (`held`, or `server`): a
   * split or a join of text other replicas could have moved too, which would then show twice. A move of own text the
   * server never had, and own typing, need no read for this. Read only.
   */
  heldMoveUnsettled(server?: Y.Snapshot): boolean {
    const holds = (client: number) => Math.max(this.held.get(client) ?? 0, server?.sv.get(client) ?? 0);
    return this.moves.some((move) => move.end > holds(move.client) && move.pairs.some(({ source }) => source.clock < holds(source.client)));
  }

  /**
   * The unit an own move copied the unit `copy` from, if the tracker inferred one: a split, a join, a repair's copy, an
   * undo or redo that wrote text again. Undefined for own typing and for a copy it did not infer. Read only.
   */
  copiedFrom(copy: Y.ID): Y.ID | undefined {
    const moves = this.moves;
    const cached = this.sources;
    if (!cached || cached.moves !== moves || cached.length !== moves.length || cached.first !== moves[0] || cached.last !== moves[moves.length - 1]) {
      const map = new Map<string, Y.ID>();
      for (const move of moves) for (const { source, copy: to } of move.pairs) map.set(keyOf(to.client, to.clock), source);
      this.sources = { moves, length: moves.length, first: moves[0], last: moves[moves.length - 1], map };
    }
    return this.sources!.map.get(keyOf(copy.client, copy.clock));
  }

  /**
   * Whether the unit is an own copy a settle left, for good, as its text may be shown nowhere else (`unseenCopies`),
   * and its text is still there: the copy itself, or where a later own move took it. That later copy is not listed:
   * `copiedFrom` leads back to the one left. Read only.
   */
  leftUnseen(copy: Y.ID): boolean {
    if (!this.unseenCopies.has(copy)) return false;
    const chain = [copy];
    for (let step = 0; chain.length && step < MAX_CHAIN; step++) {
      const current = chain.shift()!;
      if (itemAt(this.doc, current)?.item.deleted === false) return true;
      // A later copy that was left too is listed itself.
      chain.push(...this.copiesOf(current).filter((id) => !this.unseenCopies.has(id)));
    }
    return false;
  }

  /** `copiedFrom`'s lookup, rebuilt once the own moves changed. */
  private sources?: { moves: Move[]; length: number; first?: Move; last?: Move; map: Map<string, Y.ID> };

  private observe(transaction: Y.Transaction) {
    if (transaction.doc !== this.doc) return;
    const replay = this.replaying;
    if (transaction.local || replay) this.ownTransaction(transaction, replay ?? transaction.deleteSet, !!replay);
    else this.otherTransaction(transaction);
  }

  private existed(transaction: Y.Transaction, id: Y.ID) {
    return id.clock < (transaction.beforeState.get(id.client) ?? 0);
  }

  /** Whether the server holds an own transaction, by where its insertions end. */
  private holdsEnd({ client, end }: End) {
    return end <= (this.held.get(client) ?? 0);
  }

  /** Whether a unit is own and the server does not hold it. */
  private unheld(client: number, clock: number) {
    return this.own.has(client) && clock >= (this.held.get(client) ?? 0);
  }

  /**
   * Units of `ds` that existed before the transaction and have content to compare, without own units the server does
   * not hold when `seen` (another replica's transaction: it never had them); undefined past `MAX_UNITS`.
   */
  private deletedUnits(transaction: Y.Transaction, ds: DeleteSet, seen: boolean): Unit[] | undefined {
    const units: Unit[] = [];
    for (const [client, ranges] of rangesOf(ds)) {
      const before = transaction.beforeState.get(client) ?? 0;
      const top = seen && this.own.has(client) ? Math.min(before, this.held.get(client) ?? 0) : before;
      for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
        if (!item.countable) continue;
        const end = Math.min(to, top - item.id.clock);
        for (let offset = from; offset < end; offset++) units.push({ item, offset });
        if (units.length > MAX_UNITS) return undefined;
      }
    }
    return units;
  }

  /**
   * The moves of text a replayed row's edits told (`replay`): each unit that stands for another one after the row, with
   * the one it stands for, where the row deletes that one and did not write it itself. The units are looked at as the row
   * left them, so a copy another replica's change deletes on arrival is known as one too. A unit that was there can take
   * an equal one's place: it is the copy then. Returns the units told, whose moves are not inferred: all but those an
   * undo brought back when the row that first deleted what they stand for is not among the replayed, as the page's body
   * covers it: it may have moved them. The same goes for what a later row then takes from the place of such a one.
   */
  private recordedMoves(transaction: Y.Transaction, ds: DeleteSet, { typed, copies, gone = [] }: RowWritten, end: End): IdSet {
    for (const { client, clock, len, source } of gone) {
      this.answered.add(source.client, source.clock, len);
      this.letGo.add(client, clock, len);
    }
    const told = new IdSet();
    const named = new IdSet();
    // A typed character that no unit of the row shows has a negative clock.
    for (const { client, clock, len } of typed) if (clock >= 0) told.add(client, clock, len);
    // Shown after the row: not deleted by it, and no later copy of the row took its place. The row does not always delete
    // such a one itself: another replica can have deleted it first.
    const taken = new IdSet();
    for (const { client, clock, len, source } of [...copies].reverse()) {
      told.add(client, clock, len);
      // Before this copy the unit stood for another one: what a copy took from it later is another place, also where the
      // copies of one range take the places of others of it (the first of "the the " that of the second).
      taken.delete(client, clock, len);
      for (let k = 0; k < len; k++)
        if (!Y.isDeleted(ds, Y.createID(client, clock + k)) && !taken.has(Y.createID(source.client, source.clock + k))) named.add(client, clock + k, 1);
      taken.add(source.client, source.clock, len);
    }
    const open = new IdSet();
    const pairs: Pair[] = [];
    // A source that has not arrived yet (a page body older than the row) was shown when the row moved it.
    const arrived = (id: Y.ID) => id.clock < (transaction.afterState.get(id.client) ?? 0);
    const settled = (source: Y.ID) => !arrived(source) || Y.isDeleted(transaction.deleteSet, source);
    // One deleted before the row, whose copy is a rescue's or of a line put back: what `inferMoves` notes of it.
    const rescued = (source: Y.ID): Pick<Pair, "cause" | "line"> => {
      const item = itemAt(this.doc, source)?.item;
      return item ? { cause: this.causeOf(item), line: this.copiedAgain(item) } : {};
    };
    const pair = (source: Y.ID, copy: Y.ID, back = false) =>
      pairs.push(settled(source) || back ? { source, copy, settles: !back } : { source, copy, settles: false, ...rescued(source) });
    // What the row deletes, by what each stood for: of a unit and its copies, one is shown at a time. `unsure`: no record
    // says what one of them stood for.
    let left: Map<string, Y.ID> | undefined;
    let unsure = false;
    const leftFor = (first: Y.ID) => {
      if (left) return left.get(keyOf(first.client, first.clock));
      left = new Map();
      for (const [client, ranges] of rangesOf(ds)) {
        const before = transaction.beforeState.get(client) ?? 0;
        for (const { clock, len } of ranges) {
          if (clock >= before) continue;
          for (const { unit, source } of standsFor(this.recorded, { client, clock, len: Math.min(len, before - clock) })) {
            for (const [k, id] of idsIn(source).entries()) {
              const deleted = Y.createID(unit.client, unit.clock + k);
              left.set(keyOf(id.client, id.clock), deleted);
              unsure ||= this.untold.has(deleted);
            }
          }
        }
      }
      return left.get(keyOf(first.client, first.clock));
    };
    for (const [client, ranges] of named.ranges()) {
      for (const { clock, len } of ranges) {
        for (const { unit, source } of standsFor(copies, { client, clock, len })) {
          // What the originals stood for before the row: a copy both written and deleted in one row is no move of its own.
          let first: Y.ID[] | undefined;
          const firsts = () => (first ??= standsFor(this.recorded, source).flatMap((part) => idsIn(part.source)));
          for (const [k, original] of idsIn(source).entries()) {
            const copy = Y.createID(unit.client, unit.clock + k);
            // Still shown and standing for another one, whose place it took: what is typed beside it stays there.
            if (itemAt(this.doc, original)?.item.deleted === false) {
              const { client, clock } = standsFor(copies, { client: original.client, clock: original.clock, len: 1 })[0]!.source;
              const place = Y.createID(client, clock);
              pairs.push({ source: firsts()[k]!, copy, settles: settled(place), stayed: { unit: original, place } });
              continue;
            }
            // Written and moved on in this row: no move of it, though a later row can move it back.
            if (arrived(original) && !this.existed(transaction, original)) {
              this.broughtBack.add(original, copy);
              continue;
            }
            if (Y.isDeleted(ds, original)) {
              // What these rows wrote, deleted and brought back in its place never settles: who moved the line may not
              // have read it yet, so it is kept as any other unsent typing.
              const back = itemAt(this.doc, original)?.item.parent === itemAt(this.doc, copy)?.item.parent && this.own.has(original.client);
              if (back) this.broughtBack.add(original, copy);
              pair(original, copy, back);
              continue;
            }
            // Deleted before the row: an undo or redo wrote it again, and it moved back from the copy an own move had made,
            // if the row deletes one. `redoneCopies` finds it a place where the first was copied, as in an open page.
            const first = firsts()[k]!;
            const from = this.takenCopy(original, transaction, ds) ?? this.takenCopy(first, transaction, ds) ?? leftFor(first);
            if (!from && (unsure || !this.rowsDeleted.has(first))) {
              open.add(copy.client, copy.clock, 1);
              continue;
            }
            if (from) pair(from, copy);
            this.broughtBack.add(original, copy);
          }
        }
      }
    }
    for (const copy of copies) this.recorded.push(copy);
    for (const [client, ranges] of rangesOf(ds)) for (const { clock, len } of ranges) this.rowsDeleted.add(client, clock, len);
    if (!open.empty) told.remove((client, clock) => open.has(Y.createID(client, clock)));
    for (const [client, ranges] of open.ranges()) for (const { clock, len } of ranges) this.untold.add(client, clock, len);
    if (pairs.length) {
      this.notGoneAgain(pairs.filter(({ line }) => line));
      for (const each of pairs) if (this.existed(transaction, each.copy)) each.stood = true;
      for (const { source, copy, stayed } of pairs) if (!stayed) this.ownIndex.add(source, copy);
      this.changes++;
      this.addMoves(pairs, end);
    }
    return told;
  }

  /** The copy own moves made of a unit that a transaction deletes (`ds`), following copies of copies. */
  private takenCopy(id: Y.ID, transaction: Y.Transaction, ds: DeleteSet): Y.ID | undefined {
    let copy: Y.ID | undefined = id;
    for (let step = 0; step < MAX_CHAIN && (copy = this.ownIndex.get(copy.client, copy.clock) ?? this.broughtBack.get(copy.client, copy.clock)); step++)
      if (this.existed(transaction, copy) && Y.isDeleted(ds, copy)) return copy;
    return undefined;
  }

  private inferMoves(transaction: Y.Transaction, deleted: readonly Unit[], index: MappingIndex, own: boolean, told?: IdSet, went?: IdSet) {
    const inserted: Unit[] = [];
    // Another replica's copies count where they arrive deleted inside a node this replica deleted before: they are
    // copies on the server all the same, and a rescue carries them on.
    const arrivedDeleted = (item: Y.Item) =>
      !own && item.parent instanceof Y.AbstractType && under(item.parent, (holder) => holder.deleted && !Y.isDeleted(transaction.deleteSet, holder.id));
    let units = deleted.length;
    for (const item of insertedItems(this.doc, transaction)) {
      if (!item.countable || (item.deleted && !arrivedDeleted(item))) continue;
      units += item.length;
      if (units > MAX_UNITS) return;
      for (let offset = 0; offset < item.length; offset++) inserted.push({ item, offset });
    }
    if (!inserted.length || !deleted.length) return;
    const created = (item: Y.Item) => !this.existed(transaction, item.id);
    const gone = (parent: Y.AbstractType<unknown>) => under(parent, (holder) => holder.deleted);
    const isNew = (parent: Y.AbstractType<unknown>) => under(parent, created);
    let matches: Match[];
    let pairs: { source: Unit; copy: Unit }[] = [];
    if (own) {
      const standIns = standInsFor(deleted, inserted);
      if (!standIns) return;
      // A row can hold the settle of a line put back and the person's move of what the browser wrote of it since: the
      // same text, deleted twice and copied once. The copy is of the text the server shows, not of the one that settled.
      const unheld = ({ item, offset }: Unit) => Number(this.unheld(item.id.client, item.id.clock + offset));
      const sources = this.replaying && this.linesAgain.length ? [...deleted].sort((a, b) => unheld(a) - unheld(b)) : deleted;
      matches = matchRuns(runsOf(sources, standIns, gone), runsOf(inserted, standIns, isNew), false);
    } else {
      // Another replica's: text only, then the nodes around the text it copied.
      // Text deleted here already that it could have had counts toward its copies, and makes no pair; the redo of such
      // text is carried by its copy (`redoneCopies`).
      const inText = ({ item }: Unit) => item.parent instanceof Y.XmlText;
      const [from, to, moved, already] = [deleted.filter(inText), inserted.filter(inText), this.movedAlready(transaction), this.deletedAlready(transaction)];
      const standIns = standInsFor(from, to, moved, already);
      if (!standIns) return;
      const found = matchRuns(runsOf(from, standIns, gone), runsOf(to, standIns, isNew), true, runsOf(moved, standIns, gone, membership(moved)), {
        units: membership(already),
        standIns,
      });
      matches = realStretches(found);
      for (const match of found) this.redoneCopies(match);
    }
    for (const { from, at, to, into, len } of matches) for (let k = 0; k < len; k++) pairs.push({ source: from.units[at + k]!, copy: to.units[into + k]! });
    if (!own) pairs.push(...this.nodePairs(transaction, matches, deleted, inserted));
    if (!pairs.length) return;
    if (this.replaying && own) {
      const ds = this.replaying;
      const whole = this.movedWhole(ds, deleted, pairs);
      pairs = pairs.filter(({ source, copy }) => {
        if (whole(source.item) || this.lineOf(transaction, ds, source.item, copy.item)) return true;
        const { client, clock } = unitId(source);
        // Letters of a line whose copy went (`noteGoneMoves`) are not what another copy holds.
        if (went?.has(Y.createID(client, clock))) return false;
        this.doubtful.add(client, clock, 1);
        return true;
      });
    }
    // What a record tells of text needs no comparing; it says nothing of paragraphs and text nodes.
    if (told) pairs = pairs.filter(({ copy }) => !told.has(unitId(copy)));
    if (!pairs.length) return;
    // What the person typed in a row stays: edits a send merged into one row can read like a move. It is known as the copy all
    // the same, for what somebody writes beside the source goes there.
    const written = new Set<Unit>();
    if (own && this.typed)
      for (const { to, into, len } of matches)
        if (this.typed.includes(to.key.slice(into, into + len))) for (let k = 0; k < len; k++) written.add(to.units[into + k]!);
    // A repair copies what was deleted already; replayed, its sources are the ones the row did not delete itself.
    const repairing = transaction.origin === DOCUMENT_REPAIR_ORIGIN;
    let last: { source?: Y.Item; of: Pick<Pair, "cause" | "line"> } = { of: {} };
    const ids = pairs.map(({ source, copy }) => {
      const id = unitId(source);
      if (written.has(copy)) return { source: id, copy: unitId(copy), settles: false };
      const pair: Pair = { source: id, copy: unitId(copy), settles: !repairing && Y.isDeleted(transaction.deleteSet, id) };
      if (!repairing && (pair.settles || !this.replaying)) return pair;
      if (last.source !== source.item) {
        const line = this.puttingBack || this.copiedAgain(source.item);
        last = { source: source.item, of: { cause: this.causeOf(source.item), line } };
      }
      return { ...pair, ...last.of };
    });
    if (this.replaying) this.notGoneAgain(ids.filter(({ line }) => line));
    for (const { source, copy } of ids) index.add(source, copy);
    if (!own) for (const { copy } of ids) this.otherCopies.add(copy.client, copy.clock, 1);
    if (own) {
      this.changes++;
      this.addMoves(ids);
    }
  }

  /**
   * Adds own moves, one per copies' client, or one that ends at `end`, and forgets the oldest past `MAX_MOVES` or
   * `MAX_PAIRS`, never the newest.
   */
  private addMoves(pairs: Pair[], end?: End) {
    if (end) this.moves.push({ ...end, start: this.rowStarts.get(end.client), pairs });
    else
      for (const byClient of groupBy(pairs, ({ copy }) => copy.client)) {
        const { client } = byClient[0]!.copy;
        this.moves.push({ client, start: this.rowStarts.get(client), end: copiesEnd(byClient), pairs: byClient });
      }
    this.pairCount += pairs.length;
    let drop = 0;
    let dropped = 0;
    while (this.moves.length - drop > 1 && (this.moves.length - drop > MAX_MOVES || this.pairCount - dropped > MAX_PAIRS)) dropped += this.moves[drop++]!.pairs.length;
    if (!drop) return;
    this.moves.splice(0, drop);
    this.pairCount -= dropped;
  }

  /**
   * Text deleted here before this transaction inside a text node it deleted, that the other replica could have had:
   * another replica's, or own text the server holds (typing the iPad sent, then undid). Its copy is part of the move.
   */
  private deletedAlready(transaction: Y.Transaction): Unit[] {
    const units: Unit[] = [];
    const ds = transaction.deleteSet;
    for (const [client, ranges] of rangesOf(ds)) {
      for (const { item } of itemsIn(this.doc, client, ranges)) {
        if (!(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlText) || !this.existed(transaction, item.id)) continue;
        for (let unit = item.content.type._start; unit; unit = unit.right) {
          if (!unit.deleted || !unit.countable || kindOf(unit) === undefined) continue;
          for (let offset = 0; offset < unit.length; offset++) {
            const id = Y.createID(unit.id.client, unit.id.clock + offset);
            if (Y.isDeleted(ds, id) || !this.existed(transaction, id) || this.unheld(id.client, id.clock)) continue;
            units.push({ item: unit, offset });
            if (units.length > MAX_UNITS) return [];
          }
        }
      }
    }
    return units;
  }

  /**
   * A copy of text an own undo deleted carries the text its redo wrote back (Yjs notes the redo on the item undone,
   * `redone`): the redo is not followed into the copy again.
   */
  private redoneCopies({ from, at, to, into, len }: Match) {
    if (!from.evidence) return;
    for (let k = 0; k < len; k++) {
      const { item, offset } = from.units[at + k]!;
      if (!from.evidence[at + k]) continue;
      const again = item.redone ? Y.createID(item.redone.client, item.redone.clock + offset) : this.broughtBack.get(item.id.client, item.id.clock + offset);
      if (again && this.own.has(again.client)) this.otherIndex.add(again, unitId(to.units[into + k]!));
    }
  }

  /**
   * Text own moves took that is deleted here already and was not deleted by this transaction: another replica that moved
   * the same text copied it from what it still had, so its copy covers the node it lands in all the same (the iPad and
   * the browser both join one paragraph, and the browser moves that text on with text the iPad still showed).
   */
  private movedAlready(transaction: Y.Transaction): Unit[] {
    const units: Unit[] = [];
    for (const { pairs } of this.moves) {
      for (const { source } of pairs) {
        if (!this.existed(transaction, source) || Y.isDeleted(transaction.deleteSet, source)) continue;
        const unit = itemAt(this.doc, source);
        if (!unit?.item.deleted || !unit.item.countable || !(unit.item.parent instanceof Y.XmlText)) continue;
        units.push(unit);
        if (units.length > MAX_UNITS) return [];
      }
    }
    return units;
  }

  /**
   * Another replica's transaction: a node it deleted pairs with a node of the same name it inserted when the text
   * matched under the first lies under the second at the same depth, and covers more than half of the text under each.
   */
  private nodePairs(transaction: Y.Transaction, matches: readonly Match[], deleted: readonly Unit[], inserted: readonly Unit[]) {
    const ds = transaction.deleteSet;
    const removed = (item: Y.Item | null): item is Y.Item => !!item && this.existed(transaction, item.id) && Y.isDeleted(ds, item.id);
    const added = (item: Y.Item | null): item is Y.Item => !!item && !this.existed(transaction, item.id);
    const textUnder = new Map<Y.Item, number>();
    const count = (units: readonly Unit[], test: (item: Y.Item | null) => item is Y.Item) => {
      for (const { item } of units) {
        if (!(item.parent instanceof Y.XmlText)) continue;
        for (let holder = parentItem(item); test(holder); holder = parentItem(holder)) textUnder.set(holder, (textUnder.get(holder) ?? 0) + 1);
      }
    };
    count(deleted, removed);
    count(inserted, added);
    const votes = new Map<Y.Item, Map<Y.Item, number>>();
    for (const { from, at, to, into, len } of matches) {
      let a = parentItem(from.units[at]!.item);
      let b = parentItem(to.units[into]!.item);
      while (removed(a) && added(b) && kindOf(a) === kindOf(b)) {
        let byCopy = votes.get(a);
        if (!byCopy) votes.set(a, (byCopy = new Map()));
        byCopy.set(b, (byCopy.get(b) ?? 0) + len);
        a = parentItem(a);
        b = parentItem(b);
      }
    }
    const ranked = [...votes].flatMap(([a, byCopy]) => [...byCopy].map(([b, n]) => ({ a, b, n }))).sort((x, y) => y.n - x.n);
    const paired = new Set<Y.Item>();
    const pairs: { source: Unit; copy: Unit }[] = [];
    for (const { a, b, n } of ranked) {
      if (paired.has(a) || paired.has(b) || 2 * n <= (textUnder.get(a) ?? 0) || 2 * n <= (textUnder.get(b) ?? 0)) continue;
      paired.add(a).add(b);
      pairs.push({ source: { item: a, offset: 0 }, copy: { item: b, offset: 0 } });
    }
    return pairs;
  }

  /** Whether a replayed row copied a unit of a node that an earlier row deleted: the row put its line back, and may have moved it on. */
  private copiedAgain(source: Y.Item): boolean {
    const node = parentItem(source);
    return !!node && !!this.replaying && Y.isDeleted(this.replaying, node.id) && this.deletedBy.has(keyOf(node.id.client, node.id.clock));
  }

  /** For a line a replayed row put back: the copies of it that went lead on to the ones that show, as in `writeLines`, and are looked at no more. */
  private notGoneAgain(pairs: readonly Pair[]) {
    if (!pairs.length) return;
    const [lastCopy, ownCopy] = [this.lastCopies(), this.lastCopies([])];
    const ends = new IdSet();
    for (const { source, copy } of pairs) {
      const [kept, end] = [ownCopy(source), lastCopy(source)];
      ends.add(end.client, end.clock, 1);
      if (kept !== source) this.ownIndex.add(kept, copy);
    }
    this.candidates.remove((client, clock) => ends.has(Y.createID(client, clock)));
  }

  /** Finds the last own copy made of a unit, shown or not, or the unit: through own moves and those of `goneMoves`. */
  private lastCopies(missed: readonly Pick<Pair, "source" | "copy">[] = this.goneMoves) {
    const missedIndex = new MappingIndex();
    for (const { source, copy } of missed) missedIndex.add(source, copy);
    return (id: Y.ID) => {
      let current = id;
      for (let step = 0; step < MAX_CHAIN; step++) {
        const next = this.ownIndex.get(current.client, current.clock) ?? missedIndex.get(current.client, current.clock);
        if (!next) break;
        current = next;
      }
      return current;
    };
  }

  /** The own transaction that deleted the nearest node around an item, when one did. */
  private causeOf(item: Y.Item): End | undefined {
    for (let holder = parentItem(item); holder; holder = parentItem(holder)) {
      const cause = this.deletedBy.get(keyOf(holder.id.client, holder.id.clock));
      if (cause) return cause;
    }
    return undefined;
  }

  private ownTransaction(transaction: Y.Transaction, ds: DeleteSet, replay: boolean) {
    // Deleting what a repair is about to copy settles it: the person deleted it.
    if (!this.candidates.empty) this.candidates.remove((client, clock) => Y.isDeleted(ds, Y.createID(client, clock)));
    // The same for a line about to be put back.
    if (!this.goneWith.empty) this.goneWith.remove((client, clock) => Y.isDeleted(ds, Y.createID(client, clock)));
    // The nodes this transaction deleted, with where its insertions end: a later rescue of content inside them settles
    // only until then (see `Pair`).
    let end: End | undefined;
    for (const [client, after] of transaction.afterState)
      if (this.own.has(client) && after > (transaction.beforeState.get(client) ?? 0)) end = { client, end: after };
    const nowhere = { client: this.doc.clientID, end: 0 };
    // Once: a row with formatting is followed by a transaction of Yjs's own that cleans it up, which wrote nothing of the row.
    const written = this.replayedAs;
    this.replayedAs = undefined;
    const told = written && this.recordedMoves(transaction, ds, written, end ?? nowhere);
    const deleted = this.deletedUnits(transaction, ds, false);
    const gone = replay && deleted?.length ? this.noteGoneMoves(ds, deleted) : undefined;
    if (deleted?.length) this.inferMoves(transaction, deleted, this.ownIndex, true, told, gone);
    if (replay) this.noteDeletedAgain(ds);
    if (transaction.origin instanceof Y.UndoManager) this.noteRewritten(transaction, transaction.origin);
    for (const [client, ranges] of rangesOf(ds)) {
      for (const { item } of itemsIn(this.doc, client, ranges)) {
        if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) this.ownDeletedTexts.add(item.id.client, item.id.clock, 1);
      }
    }
    // A transaction that only deleted (Backspace in an empty paragraph) ends nowhere: its rescues settle like typing.
    if (transaction.origin !== DOCUMENT_REPAIR_ORIGIN) {
      const cause = end ?? nowhere;
      for (const [client, ranges] of rangesOf(ds)) {
        for (const { item } of itemsIn(this.doc, client, ranges)) {
          if (!(item.content instanceof Y.ContentType)) continue;
          // A row that put a line back lists the nodes an earlier one deleted.
          const key = keyOf(item.id.client, item.id.clock);
          if (!this.deletedBy.has(key)) this.deletedBy.set(key, cause);
        }
      }
      if (this.deletedBy.size > MAX_DELETED_NODES)
        for (const key of [...this.deletedBy.keys()].slice(0, this.deletedBy.size - MAX_DELETED_NODES)) this.deletedBy.delete(key);
    }
    for (const item of insertedItems(this.doc, transaction)) {
      // Own typing that needs a read before it leaves (`risky`).
      if (!item.deleted && item.parent instanceof Y.XmlText && this.unheld(item.id.client, item.id.clock + item.length - 1)) {
        if (followsText(item.parent) || this.heldNothing(item.parent)) {
          this.risky.push(Y.createID(item.id.client, item.id.clock + item.length - 1));
          this.changes++;
        }
      }
      // A replayed row the server does not hold typed into a node another replica deleted meanwhile.
      if (replay && item.deleted && !Y.isDeleted(ds, item.id) && this.unheld(item.id.client, item.id.clock)) {
        this.candidates.add(item.id.client, item.id.clock, item.length);
        if (item.content instanceof Y.ContentType) this.takenBy.set(keyOf(item.id.client, item.id.clock), (id) => !this.replayed.some((row) => Y.isDeleted(row, id)));
      }
    }
    if (replay) this.noteLinesAgain(transaction, ds);
    if (replay) this.noteCollected(transaction, ds, end);
    if (replay) {
      // Another replica's content the row deleted only because it deleted a node around it.
      for (const [client, ranges] of rangesOf(transaction.deleteSet)) {
        if (this.own.has(client)) continue;
        for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
          // Character by character: what the replica typed right after text this row deleted can be one item with that text.
          for (let at = from; at < to; at++) {
            if (!Y.isDeleted(ds, Y.createID(client, item.id.clock + at))) this.candidates.add(client, item.id.clock + at, 1);
          }
        }
      }
    }
  }

  /** What the row being replayed wrote that does not show, by item of the row: an item of the document may hold less of it. */
  private *goneStructs(): Generator<Unit[]> {
    for (const item of this.replayedStructs) {
      if (!(item instanceof Y.Item) || kindOf(item) === undefined || !this.unheld(item.id.client, item.id.clock)) continue;
      const list: Unit[] = [];
      for (let offset = 0; offset < item.length; ) {
        const now = structAt(this.doc, item.id.client, item.id.clock + offset);
        const next = now ? Math.min(now.id.clock + now.length - item.id.clock, item.length) : item.length;
        const shows = now instanceof Y.Item && !now.deleted;
        for (; offset < next; offset++) if (!shows) list.push({ item, offset });
      }
      if (list.length) yield list;
    }
  }

  /**
   * The moves of a replayed row whose copies arrived in a node that is gone already (`goneMoves`): another replica
   * deleted it, and the server state a build applies first says so. The row says what they hold, since the document
   * holds nothing of a copy in a node the server has collected. Returns their sources.
   */
  private noteGoneMoves(ds: DeleteSet, deleted: readonly Unit[]): IdSet | undefined {
    const lists: Unit[][] = [];
    let units = deleted.length;
    for (const list of this.goneStructs()) {
      if ((units += list.length) > MAX_UNITS) return undefined;
      // Not what the row itself deletes: edits stored as one row, and the person deleted some of the copy after the move,
      // or moved all of it on.
      const went = list.map(unitId).filter((id) => !Y.isDeleted(ds, id));
      for (const { client, clock } of went) this.goneWith.add(client, clock, 1);
      if (went.length) lists.push(list);
    }
    const standIns = lists.length ? standInsFor(deleted, ...lists) : undefined;
    if (!standIns) return undefined;
    const runs = lists.map((list): Run => {
      const key = list.map(({ item, offset }) => keysOf(item, standIns)![offset]).join("");
      return { units: list, key, tagged: true, used: new Uint8Array(list.length), taken: 0, real: list.length };
    });
    const pairs: { source: Unit; copy: Unit }[] = [];
    const matches = matchRuns(runsOf(deleted, standIns, () => true), runs, false);
    for (const { from, at, to, into, len } of matches) for (let k = 0; k < len; k++) pairs.push({ source: from.units[at + k]!, copy: to.units[into + k]! });
    const whole = this.movedWhole(ds, deleted, pairs);
    const gone = new IdSet();
    for (const { source, copy } of pairs) {
      if (!whole(source.item) || this.goneMoves.length >= MAX_PAIRS) continue;
      const id = unitId(source);
      this.goneMoves.push({ source: id, copy: unitId(copy) });
      gone.add(id.client, id.clock, 1);
    }
    return gone;
  }

  /**
   * Notes the nodes a replayed row put a line back for (`standsFor`) when the row took all of that line away again and
   * wrote its text nowhere since: rows stored as one, and the person deleted the line put back. The join's copy, which
   * went before, is no reason to write the line once more. Two others are written beside a node the row deletes, and are
   * no such line: the paragraph of an Enter in a line joined afterwards comes before the join's copy, and one an undo
   * wrote again says something else.
   */
  private noteDeletedAgain(ds: DeleteSet) {
    const letter = ({ item, offset }: Unit) => (item.content instanceof Y.ContentString ? item.content.str[offset]! : `\0${kindOf(item)}`);
    const says = (node: Y.Item) => unitsUnder(node).map((id) => ({ item: itemAt(this.doc, id)!.item, id })).filter(({ item }) => holdsText(item));
    const lettersOf = (units: ReturnType<typeof says>) => units.map(({ item, id }) => letter({ item, offset: id.clock - item.id.clock }));
    let lastCopy: ((id: Y.ID) => Y.ID) | undefined;
    for (const struct of this.replayedStructs) {
      const line = struct instanceof Y.Item && struct.content instanceof Y.ContentType ? itemAt(this.doc, struct.id)?.item : undefined;
      const node = line && this.standsFor(line, ds);
      const stood = node && itemAt(this.doc, node)?.item;
      if (!node || !stood) continue;
      const { client, clock } = line.id;
      const units = says(line).sort((a, b) => a.id.clock - b.id.clock);
      if (!units.length || units.some(({ id }) => !Y.isDeleted(ds, id))) continue;
      const [written, sources] = [lettersOf(units), says(stood)];
      const letters = lettersOf(sources);
      let same = 0;
      for (let at = 0; same < written.length && (at = letters.indexOf(written[same]!, at) + 1); ) same++;
      if (same < Math.min(written.length, MIN_PARTIAL)) continue;
      lastCopy ??= this.lastCopies();
      const ends = sources.map(({ id }) => lastCopy!(id));
      const wrote = (after: boolean) => ends.some((end) => end.client === client && end.clock > clock === after);
      if (wrote(true) || (!wrote(false) && !this.deletedBy.has(keyOf(node.client, node.clock)))) continue;
      // Moved on into a node that is gone as well.
      const later = [...this.goneStructs()].flat().filter(({ item, offset }) => item.id.clock > clock && holdsText(item) && !Y.isDeleted(ds, Y.createID(client, item.id.clock + offset)));
      if (!later.map(letter).join("").includes(written.join(""))) this.deletedAgain.add(node.client, node.clock, 1);
    }
  }

  /**
   * Whether the line of a unit is sure to have moved as a replayed row's pairs say: all the text the row deleted of it
   * was copied, and what else was written with a copy is of such lines too, or the person's own writing that the row
   * deleted again; or the row had copied it on its own first. A row can hold several edits stored as one, and a line
   * the browser moved is not there to compare: one the person deleted has letters in common with its copy.
   */
  private movedWhole(ds: DeleteSet, deleted: readonly Unit[], pairs: readonly { source: Unit; copy: Unit }[]): (source: Y.Item) => boolean {
    // The text of each line that has some: a mention or hard break in it can be without a copy, which the line then
    // shows without. A line with only a mention is like any other one, and sure only where all the row wrote is.
    const left = new Map<Y.Item | null, number>();
    const count = (item: Y.Item, by: number) => {
      if (!(item.content instanceof Y.ContentString)) return;
      const line = paragraphOf(item);
      left.set(line, (left.get(line) ?? 0) + by);
    };
    for (const { item } of deleted) count(item, 1);
    // By the clock of the copy, for each client.
    const copiedFrom = new Map<number, Map<number, Y.Item | null>>();
    for (const { source, copy } of pairs) {
      count(source.item, -1);
      if (!holdsText(source.item)) continue;
      const { client, clock } = unitId(copy);
      if (!copiedFrom.has(client)) copiedFrom.set(client, new Map());
      copiedFrom.get(client)!.set(clock, paragraphOf(source.item));
    }
    // Each item the row wrote in stretches of one line, and what it deleted again.
    const items: { line: Y.Item | null | undefined; text: string }[][] = [];
    const own = new Set<string>();
    for (const item of this.replayedStructs) {
      if (!(item instanceof Y.Item) || !holdsText(item)) continue;
      const stretches: (typeof items)[number] = [];
      let again = "";
      for (let offset = 0; offset < item.length; offset++) {
        const id = Y.createID(item.id.client, item.id.clock + offset);
        const says = item.content instanceof Y.ContentString ? item.content.str[offset]! : `\0${kindOf(item)}`;
        const line = copiedFrom.get(id.client)?.get(id.clock);
        const last = stretches[stretches.length - 1];
        if (last && last.line === line) last.text += says;
        else stretches.push({ line, text: says });
        if (Y.isDeleted(ds, id)) again += says;
      }
      if (again) own.add(again);
      items.push(stretches);
    }
    const doubtful = new Set<Y.Item | null>();
    const ownText = [...own].join("\0\0");
    let unknown = false;
    for (const stretches of items) {
      const known = ({ line, text }: (typeof stretches)[number]) => (line !== undefined && !left.get(line)) || own.has(text) || ownText.includes(text);
      if (stretches.every(known)) continue;
      unknown = true;
      for (const { line, text } of stretches) if (line !== undefined && !own.has(text)) doubtful.add(line);
    }
    return (source) => {
      const line = paragraphOf(source);
      return !left.get(line) && !doubtful.has(line) && (left.has(line) || !unknown);
    };
  }

  /** Notes the lines a replayed row put back, as `writeLines` did; the row can hold the move that removed them as well, as the app stores neighbouring rows as one. */
  private noteLinesAgain(transaction: Y.Transaction, ds: DeleteSet) {
    const lines = new Map<string, { line: { node: Y.ID; line: Y.ID; cause: End }; pairs: Pair[]; copies: Y.Item[] }>();
    for (let k = this.moves.length; k-- && !this.existed(transaction, this.moves[k]!.pairs[0]!.copy); ) {
      for (const pair of this.moves[k]!.pairs) {
        const [source, copy] = [itemAt(this.doc, pair.source)?.item, itemAt(this.doc, pair.copy)?.item];
        const back = source && copy && this.lineOf(transaction, ds, source, copy);
        const cause = back && this.deletedBy.get(keyOf(back.node.client, back.node.clock));
        if (!cause) continue;
        const key = keyOf(back.line.client, back.line.clock);
        const found = lines.get(key) ?? { line: { ...back, cause }, pairs: [], copies: [] };
        lines.set(key, found);
        found.pairs.push(pair);
        if (found.copies[found.copies.length - 1] !== copy) found.copies.push(copy);
      }
    }
    if (!lines.size) return;
    // Enter in a line, and its first part joined up, look the same in one row: but nothing that line says went before.
    let went = "";
    const kinds = new Set<string | undefined>();
    for (const list of this.goneStructs()) {
      for (const { item, offset } of list) {
        if (Y.isDeleted(ds, Y.createID(item.id.client, item.id.clock + offset))) continue;
        if (item.content instanceof Y.ContentString) went += item.content.str[offset]!;
        else kinds.add(kindOf(item));
      }
    }
    for (const { line, pairs, copies } of lines.values()) {
      const texts = copies.filter(({ content }) => content instanceof Y.ContentString);
      const sure = texts.length ? texts.some(({ content }) => went.includes((content as Y.ContentString).str)) : copies.some((copy) => kinds.has(kindOf(copy)));
      if (!sure && !pairs.some((pair) => pair.line)) continue;
      for (const pair of pairs) pair.line = true;
      this.linesAgain.push(line);
    }
  }

  /** The line a replayed row put back that holds a copy it wrote, with the node it stands for (`standsFor`), if the copy's source was in that node. */
  private lineOf(transaction: Y.Transaction, ds: DeleteSet, source: Y.Item, copy: Y.Item): { node: Y.ID; line: Y.ID } | undefined {
    const line = this.writtenNode(transaction, copy);
    const node = this.standsFor(line, ds);
    for (let holder = node ? source : null; holder; holder = parentItem(holder)) if (Y.compareIDs(holder.id, node!)) return { node: node!, line: line.id };
    return undefined;
  }

  /**
   * The node a line stands for that a replayed row put back: `writeLines` writes it right after that node, which the row
   * lists as deleted. An edit writes beside what shows, which the same row can have deleted since.
   */
  private standsFor(line: Y.Item, ds: DeleteSet): Y.ID | undefined {
    return line.origin && childrenOf(line) && Y.isDeleted(ds, line.origin) ? line.origin : undefined;
  }

  /** The outermost node a transaction wrote around an item it wrote, or the item. */
  private writtenNode(transaction: Y.Transaction, item: Y.Item): Y.Item {
    let node = item;
    for (let holder = parentItem(item); holder && !this.existed(transaction, holder.id); holder = parentItem(holder)) node = holder;
    return node;
  }

  /**
   * A replayed row that lists units the server has collected: the document holds nothing of them to compare, so what
   * the row wrote without a known source may be a copy of them (`unsure`). A row that lists units an earlier row listed
   * already put their line back (`putBack`), as nothing else lists what is deleted. While the server does not hold that
   * earlier row, another replica deleted or moved the line since, so the copies settle. Each has one source: where as
   * many copies have none known as such units are listed, they are theirs. A row that put one line back lists units new
   * to the replay only as what other replicas wrote into that line; in one with several they can be a line whose move
   * was sent, and do not count. A node counts only where nothing in its line has a known source: one paragraph is like
   * another. Stored as one row with the move, the repair is known from what that row wrote (`wentToo`). Which of that
   * are the person's own letters nothing tells: all of it stands for the node the line was written for, and goes with it.
   */
  private noteCollected(transaction: Y.Transaction, ds: DeleteSet, end: End | undefined) {
    const again: Y.ID[] = [];
    const fresh: Y.ID[] = [];
    let [found, mine, cause] = [false, false, undefined as End | undefined];
    for (const [client, ranges] of rangesOf(ds)) {
      for (const { clock, len } of ranges) {
        mine ||= this.unheld(client, clock + len - 1);
        for (let at = clock, next; at < clock + len; at = next) {
          const struct = structAt(this.doc, client, at);
          next = struct ? Math.min(struct.id.clock + struct.length, clock + len) : clock + len;
          if (!struct || (struct instanceof Y.Item && !(struct.content instanceof Y.ContentDeleted))) continue;
          found = true;
          for (; at < next && this.collected.size < MAX_PAIRS; at++) {
            const first = this.collected.get(keyOf(client, at));
            if (!first && end) this.collected.set(keyOf(client, at), end);
            if (first && this.holdsEnd(first)) continue;
            cause ??= first;
            (first ? again : fresh).push(Y.createID(client, at));
          }
        }
      }
    }
    if (!found) return;
    const [sourced, strays] = [new IdSet(), new IdSet()];
    for (let k = this.moves.length; k-- && !this.existed(transaction, this.moves[k]!.pairs[0]!.copy); )
      for (const { source, copy } of this.moves[k]!.pairs) (this.doubtful.has(source) ? strays : sourced).add(copy.client, copy.clock, 1);
    const lines = new Map<Y.Item, Unit[]>();
    for (const item of insertedItems(this.doc, transaction)) {
      if (item.deleted || kindOf(item) === undefined) continue;
      const line = this.writtenNode(transaction, item);
      const units = lines.get(line) ?? [];
      lines.set(line, units);
      for (let offset = 0; offset < item.length; offset++) units.push({ item, offset });
    }
    /** What a line holds that is not from one of the sources given: its nodes too where none of it is. */
    const without = (units: readonly Unit[], ...sources: IdSet[]): readonly Unit[] => {
      const copies = units.filter((unit) => childrenOf(unit.item) || !sources.some((from) => from.has(unitId(unit))));
      return copies.length === units.length ? copies : copies.filter(({ item }) => !childrenOf(item));
    };
    const written = [...lines].map(([line, units]): WrittenLine => ({ line, copies: without(units, sourced, strays), units }));
    const went = this.wentToo(
      ds,
      written.map(({ line, units }) => ({ line, copies: without(units, sourced), units })),
    );
    const rest = written.filter(({ line, copies }) => copies.length && !went.some((one) => one.line === line));
    const listed = !went.length && rest.length === 1 ? [...again, ...fresh] : again;
    for (const line of went) this.pairAgain([line], () => line.line.origin!, end);
    const each = rest.reduce((sum, { copies }) => sum + copies.length, 0) === listed.length;
    this.pairAgain(rest, (index) => listed[index]!, !mine && each ? cause : undefined);
  }

  /** Gives what a replayed row wrote into some lines its sources, which the server has collected; without a `cause` nothing is sure of them. */
  private pairAgain(lines: readonly WrittenLine[], sourceOf: (index: number) => Y.ID, cause: End | undefined) {
    const copies = lines.flatMap((line) => line.copies).map(unitId);
    if (!copies.length) return;
    if (!cause) {
      for (const { client, clock } of copies) this.unsure.add(client, clock, 1);
      return;
    }
    this.changes++;
    this.addMoves(copies.map((copy, index): Pair => ({ source: sourceOf(index), copy, settles: false, cause, line: true })));
    for (const { line } of lines) this.linesAgain.push({ node: sourceOf(0), line: line.id, cause });
  }

  /**
   * The lines of a replayed row whose text it had written before, into a node that is gone already, without a known
   * source there either: a move and the repair that put its line back, stored as one row. A line the person moved on or
   * wrote is none: what the row deletes itself does not count, and an Enter writes its line before a join moves the rest.
   */
  private wentToo(ds: DeleteSet, lines: readonly WrittenLine[]): WrittenLine[] {
    const known = new IdSet();
    for (const { copy } of this.goneMoves) known.add(copy.client, copy.clock, 1);
    // Without the nodes that hold it: a join takes the text into another line's text node.
    const held = ({ item }: Unit) => holdsText(item);
    const went: Unit[] = [];
    for (const list of this.goneStructs()) {
      for (const unit of list) {
        const id = unitId(unit);
        if (held(unit) && !known.has(id) && !Y.isDeleted(ds, id)) went.push(unit);
      }
    }
    const standIns = went.length ? standInsFor(went, ...lines.map(({ copies }) => copies)) : undefined;
    if (!standIns) return [];
    const text = (units: readonly Unit[]) => units.map(({ item, offset }) => keysOf(item, standIns)![offset]).join("");
    let left = text(went);
    return lines.filter(({ line, copies, units }) => {
      if (copies.length < units.length || !this.standsFor(line, ds)) return false;
      // In pieces, where the person deleted some of it since.
      let [rest, end] = ["", 0];
      for (const piece of successive(copies.filter(held))) {
        const own = text(piece);
        const at = left.indexOf(own, end);
        if (at < 0) return false;
        // Each once: of two lines with the same text, one may be a line whose move was sent.
        rest += left.slice(end, at) + "\0".repeat(own.length);
        end = at + own.length;
      }
      const last = went[end - 1]?.item.id;
      if (!last || last.client !== line.id.client || last.clock > line.id.clock) return false;
      left = rest + left.slice(end);
      return true;
    });
  }

  /**
   * Whether the paragraph around a text node holds nothing the server holds: it is new, or every unit shown in it is
   * own typing the server does not hold.
   */
  private heldNothing(text: Y.XmlText): boolean {
    const paragraph = text._item?.parent;
    if (!(paragraph instanceof Y.XmlElement)) return false;
    for (let node = paragraph._start; node; node = node.right) {
      if (node.deleted || !node.countable) continue;
      if (!(node.content instanceof Y.ContentType) || !(node.content.type instanceof Y.XmlText)) return false;
      for (let item = node.content.type._start; item; item = item.right) if (!item.deleted && item.countable && !this.unheld(item.id.client, item.id.clock)) return false;
    }
    return true;
  }

  /**
   * Notes what an undo or redo wrote again: it brings content back as new items, and Yjs notes on each unit brought back
   * the unit that replaced it (`redone`), for the stack item it applied (`currStackItem`, set while it applies one).
   * Where it deleted a copy an own move made of that unit (undoing a join or an Enter), it moved the copy back: an own
   * move, settled like any other. What else it wrote again (undoing a deletion) keeps the unit it replaced.
   */
  private noteRewritten(transaction: Y.Transaction, history: Y.UndoManager) {
    const applied = history.currStackItem;
    if (!applied) return;
    const pairs: Pair[] = [];
    let units = 0;
    for (const [client, ranges] of rangesOf(applied.deletions)) {
      for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
        const redone = item.redone;
        if (!redone || !item.countable || !this.own.has(redone.client) || redone.clock < (transaction.beforeState.get(redone.client) ?? 0)) continue;
        for (let offset = from; offset < to; offset++) {
          const original = Y.createID(client, item.id.clock + offset);
          const again = Y.createID(redone.client, redone.clock + offset);
          const taken = this.takenCopy(original, transaction, transaction.deleteSet);
          if (taken) pairs.push({ source: taken, copy: again, settles: true });
          else this.rewrittenFrom.add(again, original);
        }
        units += to - from;
        if (units > MAX_UNITS) break;
      }
      if (units > MAX_UNITS) break;
    }
    if (!pairs.length) return;
    for (const { source, copy } of pairs) this.ownIndex.add(source, copy);
    this.changes++;
    this.addMoves(pairs);
  }

  /**
   * Whether a unit is what an undo or redo wrote again of a unit the server holds, not moving it back (`noteRewritten`):
   * held text, which never follows.
   */
  private rewritesHeld(id: Y.ID): boolean {
    let current: Y.ID | undefined = id;
    for (let step = 0; step < MAX_CHAIN; step++) {
      current = this.rewrittenFrom.get(current.client, current.clock);
      if (!current) return false;
      if (!this.unheld(current.client, current.clock)) return true;
    }
    return false;
  }

  private otherTransaction(transaction: Y.Transaction) {
    const ds = transaction.deleteSet;
    let nodes = false;
    for (const [client, ranges] of rangesOf(ds)) {
      const before = transaction.beforeState.get(client) ?? 0;
      const held = this.own.has(client) ? (this.held.get(client) ?? 0) : Infinity;
      for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
        if (item.id.clock + from >= before) continue;
        if (item.content instanceof Y.ContentType) nodes = true;
        // Own items the server does not hold, deleted with a node around them: candidates to follow that node's copy.
        // Own items it holds were there for the other replica to see: delete wins.
        if (held !== Infinity && item.parent instanceof Y.AbstractType && under(item.parent, (holder) => holder.deleted)) {
          const start = Math.max(item.id.clock + from, held);
          const end = item.id.clock + to;
          if (start >= end) continue;
          this.candidates.add(client, start, end - start);
          this.goneWith.add(client, start, end - start);
          if (item.parent instanceof Y.XmlText) {
            const taken = this.textTakenBy.get(item.parent) ?? [];
            if (!taken.includes(ds)) this.textTakenBy.set(item.parent, [...taken, ds]);
          }
          if (item.content instanceof Y.ContentType) this.takenBy.set(keyOf(client, item.id.clock), (id, unit) => !unit.deleted || Y.isDeleted(ds, id));
        }
      }
    }
    if (nodes) {
      // A node deleted holding text the other replica could have had (its own, or own text the server held) is deleted
      // with that text: what this transaction deletes with it, and what this replica deleted before but the server
      // still had at the last read.
      const budget = { left: MAX_UNITS };
      for (const [client, ranges] of rangesOf(ds)) {
        for (const { item } of itemsIn(this.doc, client, ranges)) {
          if (!(item.content instanceof Y.ContentType) || !this.existed(transaction, item.id) || this.deletedWithText.has(item.id)) continue;
          if (!this.heldDeletedText(item, budget)) continue;
          this.deletedWithText.add(item.id.client, item.id.clock, 1);
          const paragraph = item.parent instanceof Y.XmlElement ? item.parent._item : null;
          if (paragraph && Y.isDeleted(ds, paragraph.id)) this.deletedWithText.add(paragraph.id.client, paragraph.id.clock, 1);
        }
      }
      const deleted = this.deletedUnits(transaction, ds, true);
      // Text another replica typed and moved before this replica read either is not among them: the server collects
      // deleted content, so it arrives without its text, and the copy matches only what was there before.
      if (deleted) this.inferMoves(transaction, deleted, this.otherIndex, false);
    }
    // Another replica's new content that arrived inside a node an own move or undo deleted.
    if (!this.moves.length && this.ownDeletedTexts.empty) return;
    for (const item of insertedItems(this.doc, transaction)) {
      if (item.deleted && !this.own.has(item.id.client) && item.parent instanceof Y.AbstractType && under(item.parent, (holder) => holder.deleted)) {
        this.candidates.add(item.id.client, item.id.clock, item.length);
      }
    }
  }

  /**
   * The live final copy of a unit, following moves of copies (an undo that moves a copy back is one, `noteRewritten`);
   * undefined when there is none.
   */
  private finalCopy(id: Y.ID): Unit | undefined {
    let current = id;
    for (let step = 0; step < MAX_CHAIN; step++) {
      const next = this.ownIndex.get(current.client, current.clock) ?? this.otherIndex.get(current.client, current.clock);
      if (!next) return undefined;
      const unit = itemAt(this.doc, next);
      if (unit && !unit.item.deleted) return unit;
      current = next;
    }
    return undefined;
  }

  /** The nearest unit before the piece, or after it, in its item and the items beside it, whose final copy is live. */
  private copyAround(piece: Piece): Anchor | undefined {
    const look = (item: Y.Item, offset: number) => this.finalCopy(Y.createID(item.id.client, item.id.clock + offset));
    for (let offset = piece.from - 1; offset >= 0; offset--) {
      const copy = look(piece.item, offset);
      if (copy) return { id: unitId(copy), after: true };
    }
    for (let left: Y.Item | null = piece.item.left; left; left = left.left) {
      if (!left.countable) continue;
      for (let offset = left.length - 1; offset >= 0; offset--) {
        const copy = look(left, offset);
        if (copy) return { id: unitId(copy), after: true };
      }
    }
    for (let offset = piece.to; offset < piece.item.length; offset++) {
      const copy = look(piece.item, offset);
      if (copy) return { id: unitId(copy), after: false };
    }
    for (let right: Y.Item | null = piece.item.right; right; right = right.right) {
      if (!right.countable) continue;
      for (let offset = 0; offset < right.length; offset++) {
        const copy = look(right, offset);
        if (copy) return { id: unitId(copy), after: false };
      }
    }
    return undefined;
  }

  /**
   * Text in a text node of its own beside others in one paragraph (both devices typed into it while it was empty):
   * the nearest unit of the text nodes before it (from their end), or after it, whose final copy is live.
   */
  private copyBeside(holder: Y.Item): Anchor | undefined {
    const look = (item: Y.Item, offset: number) => this.finalCopy(Y.createID(item.id.client, item.id.clock + offset));
    const unitsOf = (node: Y.Item | null) => (node?.content instanceof Y.ContentType && node.content.type instanceof Y.XmlText ? node.content.type._start : null);
    for (let node = holder.left; node; node = node.left) {
      let last: Y.Item | null = unitsOf(node);
      while (last?.right) last = last.right;
      for (let item = last; item; item = item.left) {
        if (!item.countable) continue;
        for (let offset = item.length - 1; offset >= 0; offset--) {
          const copy = look(item, offset);
          if (copy) return { id: unitId(copy), after: true };
        }
      }
    }
    for (let node = holder.right; node; node = node.right) {
      for (let item = unitsOf(node); item; item = item.right) {
        if (!item.countable) continue;
        for (let offset = 0; offset < item.length; offset++) {
          const copy = look(item, offset);
          if (copy) return { id: unitId(copy), after: false };
        }
      }
    }
    return undefined;
  }

  /** The end of the nearest live text node before a removed one in its paragraph, the start of the nearest after, or the node made again. */
  private besideText(holder: Y.Item): Anchor {
    const isText = (node: Y.Item) => !node.deleted && node.content instanceof Y.ContentType && node.content.type instanceof Y.XmlText;
    for (let node = holder.left; node; node = node.left) if (isText(node)) return { id: node.id, after: true };
    for (let node = holder.right; node; node = node.right) if (isText(node)) return { id: node.id, after: false };
    return { id: holder.id, after: false, node: holder };
  }

  /**
   * Where own content another replica's deletion took goes, or undefined: delete wins. It follows only a copy covering
   * most of the node that held text the other replica could have had, and nothing else is looked at first:
   * - text in a text node that held such text: the nearest unit of that node with a live copy;
   * - text in a text node that held none, in a paragraph still shown (y-prosemirror merged away a node it showed
   *   empty): the nearest live text node;
   * - the same in a paragraph removed holding such text: the nearest unit of the paragraph's other text nodes with a
   *   live copy; in one removed holding none (Backspace in a paragraph empty there): the paragraph is made again;
   * - an own element node (a paragraph typed into a list item): beside the nearest node of its parent with a live copy.
   * A text node of its own is never copied as a node: its text follows as text.
   */
  private followAnchor(piece: Piece): Anchor | undefined {
    const parent = piece.item.parent;
    if (parent instanceof Y.XmlText) {
      const holder = parent._item;
      if (!holder?.deleted) return undefined;
      if (this.deletedWithText.has(holder.id)) return this.copyAround(piece);
      const paragraph = holder.parent instanceof Y.XmlElement ? holder.parent._item : null;
      if (!paragraph) return undefined;
      if (!paragraph.deleted) return this.besideText(holder);
      if (this.deletedWithText.has(paragraph.id)) return this.copyBeside(holder);
      const outer = paragraph.parent;
      if (!(outer instanceof Y.XmlFragment || outer instanceof Y.XmlElement) || (outer instanceof Y.XmlElement && outer._item?.deleted)) return undefined;
      return { id: paragraph.id, after: false, node: paragraph };
    }
    const content = piece.item.content;
    if (!(content instanceof Y.ContentType) || !(content.type instanceof Y.XmlElement)) return undefined;
    return this.copyAround(piece);
  }

  /**
   * Where another replica's content inside a node an own move or undo removed goes: beside the nearest unit with a
   * live copy, in its node or a text node beside it; at the nearest live text node when an own undo removed its text
   * node; in its paragraph made again when another replica moved text into a paragraph an own move removed (an own undo
   * of Enter and another replica's Backspace across the same two paragraphs; a piece with no moved text, typing only,
   * stays deleted); or nowhere: delete wins.
   */
  private rescueAnchor(piece: Piece, server: Y.Snapshot): Anchor | undefined {
    const around = this.copyAround(piece);
    if (around) return around;
    const holder = piece.item.parent instanceof Y.XmlText ? piece.item.parent._item : null;
    if (!holder) return undefined;
    const beside = this.copyBeside(holder);
    if (beside) return beside;
    const paragraph = holder.parent instanceof Y.XmlElement ? holder.parent._item : null;
    if (holder.deleted && paragraph && !paragraph.deleted && this.ownDeletedTexts.has(holder.id)) return this.besideText(holder);
    const outer = paragraph?.parent;
    if (
      !paragraph?.deleted ||
      !(outer instanceof Y.XmlFragment || outer instanceof Y.XmlElement) ||
      (outer instanceof Y.XmlElement && outer._item?.deleted) ||
      !this.deletedBy.has(keyOf(paragraph.id.client, paragraph.id.clock))
    )
      return undefined;
    let moved = false;
    for (let offset = piece.from; offset < piece.to; offset++) {
      const id = Y.createID(piece.item.id.client, piece.item.id.clock + offset);
      if (!visibleIn(server, id)) return undefined;
      moved ||= this.otherCopies.has(id);
    }
    return moved ? { id: paragraph.id, after: false, node: paragraph } : undefined;
  }

  /** Whether a known move, own or another replica's, copied the unit: that copy carries it. */
  private isSource(id: Y.ID) {
    return !!this.ownIndex.get(id.client, id.clock) || !!this.otherIndex.get(id.client, id.clock);
  }

  /**
   * Repairs against `server`, the server's known state, in transactions in `DOCUMENT_REPAIR_ORIGIN`, each within a
   * journal row (`MAX_REPAIR_BYTES`). Returns whether it wrote anything.
   *
   * `moment` is the newest state of the server this replica knows, held at one moment, its vector and its deletions
   * together, as a read's reply or a downloaded body has them; `server` includes it. Only its deletions take an own copy
   * or a line put back away: the server deleted the source and did not hold the own move that deletes it too, so another
   * replica deleted it. What a build knows is no such state: a stored read keeps the server's deletions and not its
   * vector, so an own move the server took without this replica hearing back looks like another replica's deletion, and
   * the only copy of the text would go, for everyone. With `null` nothing goes; the next read decides it, and it needs
   * the text of other replicas that no line shows here (`candidates`): without it, it takes the copy that is left.
   *
   * `settle: false` decides the same, with the copies that stay for good noted (`unseenCopies`, `keptCopies`), and deletes
   * none of this replica's copies of text the server deleted meanwhile that another replica's text stands for, nor a line
   * put back that another replica deleted: for a caller that could not send such a copy back should the server lose that
   * text. A copy this repair wrote again itself goes (`writtenAgain`).
   */
  repair(server: Y.Snapshot, moment: Y.Snapshot | null = server, { settle = true }: { settle?: boolean } = {}): boolean {
    const [deletes, vector] = [this.serverDeletes, this.serverVector ?? this.openedVector];
    this.serverHolds(server.sv, server.ds);
    this.collected.clear();
    const copies = moment ? this.settledCopies(server, moment) : [];
    this.keepUnseen(copies, server, deletes, vector);
    const settled = copies.flatMap(({ copy }) => (this.unseenCopies.has(copy) ? [] : [copy]));
    let settles = this.planSettles(settled);
    // A copy whose text the server may show only hidden here settles once a rescue shows that text (`keptCopies`).
    const hidden = settles.length && !this.candidates.empty ? this.hiddenCopies(settles, server, copies) : new Map<string, Y.ID[]>();
    const unsure = hidden.size ? settles.filter((copy) => hidden.has(keyOf(copy.client, copy.clock))) : [];
    if (unsure.length) settles = settles.filter((copy) => !hidden.has(keyOf(copy.client, copy.clock)));
    if (!settle) settles = [];
    let wrote = false;
    let transactions = 0;
    let left = new IdSet();
    // A piece whose anchor is copied by a rescue of this repair (typing beside another replica's in a paragraph that
    // replica moved into one the iPad moved) finds it in the next round. A transaction that left rescues out to stay
    // within a row is no round: the rest follows in the next transaction, before the move can reach the server.
    for (let round = 0; round < REPAIR_ROUNDS && transactions < MAX_REPAIR_TRANSACTIONS; transactions++) {
      const planned = this.planRescues(server, settled);
      // A paragraph about to be made again for what another replica moved into it, whose own text is to be put back too:
      // written whole, in a transaction and no round.
      if (this.writeWhole(planned.rescues, server)) {
        wrote = true;
        continue;
      }
      const { rescues, oversized, deferred } = withinRow(planned.rescues);
      if (!deferred) round++;
      const unanchored = planned.unanchored;
      if (!oversized.empty) this.candidates.remove((client, clock) => oversized.has(Y.createID(client, clock)));
      if (!rescues.length) {
        if (moment && !unanchored.empty) this.candidates.remove((client, clock) => unanchored.has(Y.createID(client, clock)));
        left = unanchored;
        if (!settles.length) break;
      }
      this.doc.transact((transaction) => {
        for (const rescue of rescues) wrote = this.write(transaction, rescue) || wrote;
        noteGone(transaction, settles, copies);
        for (const { client, clock } of settles) this.letGo.add(client, clock, 1);
        wrote = deleteUnits(this.doc, settles) || wrote;
      }, DOCUMENT_REPAIR_ORIGIN);
      settles = [];
      if (!rescues.length) break;
    }
    wrote = this.dropLines(settle ? moment : null) || wrote;
    const lines = this.putBack(server, left, MAX_REPAIR_TRANSACTIONS - transactions);
    transactions += lines;
    if (unsure.length) {
      // Its text shown through a rescue or a line put back, or a tie of which one was: it settles, as it did before this check.
      const shown: Y.ID[] = [];
      const rescued = new Map<readonly Y.ID[], boolean>();
      for (const copy of unsure) {
        const found = hidden.get(keyOf(copy.client, copy.clock))!;
        if (!rescued.has(found)) rescued.set(found, found.some((id) => !!this.finalCopy(id)));
        if (rescued.get(found)) shown.push(copy);
        else this.keptCopies.add(copy.client, copy.clock, 1);
      }
      const going = settle ? shown : this.writtenAgain(shown, hidden);
      if (going.length && transactions < MAX_REPAIR_TRANSACTIONS)
        this.doc.transact((transaction) => {
          noteGone(transaction, going, copies);
          for (const { client, clock } of going) this.letGo.add(client, clock, 1);
          wrote = deleteUnits(this.doc, going) || wrote;
        }, DOCUMENT_REPAIR_ORIGIN);
    }
    return wrote || lines > 0;
  }

  /**
   * Puts a line back that only this replica removed, with a move not sent yet that took its text into another line (a
   * join), when another replica deleted that other line. The server still shows the line, and the person joined it, not
   * deleted it; once the move reaches the server, it shows nowhere. Known from the units, after a relaunch from the rows
   * that moved them, as every own move is (`noteGoneMoves`, and `wentToo` for a line put back already):
   * - an own transaction deleted the paragraph, the server does not hold that transaction and still shows the paragraph;
   * - the copy the move made of it went with a node another replica deleted, while the server did not hold it
   *   (`goneWith`): nobody else has seen it, so nobody deleted it;
   * - none of the paragraph is shown through any move. Where some of it followed the other replica's text, or the person
   *   moved it on, nothing is written: the rest beside it would be the line twice. Nor where fewer than `MIN_PARTIAL`
   *   characters are left of a longer one.
   * It shows what the server shows of it, without what the person deleted, here or in the copy. A list item or quote
   * that held only the paragraph is put back with it. `arrived` are units of other replicas that found no anchor: what
   * they wrote into the paragraph since.
   */
  private putBack(server: Y.Snapshot, arrived: IdSet, transactions: number): number {
    const gone = this.goneWith;
    if (gone.empty) return 0;
    const lastCopy = this.lastCopies();
    this.goneWith = new IdSet();
    const lines = new Map<Y.Item, Line>();
    const seen = new Set<Y.Item>();
    let last: Y.Item | undefined;
    for (const { pairs } of [...this.moves, { pairs: this.goneMoves }]) {
      for (const { source } of pairs) {
        if (last && source.client === last.id.client && source.clock >= last.id.clock && source.clock < last.id.clock + last.length) continue;
        last = itemAt(this.doc, source)?.item;
        const paragraph = last && paragraphOf(last);
        if (!paragraph || seen.has(paragraph)) continue;
        seen.add(paragraph);
        const line = this.goneLine(paragraph, server, lastCopy, gone, (id) => arrived.has(id));
        if (line) lines.set(line.node, line);
      }
    }
    const queue = [...lines.values()];
    let wrote = 0;
    for (; queue.length && wrote < transactions; wrote++) {
      let [count, bytes] = [0, 0];
      while (count < queue.length && (bytes += queue[count]!.bytes) <= MAX_REPAIR_BYTES) count++;
      this.writeLines(queue.splice(0, count), server, lastCopy);
    }
    return wrote;
  }

  /**
   * Puts back, before the end of a repair, the first line a planned rescue would make again for what another replica
   * moved into it; whether there was one. Only where that replica moved nothing out of the node the line's copies went
   * with: else they follow what it moved, as they do without this. Nothing else in that node has a place then, and it
   * goes with it.
   */
  private writeWhole(rescues: readonly Rescue[], server: Y.Snapshot): boolean {
    if (this.goneWith.empty || !rescues.some(({ anchor }) => anchor.node)) return false;
    const lastCopy = this.lastCopies();
    const arrived = (id: Y.ID) => this.candidates.has(id);
    const moved = ({ client, clock }: Y.ID) => !!this.otherIndex.get(client, clock);
    for (const { anchor } of rescues) {
      // A text node made again in a paragraph that still shows (`besideText`) is no line.
      if (!anchor.node || (anchor.node.content as Y.ContentType).type instanceof Y.XmlText) continue;
      const line = this.goneLine(anchor.node, server, lastCopy, this.goneWith, arrived);
      if (!line) continue;
      const paragraphAt = (id: Y.ID) => {
        const unit = itemAt(this.doc, id);
        return unit ? paragraphOf(unit.item) : null;
      };
      const went = new Set<Y.Item>();
      for (const end of line.ends) {
        const paragraph = paragraphAt(end);
        if (paragraph) went.add(paragraph);
      }
      if ([...went].some((paragraph) => unitsUnder(paragraph).some(moved))) continue;
      this.writeLines([line], server, lastCopy);
      this.candidates.remove((client, clock) => this.own.has(client) && went.has(paragraphAt(Y.createID(client, clock))!));
      return true;
    }
    return false;
  }

  /** The line around a paragraph if it is to be put back (`putBack`); one no row could hold is not. */
  private goneLine(paragraph: Y.Item, server: Y.Snapshot, lastCopy: (id: Y.ID) => Y.ID, gone: IdSet, arrived: (id: Y.ID) => boolean): Line | undefined {
    const causeOf = (node: Y.Item) => {
      const cause = this.deletedBy.get(keyOf(node.id.client, node.id.clock));
      return !node.redone && visibleIn(server, node.id) && cause && !this.holdsEnd(cause) ? cause : undefined;
    };
    if (!causeOf(paragraph)) return undefined;
    const shown = new IdSet();
    const ends: Y.ID[] = [];
    let [bytes, visible, went] = [0, 0, false];
    const attributes = (node: Y.Item) => 64 + JSON.stringify(attributesOn((node.content as Y.ContentType).type as Y.XmlElement, server)).length;
    /** Takes what is to be shown of an item; false when some of it shows already. */
    const take = (item: Y.Item): boolean => {
      for (let offset = 0; offset < item.length; offset++) {
        const id = Y.createID(item.id.client, item.id.clock + offset);
        if (Y.isDeleted(server.ds, id)) continue;
        visible++;
        const end = lastCopy(id);
        if (end !== id && itemAt(this.doc, end)?.item.deleted === false) return false;
        if (this.doubtful.has(id)) continue;
        const here = gone.has(end);
        if (!here && !arrived(id)) continue;
        // An own copy the server does not hold stands for its source, which has a line of its own.
        if (this.unheld(id.client, id.clock) && (this.copiedFrom(id) || this.unsure.has(id))) continue;
        went ||= here;
        ends.push(end);
        shown.add(id.client, id.clock, 1);
        bytes += 4;
      }
      return true;
    };
    for (let child = childrenOf(paragraph); child; child = child.right) {
      const text = child.content instanceof Y.ContentType && child.content.type instanceof Y.XmlText;
      if (!text && childrenOf(child)) return undefined;
      const before = bytes;
      if (!text) {
        if (child.countable && !take(child)) return undefined;
        if (bytes > before) bytes += attributes(child);
        continue;
      }
      let formats = 64;
      for (let item = childrenOf(child); item; item = item.right) {
        if (item.content instanceof Y.ContentFormat) formats += visibleIn(server, item.id) ? 64 + JSON.stringify(item.content.value).length : 0;
        else if (item.countable && !take(item)) return undefined;
      }
      if (bytes === before) continue;
      shown.add(child.id.client, child.id.clock, 1);
      bytes += formats;
    }
    // A few letters of a line can be left where the person took the rest of it on: an edit keeps what two lines share.
    // What others wrote into it is no reason alone: its own text can be gone because the person deleted it.
    if (!went || ends.length < Math.min(visible, MIN_PARTIAL)) return undefined;
    // Up to the outermost node that went with it, each holding nothing else the server shows.
    let node = paragraph;
    for (;;) {
      const outer = node.parent as Y.XmlFragment;
      bytes += attributes(node);
      if (this.deletedAgain.has(node.id)) return undefined;
      // A toggle that still shows has its title and its box: with a second one a browser deletes it.
      if (!outer._item?.deleted) {
        return bytes <= MAX_REPAIR_BYTES && !isToggle(outer) ? { node, outer, shown, ends, bytes, cause: causeOf(node)! } : undefined;
      }
      for (let child = outer._start; child; child = child.right) if (child !== node && visibleIn(server, child.id)) return undefined;
      if (!causeOf(outer._item)) return undefined;
      shown.add(node.id.client, node.id.clock, 1);
      node = outer._item;
    }
  }

  private writeLines(lines: readonly Line[], server: Y.Snapshot, lastCopy: (id: Y.ID) => Y.ID) {
    const written: { line: Line; id: Y.ID; copied: Y.ID[]; ends: Y.ID[] }[] = [];
    this.puttingBack = true;
    this.doc.transact((transaction) => {
      for (const line of lines) {
        const { node, outer, shown } = line;
        const copied: Y.ID[] = [];
        const shows = (id: Y.ID, { content }: Y.Item) => (content instanceof Y.ContentFormat ? visibleIn(server, id) : shown.has(id));
        const copy = cloneVisible(
          (node.content as Y.ContentType).type,
          shows,
          () => false,
          copied,
          (type) => attributesOn(type, server),
        );
        const id = Y.createID(this.doc.clientID, this.nextClock());
        // Right after the node it stands for, deleted as that is: two lines put back keep their order.
        outer.insertAfter(node as never, [copy as Y.XmlElement]);
        repairReport(transaction).copied.push({ from: id.clock, to: this.nextClock(), sources: [{ client: node.id.client, clock: node.id.clock }, ...copied] });
        // Listed as deleted, as `write` does: replayed, the repair shows the line was put back.
        for (const unit of [node.id, ...copied]) markCopied(transaction, unit, 1);
        written.push({ line, id, copied, ends: copied.map(lastCopy) });
      }
    }, DOCUMENT_REPAIR_ORIGIN);
    this.puttingBack = false;
    for (const { line, id, copied, ends } of written) {
      this.linesAgain.push({ node: line.node.id, line: id, cause: line.cause });
      // The copy that went leads on to the one that shows.
      const units = unitsUnder(itemAt(this.doc, id)!.item);
      copied.forEach((source, index) => ends[index] !== source && this.ownIndex.add(ends[index]!, units[index]!));
    }
  }

  /**
   * Takes away a line put back whose node another replica deleted or moved after all, before the move that removed it
   * reached the server: a settle takes its text, and what is left is an empty line, or the copy of a mention. Without a
   * `moment` (`repair`) only the lines whose move the server holds by now are forgotten.
   */
  private dropLines(moment: Y.Snapshot | null): boolean {
    let wrote = false;
    this.linesAgain = this.linesAgain.filter(({ node, line, cause }) => {
      const item = itemAt(this.doc, line)?.item;
      if (!item || item.deleted || this.holdsEnd(cause)) return false;
      if (!moment || !Y.isDeleted(moment.ds, node)) return true;
      const gone: SettledCopy[] = [];
      for (const copy of unitsUnder(item)) {
        const unit = itemAt(this.doc, copy)!.item;
        if (unit.deleted || (unit.content instanceof Y.ContentType && (unit.content.type instanceof Y.XmlText || childrenOf(unit)))) continue;
        const source = this.copiedFrom(copy);
        if (unit.content instanceof Y.ContentString || !source || visibleIn(moment, source)) return true;
        gone.push({ copy, source });
      }
      const outer = item.parent as Y.XmlFragment;
      this.doc.transact((transaction) => {
        repairReport(transaction).gone.push(...gone);
        outer.delete(liveIndex(outer, item), 1);
      }, DOCUMENT_REPAIR_ORIGIN);
      wrote = true;
      return false;
    });
    return wrote;
  }

  /**
   * Of `shown`, own copies whose text a rescue shows (`hidden`: the units it was found in, one list for each stretch),
   * those that go although the server can still lose the other replica's text: the rescue wrote the whole stretch again as
   * this replica's own text, in one go and into the text the copy is in. Written elsewhere it could go with that paragraph,
   * deleted by a replica that has not read it, and the copy would have been the last one. A stretch found in part, or
   * shorter than `MIN_PARTIAL`, stays too.
   */
  private writtenAgain(shown: readonly Y.ID[], hidden: ReadonlyMap<string, readonly Y.ID[]>): Y.ID[] {
    const stretches = new Map<readonly Y.ID[], Y.ID[]>();
    for (const copy of shown) {
      const found = hidden.get(keyOf(copy.client, copy.clock))!;
      const stretch = stretches.get(found);
      if (stretch) stretch.push(copy);
      else stretches.set(found, [copy]);
    }
    const besides = (id: Y.ID, copy: Y.ID) => {
      const unit = this.finalCopy(id);
      return !!unit && this.own.has(unit.item.id.client) && unit.item.parent === itemAt(this.doc, copy)!.item.parent;
    };
    // Written right after it. Formatting (bold) between the two has a clock of its own, and is no character.
    const follows = (id: Y.ID, { client, clock }: Y.ID) => {
      if (id.client !== client || id.clock <= clock) return false;
      for (let between = clock + 1; between < id.clock; between++) if (itemAt(this.doc, { client, clock: between })?.item.countable !== false) return false;
      return true;
    };
    return [...stretches].flatMap(([found, stretch]) => {
      const whole = found.length === stretch.length && found.every((id, index) => !index || follows(id, found[index - 1]!));
      return whole && found.length >= MIN_PARTIAL && found.every((id, index) => besides(id, stretch[index]!)) ? stretch : [];
    });
  }

  /**
   * Keeps, for good, the copies about to settle whose text may be shown nowhere else (`unseenCopies`). The server's
   * deletion of a source says that another replica moved the text or deleted it, not that its copy shows: written into
   * a node already gone on the server, that copy is collected at once, and a read says of it only that so many units of
   * that replica are gone. So once a unit of another replica arrived collected since the state the server was last known
   * to hold (`deletes`, `vector`; for a source deleted there already, since this replica opened), a copy settles only
   * where its source's character is seen in the text that arrived since and the server shows (`seenUnits`). With nothing
   * collected nothing is hidden, and nothing is compared.
   */
  private keepUnseen(copies: readonly SettledCopy[], server: Y.Snapshot, deletes: DeleteSet | undefined, vector: Map<number, number> | undefined) {
    const each = copies.flatMap(withAll);
    for (const recent of [true, false]) {
      const group = each.filter(({ source, line }) => !line && recent === !(deletes && Y.isDeleted(deletes, source)));
      if (!group.length) continue;
      const { collected, pieces } = this.arrivedSince(recent ? vector : this.openedVector);
      if (!collected) continue;
      const seen = this.seenSources(group, server, recent ? deletes : undefined, pieces);
      for (const { copy, source } of group) if (!seen.has(source)) this.unseenCopies.add(copy.client, copy.clock, 1);
    }
  }

  /**
   * What other replicas wrote past a state vector: the items, and whether any unit arrived collected. One of a client
   * counted as own counts too: a row that gave back what the server lost holds another replica's units (`own`).
   */
  private arrivedSince(vector: Map<number, number> | undefined): { collected: boolean; pieces: Piece[] } {
    const pieces: Piece[] = [];
    let collected = false;
    for (const [client, list] of this.doc.store.clients) {
      const structs = list as (Y.Item | Y.GC)[];
      const start = vector?.get(client) ?? 0;
      if (start >= Y.getState(this.doc.store, client)) continue;
      for (let index = Y.findIndexSS(structs as never, start); index < structs.length; index++) {
        const struct = structs[index]!;
        if (!(struct instanceof Y.Item)) collected = true;
        else if (!this.own.has(client)) pieces.push({ item: struct, from: Math.max(0, start - struct.id.clock), to: struct.length });
      }
    }
    return { collected, pieces };
  }

  /** The sources of some copies whose character is seen in the text of `pieces` that the server shows (`seenUnits`). */
  private seenSources(copies: readonly SettledCopy[], server: Y.Snapshot, deletes: DeleteSet | undefined, pieces: readonly Piece[]): IdSet {
    const sources = new IdSet();
    const parents = new Set<Y.AbstractType<unknown>>();
    for (const { source } of copies) {
      const parent = itemAt(this.doc, source)?.item.parent;
      if (parent instanceof Y.AbstractType) parents.add(parent);
    }
    // What the server deleted along with the sources, which reads as they did.
    const deleted: Unit[] = [];
    for (const parent of parents)
      for (let item = parent._start; item && deleted.length <= MAX_UNITS; item = item.right) {
        if (!item.countable) continue;
        for (let offset = 0; offset < item.length; offset++) {
          const id = Y.createID(item.id.client, item.id.clock + offset);
          if (Y.isDeleted(server.ds, id) && !(deletes && Y.isDeleted(deletes, id))) deleted.push({ item, offset });
        }
      }
    // What the server deleted elsewhere in the same window: text of it shown again stands for it, not for a source.
    const others: Unit[] = [];
    for (const [client, ranges] of rangesOf(server.ds))
      for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
        if (!(item.content instanceof Y.ContentString) || !(item.parent instanceof Y.AbstractType) || parents.has(item.parent)) continue;
        for (let offset = from; offset < to && others.length <= MAX_UNITS; offset++) {
          const id = Y.createID(client, item.id.clock + offset);
          if (!(deletes && Y.isDeleted(deletes, id))) others.push({ item, offset });
        }
      }
    const shown: Unit[] = [];
    for (const { item, from, to } of pieces) {
      if (!(item.content instanceof Y.ContentString)) continue;
      for (let offset = from; offset < to; offset++) if (visibleIn(server, Y.createID(item.id.client, item.id.clock + offset))) shown.push({ item, offset });
    }
    if (deleted.length + others.length + shown.length > MAX_UNITS) return sources;
    const arrived = new Set(pieces.map(({ item }) => item));
    const gone = (parent: Y.AbstractType<unknown>) => under(parent, (holder) => Y.isDeleted(server.ds, holder.id));
    const standIns = standInsFor(deleted, others, shown);
    if (!standIns) return sources;
    const elsewhere = runsOf(others, standIns, gone);
    const seen = seenUnits(
      [...elsewhere, ...runsOf(deleted, standIns, gone)],
      elsewhere,
      runsOf(shown, standIns, (parent) => under(parent, (holder) => arrived.has(holder))),
    );
    for (const { item, offset } of seen) sources.add(item.id.client, item.id.clock + offset, 1);
    return sources;
  }

  /**
   * For own copies about to settle, by key, the units that may be their text moved where this replica cannot show it:
   * another replica's text the server shows and this replica deleted with a node around it (a rescue candidate). Such a
   * unit holds the copy's character inside the longest stretch the copy's text shares with any such text, as the
   * server shows the one and this replica the other, one unit or more (`MIN_SEEN` or all of it for the copies of a line
   * put back, which went as a whole: a letter in common says nothing); units tied for the longest are all listed. A
   * stretch of copies is decided whole: when any of its units has such units, every unit of it lists those of all.
   * Past `MAX_WORK` units compared, every such unit with its character.
   */
  private hiddenCopies(copies: readonly Y.ID[], server: Y.Snapshot, settled: readonly SettledCopy[]): Map<string, Y.ID[]> {
    const hidden = new Map<string, Y.ID[]>();
    const lines = new IdSet();
    for (const { copy, line } of settled) if (line) lines.add(copy.client, copy.clock, 1);
    const parents = new Set<Y.AbstractType<unknown>>();
    for (const [client, ranges] of this.candidates.ranges()) {
      if (this.own.has(client)) continue;
      for (const { item } of itemsIn(this.doc, client, ranges))
        if (item.deleted && item.content instanceof Y.ContentString && item.parent instanceof Y.AbstractType) parents.add(item.parent);
    }
    if (!parents.size) return hidden;
    const hiddenUnit = (id: Y.ID, item: Y.Item) =>
      item.deleted && item.content instanceof Y.ContentString && !this.own.has(id.client) && this.candidates.has(id);
    const theirs = stretchesIn(parents, (id) => visibleIn(server, id), hiddenUnit);
    const settling = new IdSet();
    const ownParents = new Set<Y.AbstractType<unknown>>();
    for (const copy of copies) {
      settling.add(copy.client, copy.clock, 1);
      const parent = itemAt(this.doc, copy)?.item.parent;
      if (parent instanceof Y.AbstractType) ownParents.add(parent);
    }
    const ours = stretchesIn(ownParents, (_id, item) => !item.deleted, (id) => settling.has(id));
    const textOf = (stretch: readonly Y.ID[]) => stretch.map((id) => unitText(this.doc, id)!);
    const mineAll = ours.map(textOf);
    const shownAll = theirs.map(textOf);
    const size = (texts: string[][]) => texts.reduce((sum, text) => sum + text.length, 0);
    if (size(mineAll) * size(shownAll) > MAX_WORK) {
      // Too much to compare: every such unit with the copy's character may be its text.
      const byText = new Map<string, Y.ID[]>();
      shownAll.forEach((text, k) =>
        text.forEach((unit, place) => {
          const ids = byText.get(unit);
          if (ids) ids.push(theirs[k]![place]!);
          else byText.set(unit, [theirs[k]![place]!]);
        }),
      );
      mineAll.forEach((text, k) =>
        text.forEach((unit, index) => {
          const ids = byText.get(unit);
          if (ids) hidden.set(keyOf(ours[k]![index]!.client, ours[k]![index]!.clock), ids);
        }),
      );
      return hidden;
    }
    const longest = new Map<string, number>();
    ours.forEach((stretch, k) => {
      const mine = mineAll[k]!;
      const least = stretch.every((id) => lines.has(id)) ? Math.min(mine.length, MIN_SEEN) : 1;
      theirs.forEach((other, l) => {
        const shown = shownAll[l]!;
        // Each diagonal of the two stretches, in runs of equal units: every pair of units in a run shares its length.
        for (let offset = 1 - mine.length; offset < shown.length; offset++) {
          const first = Math.max(0, -offset);
          let start = first;
          for (let index = first; index <= mine.length && index + offset <= shown.length; index++) {
            if (index < mine.length && index + offset < shown.length && mine[index] === shown[index + offset]) continue;
            const length = index - start;
            if (length >= least) {
              for (let at = start; at < index; at++) {
                const key = keyOf(stretch[at]!.client, stretch[at]!.clock);
                const best = longest.get(key) ?? 0;
                if (length < best) continue;
                if (length > best) hidden.set(key, []);
                longest.set(key, length);
                hidden.get(key)!.push(other[at + offset]!);
              }
            }
            start = index + 1;
          }
        }
      });
    });
    ours.forEach((stretch) => {
      const found = stretch.flatMap((id) => hidden.get(keyOf(id.client, id.clock)) ?? []);
      if (found.length) for (const id of stretch) hidden.set(keyOf(id.client, id.clock), found);
    });
    return hidden;
  }

  /**
   * Candidate units that need a copy, as pieces grouped by anchor in their parent's order, and the units that have no
   * anchor: delete wins for them.
   */
  private planRescues(server: Y.Snapshot, settled: readonly Y.ID[]): { rescues: Rescue[]; unanchored: IdSet } {
    const unanchored = new IdSet();
    if (this.candidates.empty) return { rescues: [], unanchored };
    // Own copies whose source the server moved or deleted meanwhile: settled, not followed.
    const obsolete = new IdSet();
    for (const id of settled) obsolete.add(id.client, id.clock, 1);
    const gone = new IdSet();
    const byParent = new Map<Y.AbstractType<unknown>, Piece[]>();
    for (const [client, ranges] of this.candidates.ranges()) {
      const own = this.own.has(client);
      for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
        const parent = item.parent;
        let piece: Piece | undefined;
        for (let offset = from; offset < to; offset++) {
          const id = Y.createID(client, item.id.clock + offset);
          // Settled for good: shown again, already copied, held by the server since or written again by an undo from
          // what it holds (own), or deleted on the server itself (another replica's).
          const shown = !item.deleted || this.isSource(id) || !(parent instanceof Y.AbstractType);
          const settled = shown || (own ? obsolete.has(id) || !this.unheld(client, id.clock) || this.rewritesHeld(id) : !visibleIn(server, id));
          if (settled) {
            // Another replica's text the server lost is not deleted there: it stays a candidate, as it can come back.
            if (shown || own || Y.isDeleted(server.ds, id)) gone.add(client, id.clock, 1);
            piece = undefined;
            continue;
          }
          if (piece && piece.to === offset) piece.to++;
          else {
            piece = { item, from: offset, to: offset + 1 };
            let list = byParent.get(parent as Y.AbstractType<unknown>);
            if (!list) byParent.set(parent as Y.AbstractType<unknown>, (list = []));
            list.push(piece);
          }
        }
      }
    }
    const rescues: Rescue[] = [];
    // Outer parents first: a node a rescue copies carries what it shows (`content`), and that is not rescued again.
    const depth = (type: Y.AbstractType<unknown>) => {
      let levels = 0;
      for (let item = type._item; item; item = parentItem(item)) levels++;
      return levels;
    };
    const carried = new IdSet();
    for (const [parent, all] of [...byParent].sort(([a], [b]) => depth(a) - depth(b))) {
      const pieces = all.flatMap((piece) => uncarried(piece, carried));
      const order = new Map<Y.Item, number>();
      let position = 0;
      for (let item = parent._start; item; item = item.right) order.set(item, position++);
      pieces.sort((a, b) => order.get(a.item)! - order.get(b.item)! || a.from - b.from);
      // Pieces with one anchor are one rescue, written in their order: each written at the anchor would reverse them.
      let current: Rescue | undefined;
      for (const piece of pieces) {
        const anchor = this.own.has(piece.item.id.client) ? this.followAnchor(piece) : this.rescueAnchor(piece, server);
        if (!anchor) {
          unanchored.add(piece.item.id.client, piece.item.id.clock + piece.from, piece.to - piece.from);
          current = undefined;
          continue;
        }
        const same = (a: Anchor, b: Anchor) =>
          a.node && b.node ? a.node === b.node : a.id.client === b.id.client && a.id.clock === b.id.clock && a.after === b.after;
        if (!current || !same(current.anchor, anchor)) {
          current = { anchor, pieces: [] };
          rescues.push(current);
        }
        const content = this.content(parent, piece, server);
        for (const id of content.copied ?? []) carried.add(id.client, id.clock, 1);
        current.pieces.push(content);
      }
    }
    if (!gone.empty) this.candidates.remove((client, clock) => gone.has(Y.createID(client, clock)));
    return { rescues, unanchored };
  }

  /**
   * What a piece holds, read now: text, an embed or a node, with the formatting it shows. A node is copied with what it
   * showed (another replica's: what the server shows; own: what it held when another replica's deletion took it),
   * without what a known move copied elsewhere.
   */
  private content(parent: Y.AbstractType<unknown>, piece: Piece, server: Y.Snapshot): RescuedPiece {
    const { item, from, to } = piece;
    const id = Y.createID(item.id.client, item.id.clock + from);
    const content = item.content;
    const attributes = formatsBefore(parent, item, server, this.own);
    if (content instanceof Y.ContentString) {
      const taken = parent instanceof Y.XmlText ? this.textTakenBy.get(parent) : undefined;
      const typedIn = taken && formatsBefore(parent, item, server, this.own, taken);
      const lost = Object.keys(typedIn ?? {}).filter((key) => !Object.hasOwn(attributes, key));
      return { id, len: to - from, text: content.str.slice(from, to), attributes, ...(lost.length && { lost }) };
    }
    if (content instanceof Y.ContentEmbed) return { id, len: 1, embed: content.embed as object, attributes };
    if (content instanceof Y.ContentType) {
      const shown = this.own.has(item.id.client)
        ? (this.takenBy.get(keyOf(item.id.client, item.id.clock)) ?? (() => false))
        : (unitId: Y.ID, unit: Y.Item) => !unit.deleted || visibleIn(server, unitId);
      const copied: Y.ID[] = [];
      const node = cloneVisible(content.type, shown, (unit) => this.isSource(unit), copied);
      return { id, len: 1, node, attributes, copied };
    }
    return { id, len: to - from, attributes };
  }

  /**
   * Own copies whose source the server has deleted, by another replica's move or a deletion, while the move has not
   * reached it, with the copies later own moves made of them (Enter in a joined paragraph, undoing a join) and what an
   * own redo wrote again of them; not the copies a settle left (`keptCopies`, `unseenCopies`), nor those made of them.
   */
  private settledCopies(server: Y.Snapshot, moment: Y.Snapshot): SettledCopy[] {
    const copies: SettledCopy[] = [];
    // The copies of a line put back, also where the copy that went leads to them.
    const lines = new IdSet();
    for (const { pairs } of this.moves) for (const { copy, line } of pairs) if (line) lines.add(copy.client, copy.clock, 1);
    // Not one held in part: rows merged after the server took one of them. What it has deleted can be what that one did.
    const moves = this.moves.filter(({ client, start, end }) => (start ?? end - 1) >= (server.sv.get(client) ?? 0));
    const places = this.placesGone(moves, server, moment);
    for (const { pairs } of moves) {
      const answered = this.answeredIn(pairs);
      for (const pair of pairs) {
        const gone = pair.stayed
          ? places.get(pair)
          : settlesIn(server, pair) && deletedIn(moment, pair.source) && !this.answered.has(pair.source)
            ? { source: pair.source }
            : undefined;
        if (!gone || answered(pair)) continue;
        const chain: Y.ID[] = [pair.copy];
        for (let step = 0; chain.length && step < MAX_CHAIN; step++) {
          const current = chain.shift()!;
          if (this.keptCopies.has(current) || this.unseenCopies.has(current)) continue;
          copies.push({ copy: current, ...gone, line: pair.line || lines.has(current) });
          chain.push(...this.copiesOf(current));
        }
      }
    }
    return copies;
  }

  /**
   * The pairs of units that stayed in an equal one's place (`Pair.stayed`) whose copy settles, with what the server deleted
   * for it. The one that stayed goes when either is gone, itself or the one whose place it took: by its own deletion, or by
   * that one's move. So the copy goes when both are, as the row found them: of equal letters as many go as the server
   * deleted, never more. Gone is what the server deleted, or what the unsent moves before made of that: not what an own
   * move the server has took, nor what had gone before the row (`settles`). Where the place is that of one that stayed too,
   * that one has to be gone as well, and so on to the one the row deleted.
   */
  private placesGone(moves: readonly Move[], server: Y.Snapshot, moment: Y.Snapshot): Map<Pair, Gone> {
    const found = new Map<Pair, Gone>();
    if (!moves.some(({ pairs }) => pairs.some(({ stayed }) => stayed))) return found;
    // Each deletion of the server's is one unit's at a time: a move passes it on to the copy, and to no second one.
    const reached = new Map<string, Y.ID>();
    const passed = new Set<string>();
    const goneFor = (id: Y.ID, settles: boolean) => {
      const key = keyOf(id.client, id.clock);
      return reached.get(key) ?? (settles && !passed.has(key) && !this.answered.has(id) && deletedIn(moment, id) ? id : undefined);
    };
    for (const { pairs } of moves) {
      const staying = new Map<string, Pair>();
      for (const pair of pairs) if (pair.stayed) staying.set(keyOf(pair.stayed.unit.client, pair.stayed.unit.clock), pair);
      // Each looked at once: in a line of dashes every one stands in the place of the next.
      const looked = new Set<Pair>();
      for (const pair of staying.values()) {
        const way: Pair[] = [];
        let next: Pair | undefined = pair;
        for (; next && !looked.has(next); next = staying.get(keyOf(next.stayed!.place.client, next.stayed!.place.clock))) {
          looked.add(next);
          way.push(next);
        }
        const end = way.at(-1);
        const last = next || !end ? undefined : goneFor(end.stayed!.place, end.settles);
        let rest = next ? found.get(next) : last && { source: last };
        for (const each of way.reverse()) {
          const source = rest && goneFor(each.stayed!.unit, true);
          rest = source && { source, and: rest };
          if (rest) found.set(each, rest);
        }
      }
      const now: { from: string; to: string; gone: Y.ID }[] = [];
      for (const pair of pairs) {
        const { copy, stayed } = pair;
        const from = stayed ? stayed.unit : pair.source;
        const gone = stayed ? found.get(pair)?.source : goneFor(from, settlesIn(server, pair));
        if (!gone || this.keptCopies.has(copy) || this.unseenCopies.has(copy)) continue;
        now.push({ from: keyOf(from.client, from.clock), to: keyOf(copy.client, copy.clock), gone });
      }
      for (const { from } of now) reached.delete(from);
      const given = new Set<string>();
      for (const { to, gone } of now) {
        const key = keyOf(gone.client, gone.clock);
        // One deletion for two copies: no record the app writes gets here, as an edit copies each letter once. A damaged one
        // could, and may not take both.
        if (given.has(key)) continue;
        given.add(key);
        passed.add(key);
        reached.set(to, gone);
      }
    }
    return found;
  }

  /**
   * Whether the letter that a unit which stayed (`stood`) was until its move is gone on this iPad already, as the person took
   * it out, in that move or later. The server's deletion of the place the unit took is taken for that one then: of equal
   * letters a browser deletes the last, whichever was meant, so both can have meant the same word. Counted for a second one,
   * it would take a letter nobody touched, as the "Buy " of "Buy milk Buy eggs" that is left. Not where a repair let it go:
   * another deletion of the server's took it then.
   */
  private answeredIn(pairs: readonly Pair[]): (pair: Pair) => boolean {
    const heirs = new Map<string, Pair>();
    for (const pair of pairs) if (pair.stayed) heirs.set(keyOf(pair.stayed.unit.client, pair.stayed.unit.clock), pair);
    // What each leads to, once: in a line of dashes every one stands in the place of the next.
    const known = new Map<Pair, boolean>();
    return (pair) => {
      const way: Pair[] = [];
      let next: Pair | undefined = pair;
      for (; next?.stood && !known.has(next); next = heirs.get(keyOf(next.copy.client, next.copy.clock))) {
        known.set(next, false);
        way.push(next);
      }
      const answered = !next || (next.stood ? known.get(next)! : way.length > 0 && this.goneHere(next.copy));
      for (const each of way) known.set(each, answered);
      return answered;
    };
  }

  /** Whether a unit shows no more on this iPad, nor a copy of it, none is to be written (`candidates`) and no repair let one go. */
  private goneHere(id: Y.ID): boolean {
    const units = [id];
    for (let step = 0; units.length && step < MAX_CHAIN; step++) {
      const unit = units.shift()!;
      if (this.candidates.has(unit) || this.letGo.has(unit) || itemAt(this.doc, unit)?.item.deleted === false) return false;
      units.push(...this.copiesOf(unit));
    }
    return !units.length;
  }

  /** The copies made of a unit: a later own move's, and what an own redo wrote again of one an undo deleted (`redone`). */
  private copiesOf(id: Y.ID): Y.ID[] {
    const moved = this.ownIndex.get(id.client, id.clock);
    const unit = itemAt(this.doc, id);
    const redone = unit?.item.deleted ? unit.item.redone : null;
    return [...(moved ? [moved] : []), ...(redone ? [Y.createID(redone.client, redone.clock + unit!.offset)] : [])];
  }

  /** The settled copies still shown, text only: a copied node can hold what the person typed into it since. */
  private planSettles(settled: readonly Y.ID[]): Y.ID[] {
    return settled.filter((copy) => {
      const unit = itemAt(this.doc, copy);
      return !!unit && !unit.item.deleted && unit.item.content instanceof Y.ContentString;
    });
  }

  /** The clock this document's next own item gets. */
  private nextClock() {
    return Y.getState(this.doc.store, this.doc.clientID);
  }

  private write(transaction: Y.Transaction, rescue: Rescue): boolean {
    if (rescue.anchor.node) return this.recreate(transaction, rescue.anchor.node, rescue.pieces);
    const unit = itemAt(this.doc, rescue.anchor.id);
    if (!unit || unit.item.deleted) return false;
    const { after } = rescue.anchor;
    let wrote = false;
    // Where text goes: into the anchor's text node, or into a text node the anchor is; nodes go beside them.
    let textTarget: { type: Y.XmlText; index: number } | undefined;
    let nodeTarget: { type: Y.XmlElement | Y.XmlFragment; index: number } | undefined;
    const parent = unit.item.parent;
    const anchorType = unit.item.content instanceof Y.ContentType ? unit.item.content.type : undefined;
    if (parent instanceof Y.XmlText) {
      textTarget = { type: parent, index: liveIndex(parent, unit.item) + unit.offset + (after ? 1 : 0) };
      const holder = parent._item;
      const outer = holder?.parent;
      if (holder && !holder.deleted && (outer instanceof Y.XmlElement || outer instanceof Y.XmlFragment)) {
        nodeTarget = { type: outer, index: liveIndex(outer, holder) + (after ? 1 : 0) };
      }
    } else if (parent instanceof Y.XmlElement || parent instanceof Y.XmlFragment) {
      nodeTarget = { type: parent, index: liveIndex(parent, unit.item) + unit.offset + (after ? 1 : 0) };
      if (anchorType instanceof Y.XmlText) textTarget = { type: anchorType, index: after ? anchorType.length : 0 };
    }
    const beside = parent instanceof Y.XmlText && rescue.pieces.some(({ lost }) => lost) ? formatsBefore(parent as Y.AbstractType<unknown>, unit.item) : {};
    const line = lineOf(textTarget?.type ?? parent);
    const [code, title] = [line === "code", line === "title"];
    for (const rescued of rescue.pieces) {
      const piece = code || title ? asText(rescued, title) : rescued;
      if (!piece) {
        const { client, clock } = rescued.id;
        this.candidates.remove((owner, at) => owner === client && at >= clock && at < clock + rescued.len);
        continue;
      }
      const from = this.nextClock();
      let copied = false;
      if (textTarget && piece.text !== undefined) {
        const again = (piece.lost ?? []).filter((key) => Object.hasOwn(beside, key)).map((key) => [key, beside[key]]);
        textTarget.type.insert(textTarget.index, piece.text, { ...piece.attributes, ...Object.fromEntries(again) });
        textTarget.index += piece.text.length;
        copied = true;
      } else if (textTarget && piece.embed !== undefined) {
        textTarget.type.insertEmbed(textTarget.index, piece.embed, piece.attributes);
        textTarget.index += 1;
        copied = true;
      } else if (nodeTarget && piece.node && !isToggle(nodeTarget.type)) {
        nodeTarget.type.insert(nodeTarget.index, [piece.node]);
        if ((code || title) && piece.node instanceof Y.XmlText) makePlain(piece.node, title);
        nodeTarget.index += 1;
        copied = true;
      }
      if (!copied) continue;
      wrote = true;
      repairReport(transaction).copied.push({ from, to: this.nextClock(), sources: sourcesOf(piece) });
      // Listed as deleted by this repair, which they already are: replayed, the repair shows the piece, and what a
      // node copy holds, was copied.
      markCopied(transaction, piece.id, piece.len);
      for (const id of piece.copied ?? []) markCopied(transaction, id, 1);
    }
    return wrote;
  }

  /** Makes a removed paragraph, or text node, again in its place, holding the pieces' text. In a toggle that shows, its title takes it. */
  private recreate(transaction: Y.Transaction, node: Y.Item, pieces: readonly RescuedPiece[]): boolean {
    const outer = node.parent;
    const old = node.content instanceof Y.ContentType ? node.content.type : undefined;
    const texts = pieces.filter((piece) => piece.text !== undefined);
    if (!(old instanceof Y.XmlElement || old instanceof Y.XmlText) || !(outer instanceof Y.XmlFragment || outer instanceof Y.XmlElement) || !texts.length)
      return false;
    const text = new Y.XmlText();
    if (isToggle(outer)) {
      const title = outer.get(0);
      if (!(title instanceof Y.XmlElement) || title.nodeName !== "detailsSummary") return false;
      title.insert(title.length, [text]);
    } else if (old instanceof Y.XmlText) outer.insert(liveIndex(outer, node), [text]);
    else {
      const element = new Y.XmlElement(old.nodeName);
      for (const [key, value] of Object.entries(old.getAttributes())) element.setAttribute(key, value as string);
      element.insert(0, [text]);
      outer.insert(liveIndex(outer, node), [element]);
    }
    let index = 0;
    for (const piece of texts) {
      const from = this.nextClock();
      text.insert(index, piece.text!, piece.attributes);
      repairReport(transaction).copied.push({ from, to: this.nextClock(), sources: sourcesOf(piece) });
      index += piece.text!.length;
      markCopied(transaction, piece.id, piece.len);
    }
    return true;
  }
}

const isToggle = (type: unknown): type is Y.XmlElement => type instanceof Y.XmlElement && type.nodeName === "details";

/** Whether a type is a code block or the title of a toggle, or lies in one. */
function lineOf(type: unknown): "code" | "title" | undefined {
  if (type instanceof Y.XmlText) return lineOf(type.parent);
  if (!(type instanceof Y.XmlElement)) return undefined;
  return documentSchema.nodes[type.nodeName]?.spec.code ? "code" : type.nodeName === "detailsSummary" ? "title" : undefined;
}

/**
 * A piece as code holds it, plain text, or a title, which keeps the marks. The web removes such a block that holds
 * anything else for everyone, so a mention someone put in a line that became one meanwhile is lost with that line.
 */
function asText(piece: RescuedPiece, title: boolean): RescuedPiece | undefined {
  if (piece.text !== undefined) return title ? piece : { ...piece, attributes: {}, lost: undefined };
  if (piece.node instanceof Y.XmlText) return piece;
  if (piece.node?.nodeName === "hardBreak") return { ...piece, node: undefined, text: title ? " " : "\n", attributes: {} };
}

/** Takes the embeds and, for code, the marks out of a text node put into a block that holds text only. */
function makePlain(text: Y.XmlText, marked: boolean) {
  let at = 0;
  for (const { insert, attributes = {} } of text.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
    if (typeof insert !== "string") {
      text.delete(at, 1);
      continue;
    }
    const marks = marked ? [] : Object.keys(attributes);
    if (marks.length) text.format(at, insert.length, Object.fromEntries(marks.map((key) => [key, null])));
    at += insert.length;
  }
}

type Piece = { item: Y.Item; from: number; to: number };
/** An own copy whose source the server deleted: the copy of that source, or of a copy of it. */
type SettledCopy = { copy: Y.ID; line?: boolean } & Gone;
/** A unit the server deleted, with the others that had to be gone as well (`MoveTracker.placesGone`). */
type Gone = { source: Y.ID; and?: Gone };
/** A settled copy once for each unit that had to be gone. Past `MAX_CHAIN` of them the copy itself, which no text shown stands for: it stays, if in doubt. */
function withAll(settled: SettledCopy): SettledCopy[] {
  const { copy, line } = settled;
  const all: SettledCopy[] = [];
  for (let gone: Gone | undefined = settled; gone; gone = gone.and) {
    if (all.length === MAX_CHAIN) return [...all, { copy, source: copy, line }];
    all.push({ copy, source: gone.source, line });
  }
  return all;
}
/** A unit whose copy the rescue goes beside, or a removed paragraph or text node it makes again (`node`). */
type Anchor = { id: Y.ID; after: boolean; node?: Y.Item };
type RescuedPiece = {
  id: Y.ID;
  len: number;
  text?: string;
  embed?: object;
  node?: Y.XmlElement | Y.XmlText;
  /** The units a node copy holds copies of. */
  copied?: Y.ID[];
  attributes: Record<string, unknown>;
  /** Marks the text was typed in that went with its text node: it gets them back where the text beside its copy has them. */
  lost?: string[];
};
type Rescue = { anchor: Anchor; pieces: RescuedPiece[] };
/** A line a replayed row wrote, what it holds, and what of that has no known source. */
type WrittenLine = { line: Y.Item; units: readonly Unit[]; copies: readonly Unit[] };
/** A line to put back: its node, the node around that, the units it shows, where their copies ended, an estimate of its update and what removed it. */
type Line = { node: Y.Item; outer: Y.XmlFragment; shown: IdSet; ends: Y.ID[]; bytes: number; cause: End };

/** What a rescued piece is a copy of, for the repair's report (written.ts): its own units, or its node and what that holds. */
const sourcesOf = ({ id: { client, clock }, len, node, copied = [] }: RescuedPiece) => (node ? [{ client, clock }, ...copied] : [{ client, clock, len }]);

/** Notes the copies a repair settles, each with the unit whose being gone is the reason (written.ts). */
function noteGone(transaction: Y.Transaction, settles: readonly Y.ID[], copies: readonly SettledCopy[]) {
  if (!settles.length) return;
  const settling = new Set(settles);
  const { gone } = repairReport(transaction);
  for (const settled of copies) if (settling.has(settled.copy)) gone.push(settled);
}

/** An upper estimate of the update bytes a rescued piece writes: three per UTF-16 unit, its formatting and an item's overhead. */
function estimatedBytes(piece: RescuedPiece): number {
  const overhead = 64 + (Object.keys(piece.attributes).length ? JSON.stringify(piece.attributes).length : 0);
  if (piece.text !== undefined) return overhead + 3 * piece.text.length;
  if (piece.embed) return overhead + JSON.stringify(piece.embed).length;
  if (piece.node) return overhead + 4 * (piece.copied?.length ?? 0);
  return overhead;
}

/**
 * The rescues one repair transaction writes, in order, while their estimate stays within `MAX_REPAIR_BYTES`. Text is
 * cut where the budget ends (never inside a surrogate pair); the rest waits for the next transaction, which anchors it
 * after what this one wrote (`deferred`). `oversized`: an embed or node no row could hold.
 */
function withinRow(rescues: readonly Rescue[]): { rescues: Rescue[]; oversized: IdSet; deferred: boolean } {
  const oversized = new IdSet();
  const fitting: Rescue[] = [];
  let used = 0;
  for (const rescue of rescues) {
    const pieces: RescuedPiece[] = [];
    let deferred = false;
    for (const piece of rescue.pieces) {
      const bytes = estimatedBytes(piece);
      if (used + bytes <= MAX_REPAIR_BYTES) {
        used += bytes;
        pieces.push(piece);
        continue;
      }
      if (piece.text === undefined && bytes > MAX_REPAIR_BYTES) {
        oversized.add(piece.id.client, piece.id.clock, piece.len);
        continue;
      }
      if (piece.text !== undefined) {
        let units = Math.min(piece.text.length, Math.floor((MAX_REPAIR_BYTES - used - estimatedBytes({ ...piece, text: "" })) / 3));
        if (units > 0 && isHighSurrogate(piece.text.charCodeAt(units - 1))) units--;
        if (units > 0) pieces.push({ ...piece, len: units, text: piece.text.slice(0, units) });
      }
      deferred = true;
      break;
    }
    if (pieces.length) fitting.push({ anchor: rescue.anchor, pieces });
    if (deferred) return { rescues: fitting, oversized, deferred };
  }
  return { rescues: fitting, oversized, deferred: false };
}

/** Lists units as deleted by a repair transaction, which they already are: its update shows what it copied. */
function markCopied(transaction: Y.Transaction, id: Y.ID, len: number) {
  let list = rangesOf(transaction.deleteSet).get(id.client);
  if (!list) rangesOf(transaction.deleteSet).set(id.client, (list = []));
  list.push({ clock: id.clock, len });
}

function groupBy<T>(values: readonly T[], key: (value: T) => number): T[][] {
  const groups = new Map<number, T[]>();
  for (const value of values) {
    const k = key(value);
    let list = groups.get(k);
    if (!list) groups.set(k, (list = []));
    list.push(value);
  }
  return [...groups.values()];
}

/** Whether a text node has a text node before it among its parent's live children. */
function followsText(text: Y.XmlText): boolean {
  for (let left = text._item?.left ?? null; left; left = left.left) {
    if (left.deleted) continue;
    return left.content instanceof Y.ContentType && left.content.type instanceof Y.XmlText;
  }
  return false;
}

/** The index of `item`'s first unit among the live countable units of `parent`. */
function liveIndex(parent: { _start: Y.Item | null }, item: Y.Item): number {
  let index = 0;
  for (let current = parent._start; current && current !== item; current = current.right) if (!current.deleted && current.countable) index += current.length;
  return index;
}

/** The first of what an item's node holds. */
const childrenOf = ({ content }: Y.Item): Y.Item | null => (content instanceof Y.ContentType ? content.type._start : null);

/** Whether an item is what a line says, not a node around it: text, a mention or a hard break. */
const holdsText = (item: Y.Item) => !childrenOf(item) && ![undefined, "text node"].includes(kindOf(item));

/** The node that holds a unit of text, a mention or a hard break. */
function paragraphOf(item: Y.Item): Y.Item | null {
  const inline = item.parent instanceof Y.XmlText ? item.parent._item : item;
  return inline?.parent instanceof Y.XmlElement ? inline.parent._item : null;
}

/** The units a node holds, deleted ones too, in the order `cloneVisible` lists them. */
function unitsUnder(node: Y.Item, units: Y.ID[] = []): Y.ID[] {
  for (let item = childrenOf(node); item; item = item.right) {
    if (!item.countable) continue;
    // Into one list: a long line has more units than one call takes arguments.
    unitsUnder(item, units);
    for (let offset = 0; offset < item.length; offset++) units.push(Y.createID(item.id.client, item.id.clock + offset));
  }
  return units;
}

/** The attributes of a node this replica deleted, and them with it: those the server has not deleted. */
function attributesOn(type: Y.XmlElement | Y.XmlText, server: Y.Snapshot): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  for (const [key, newest] of type._map) if (!Y.isDeleted(server.ds, newest.id)) attributes[key] = newest.content.getContent()[newest.length - 1];
  return attributes;
}

/**
 * The formatting at `item` in `parent` as the server shows it, own formats counted too, and with `taken` the formats
 * those deletions took. Without a server, as this replica shows it.
 */
function formatsBefore(
  parent: Y.AbstractType<unknown>,
  item: Y.Item,
  server?: Y.Snapshot,
  own?: ReadonlySet<number>,
  taken: readonly DeleteSet[] = [],
): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  if (!(parent instanceof Y.XmlText)) return attributes;
  for (let current = parent._start; current && current !== item; current = current.right) {
    if (!(current.content instanceof Y.ContentFormat)) continue;
    const shown = server ? visibleIn(server, current.id) || !!own?.has(current.id.client) : !current.deleted;
    if (!shown && !taken.some((ds) => Y.isDeleted(ds, current!.id))) continue;
    const { key, value } = current.content;
    if (value === null) delete attributes[key];
    else attributes[key] = value;
  }
  return attributes;
}

/**
 * A copy of a node with the children, text and formatting `shown` accepts, without units `source` names (a known move
 * copied them elsewhere). `copied` collects the IDs of the units copied.
 */
function cloneVisible(
  type: Y.AbstractType<unknown>,
  shown: (id: Y.ID, item: Y.Item) => boolean,
  source: (id: Y.ID) => boolean,
  copied: Y.ID[],
  attributesOf: (type: Y.XmlElement | Y.XmlText) => Record<string, unknown> = (type) => type.getAttributes(),
): Y.XmlElement | Y.XmlText | undefined {
  if (type instanceof Y.XmlText) {
    const text = new Y.XmlText();
    const delta: { insert: unknown; attributes: Record<string, unknown> }[] = [];
    let attributes: Record<string, unknown> = {};
    for (let item = type._start; item; item = item.right) {
      const content = item.content;
      if (content instanceof Y.ContentFormat) {
        if (!shown(item.id, item)) continue;
        attributes = { ...attributes, [content.key]: content.value };
        if (content.value === null) delete attributes[content.key];
        continue;
      }
      // Per unit: deleted items merge, one the person deleted with one deleted with the node.
      for (let offset = 0; offset < item.length; offset++) {
        const id = Y.createID(item.id.client, item.id.clock + offset);
        if (!shown(id, item) || source(id)) continue;
        // One insert as long as the formatting is the same: an emoji written in two halves, each formatted, is lost.
        const last = delta.at(-1);
        if (content instanceof Y.ContentString && typeof last?.insert === "string" && last.attributes === attributes) last.insert += content.str[offset]!;
        else if (content instanceof Y.ContentString) delta.push({ insert: content.str[offset], attributes });
        else if (content instanceof Y.ContentEmbed) delta.push({ insert: content.embed, attributes });
        else continue;
        copied.push(id);
      }
    }
    text.applyDelta(delta.map(({ insert, attributes }) => (Object.keys(attributes).length ? { insert, attributes } : { insert })));
    for (const [key, value] of Object.entries(attributesOf(type))) text.setAttribute(key, value as string);
    return text;
  }
  if (type instanceof Y.XmlElement) {
    const element = new Y.XmlElement(type.nodeName);
    for (const [key, value] of Object.entries(attributesOf(type))) element.setAttribute(key, value as string);
    const children: (Y.XmlElement | Y.XmlText)[] = [];
    for (let item = type._start; item; item = item.right) {
      if (!(item.content instanceof Y.ContentType) || !shown(item.id, item) || source(item.id)) continue;
      const child = cloneVisible(item.content.type, shown, source, copied, attributesOf);
      if (!child) continue;
      children.push(child);
      copied.push(item.id);
    }
    element.insert(0, children);
    return element;
  }
  return undefined;
}

/**
 * Deletes the given live text units, grouped by parent, from the end. Neighbours go in one call: each call has Yjs walk
 * what is deleted beside it for formatting, so a long paragraph deleted by the character takes seconds.
 */
function deleteUnits(doc: Y.Doc, ids: readonly Y.ID[]): boolean {
  const byParent = new Map<Y.AbstractType<unknown>, Unit[]>();
  for (const id of ids) {
    const unit = itemAt(doc, id);
    const parent = unit?.item.parent;
    if (!unit || unit.item.deleted || !(parent instanceof Y.AbstractType)) continue;
    let list = byParent.get(parent);
    if (!list) byParent.set(parent, (list = []));
    list.push(unit);
  }
  let wrote = false;
  for (const [parent, list] of byParent) {
    const indexes = new Map<Y.Item, number>();
    let index = 0;
    for (let item = parent._start; item; item = item.right) {
      indexes.set(item, index);
      if (!item.deleted && item.countable) index += item.length;
    }
    const positions = [...new Set(list.map(({ item, offset }) => indexes.get(item)! + offset))].sort((a, b) => b - a);
    for (let k = 0; k < positions.length;) {
      const end = positions[k]!;
      let start = end;
      while (positions[++k] === start - 1) start--;
      (parent as Y.XmlText).delete(start, end - start + 1);
      wrote = true;
    }
  }
  return wrote;
}

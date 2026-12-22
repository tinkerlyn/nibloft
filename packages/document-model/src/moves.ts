import * as Y from "yjs";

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
 */
type Pair = { source: Y.ID; copy: Y.ID; settles: boolean; cause?: End };
type Move = { client: number; end: number; pairs: Pair[] };
/**
 * Characters another replica moved out of a text node it kept, how far each own client had written then, and the
 * formatting marks in that node its change deleted with them (`formats`): the formatting the typing showed before.
 */
type CharMove = { text: Y.XmlText; sources: IdSet; written: Map<number, number>; formats: IdSet };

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
const MAX_CHAIN = 32;
const MAX_MOVES = 2_000;
/**
 * Pairs the own moves keep, about 160 bytes each: past it the oldest moves are forgotten whole, never the newest. A
 * forgotten move settles nothing, needs no read and names no copy (`copiedFrom`): what happens without the tracker.
 */
const MAX_PAIRS = 100_000;
/** Ranges of another replica's copies kept (`otherCopies`), the oldest forgotten first. */
const MAX_OTHER_COPY_RANGES = 100_000;
/** Moves of characters within a paragraph another replica made that wait for the next repair (`charMoves`). */
const MAX_CHAR_MOVES = 256;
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
/** Joins the inserted keys searched for whole runs; a match across it is not taken. */
const SEPARATOR = "\uFFFF";

const nodeNames = new Map<string, string>();
function nodeKey(name: string) {
  let key = nodeNames.get(name);
  if (!key) {
    key = String.fromCharCode(0xe100 + (nodeNames.size % 0x1700));
    nodeNames.set(name, key);
  }
  return key;
}

/** One key character per unit of an item, or undefined when it has no comparable content. */
function keysOf(item: Y.Item): string | undefined {
  const content = item.content;
  if (content instanceof Y.ContentString) return content.str;
  if (content instanceof Y.ContentEmbed) return "\uFFFC";
  if (content instanceof Y.ContentType) {
    const type = content.type;
    if (type instanceof Y.XmlText) return "\uE000";
    if (type instanceof Y.XmlElement) return nodeKey(type.nodeName);
  }
  return undefined;
}

const keyOf = (client: number, clock: number) => `${client}:${clock}`;
const visibleIn = (server: Y.Snapshot, id: Y.ID) => id.clock < (server.sv.get(id.client) ?? 0) && !Y.isDeleted(server.ds, id);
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

/** The text of a unit of a string item, or undefined. */
function unitText(doc: Y.Doc, id: Y.ID): string | undefined {
  const unit = itemAt(doc, id);
  return unit?.item.content instanceof Y.ContentString ? unit.item.content.str[unit.offset] : undefined;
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
function runsOf(units: readonly Unit[], tagged: (parent: Y.AbstractType<unknown>) => boolean, evidence?: Map<Y.Item, Uint8Array>): Run[] {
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
      const keys = keysOf(item);
      const marked = marks.get(item);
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

/** The longest common stretch of `a[a0, a1)` and `b[b0, b1)`, by dynamic programming over one row. */
function longestCommon(a: string, a0: number, a1: number, b: string, b0: number, b1: number): { a: number; b: number; len: number } {
  let best = { a: a0, b: b0, len: 0 };
  const width = b1 - b0;
  if (a1 <= a0 || width <= 0) return best;
  let previous = new Uint32Array(width + 1);
  let row = new Uint32Array(width + 1);
  for (let i = a0; i < a1; i++) {
    const code = a.charCodeAt(i);
    for (let j = 1; j <= width; j++) {
      row[j] = code === b.charCodeAt(b0 + j - 1) ? previous[j - 1]! + 1 : 0;
      if (row[j]! > best.len) best = { a: i + 1 - row[j]!, b: b0 + j - row[j]!, len: row[j]! };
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

/**
 * The units two segments share in order when little else lies between them (typing inside a copy, typing a step
 * undid along with the move): the offsets of each shared unit in `a` and in `b`, or undefined when they share fewer
 * than two or more than a few units lie between.
 */
function nearMatch(a: string, b: string): { as: number[]; bs: number[] } | undefined {
  if (a.length < 2 || b.length < 2 || a.length * b.length > MAX_NEAR) return undefined;
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const as: number[] = [];
  const bs: number[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) {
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

/** A run's key with the units a match took replaced by `mask`, which matches nothing on the other side. */
const masked = (run: Run, mask: string) => (run.taken ? Array.from(run.key, (character, k) => (run.used[k] ? mask : character)).join("") : run.key);

/**
 * Searches each whole needle run in the hay runs, and calls `accept` with the first place it lies free; `accept`
 * returns whether it took it. The search stops when the work is spent.
 */
function findWhole(needles: readonly Run[], hay: readonly Run[], work: Work, accept: (needle: Run, run: Run, offset: number) => boolean) {
  if (!needles.length || !hay.length) return;
  const starts: number[] = [];
  let text = "";
  for (const run of hay) {
    starts.push(text.length);
    text += run.key + SEPARATOR;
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
 */
function matchRuns(
  deleted: readonly Run[],
  inserted: readonly Run[],
  strict: boolean,
  moved: readonly Run[] = [],
  already?: Map<Y.Item, Uint8Array>,
): Match[] {
  const work = new Work();
  const matches: Match[] = [];
  const eligible = (from: Run, to: Run) => from.tagged || to.tagged;
  const take = (from: Run, at: number, to: Run, into: number, len: number) => {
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
    matches.push({ from, at, to, into, len });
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
  findWhole(deletedByLength, inserted, work, (from, to, into) => eligible(from, to) && (take(from, 0, to, into, from.units.length), true));
  findWhole(longestFirst(inserted), deleted, work, (to, from, at) => eligible(from, to) && (take(from, at, to, 0, to.units.length), true));
  if (deleted.length * inserted.length <= ALL_PAIRS && !work.spent) {
    if (strict) {
      for (const from of deletedByLength) {
        for (const to of inserted) {
          if (!eligible(from, to) || from.taken === from.units.length || to.taken === to.units.length) continue;
          for (const { a, b, len } of commonStretches(masked(from, "\uFFFF"), masked(to, "\uFFFE"), MIN_STRICT, work)) take(from, a, to, b, len);
        }
      }
    } else pieces(deleted, inserted, eligible, work, take);
  }
  if (!strict) return matches;
  // What is left, against what each insertion wrote in clock order.
  const open = deletedByLength.filter((run) => run.taken < run.units.length);
  if (open.length && !work.spent) {
    const byClock = clockRuns(inserted);
    findWhole(open, byClock, work, (from, to, into) => eligible(from, to) && (take(from, 0, to, into, from.units.length), true));
    if (open.length * byClock.length <= ALL_PAIRS && !work.spent) {
      for (const from of open) {
        for (const to of byClock) {
          if (!eligible(from, to) || from.taken === from.units.length || to.taken === to.units.length) continue;
          for (const { a, b, len } of commonStretches(masked(from, "\uFFFF"), masked(to, "\uFFFE"), MIN_STRICT, work)) take(from, a, to, b, len);
        }
      }
    }
  }
  if (already?.size) {
    const members = membership(deleted.flatMap((run) => run.units));
    const extend = (match: Match, units: Generator<Unit>, step: number) => {
      let j = step < 0 ? match.into - 1 : match.into + match.len;
      for (const unit of units) {
        if (j < 0 || j >= match.to.units.length) return;
        if (!already.get(unit.item)?.[unit.offset]) {
          // Deleted text the other replica never had (own typing it does not hold) lies between; anything else ends it.
          if (unit.item.deleted && !members.get(unit.item)?.[unit.offset]) continue;
          return;
        }
        const key = keysOf(unit.item)?.[unit.offset];
        if (match.to.used[j] || key === undefined || match.to.key[j] !== key) return;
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
      for (const { a, b, len } of commonStretches(masked(from, "\uFFFF"), masked(to, "\uFFFE"), MIN_STRICT, work)) take(from, a, to, b, len);
    }
  }
  return covering(matches);
}

/**
 * The matches out of a text node still shown whose text the change inserted more than once (`inserted`): which copy is
 * the move's is not known. Past `MAX_WORK` units searched, every such match.
 */
function unsureMatches(matches: readonly Match[], inserted: readonly Run[]): Set<Match> {
  const unsure = new Set<Match>();
  const live = matches.filter(({ from, at }) => {
    const parent = from.units[at]!.item.parent;
    return parent instanceof Y.XmlText && !parent._item?.deleted;
  });
  if (!live.length) return unsure;
  const text = inserted.map((run) => run.key).join(SEPARATOR);
  for (const match of live) {
    if (text.length * live.length > MAX_WORK) {
      unsure.add(match);
      continue;
    }
    const key = match.from.key.slice(match.at, match.at + match.len);
    const first = text.indexOf(key);
    if (first >= 0 && text.indexOf(key, first + 1) >= 0) unsure.add(match);
  }
  return unsure;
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

export interface RepairOptions {
  /**
   * Own typing that another replica's Enter moved the text before of follows that text (`liveFollows`). Only where the
   * page's sends are strict: the server refuses a batch that would hide the typing (a browser that joins the new
   * paragraph back before it sees the follow), and the strict round repairs. A plain send would leave it hidden, so
   * without this option the typing stays where Yjs puts it, as between two browsers.
   */
  follow?: boolean;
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
  private replaying?: DeleteSet;
  /** The delete sets of replayed rows: what an own node held when another replica's deletion took it (`takenBy`). */
  private readonly replayed: DeleteSet[] = [];
  /** Nodes own moves deleted, by item ID, with where each move's insertions end. */
  private readonly deletedBy = new Map<string, End>();
  /**
   * Units another replica's moves copied, as ranges, the oldest forgotten first (`MAX_OTHER_COPY_RANGES`). A piece
   * whose copy is forgotten counts as typing: its paragraph is not made again (`rescueAnchor`), as without the tracker.
   */
  private readonly otherCopies = new RangeBudget(MAX_OTHER_COPY_RANGES);
  /**
   * Another replica's moves of characters out of a text node it kept (Enter keeps the paragraph and moves the text
   * after the caret into a new one): the text node, the units moved and how far each own client had written then. Own
   * typing written before that, after a unit moved, follows it at the next repair (`liveFollows`).
   */
  private charMoves: CharMove[] = [];
  /** Text nodes own changes deleted (an undo of typing that made one). */
  private readonly ownDeletedTexts = new IdSet();
  /**
   * Text nodes and paragraphs another replica deleted holding text it could have had (everything but own text the
   * server did not hold): what was typed into them went with them, unless a copy covering most of them carries it.
   */
  private readonly deletedWithText = new IdSet();
  /** What the server had deleted at the last read or build (`serverHolds`). */
  private serverDeletes?: DeleteSet;
  /** Own units an undo or redo wrote again, to the unit each wrote again (Yjs notes only the other way, `redone`). */
  private readonly rewrittenFrom = new MappingIndex();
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
  private changes = 0;
  private readonly listener = (transaction: Y.Transaction) => this.observe(transaction);

  constructor(doc: Y.Doc, { own = [] }: MoveTrackerOptions = {}) {
    for (const client of own) this.own.add(client);
    this.attach(doc);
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
      return pairs.length ? [{ ...move, pairs, end: copiesEnd(pairs) }] : [];
    });
    this.pairCount = this.moves.reduce((sum, move) => sum + move.pairs.length, 0);
    this.ownIndex.retain(state);
    this.otherIndex.retain(state);
    // They name text nodes of the replaced document: what they would move stays where it is.
    this.charMoves = [];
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

  /** Applies an own row (`apply`) as an own transaction whose deletions are the row's delete set. */
  replay<T>(update: Uint8Array, apply: () => T): T {
    const { structs, ds } = Y.decodeUpdate(update);
    for (const struct of structs) this.own.add(struct.id.client);
    this.replaying = ds;
    this.replayed.push(ds);
    try {
      return apply();
    } finally {
      this.replaying = undefined;
    }
  }

  /**
   * Notes what the server holds (`stateVector`, a read's): before a build's or a read's server state is applied, and
   * by `repair`. Own units below it are held: delete wins for them. With `deleteSet`, what it had deleted then.
   */
  serverHolds(stateVector: Map<number, number>, deleteSet?: DeleteSet) {
    for (const [client, clock] of stateVector) if (clock > (this.held.get(client) ?? 0)) this.held.set(client, clock);
    if (deleteSet) this.serverDeletes = deleteSet;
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
      if (!item.deleted || !item.countable || keysOf(item) === undefined) continue;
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
    if (this.moves.some((move) => move.end > holds(move.client))) return true;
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

  private inferMoves(transaction: Y.Transaction, deleted: readonly Unit[], index: MappingIndex, own: boolean, charsOnly = false) {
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
    const deletedRuns = runsOf(deleted, (parent) => under(parent, (holder) => holder.deleted));
    const insertedRuns = runsOf(inserted, (parent) => under(parent, created));
    let matches: Match[];
    let unsure = new Set<Match>();
    const pairs: { source: Unit; copy: Unit }[] = [];
    // Pairs out of a text node still shown with one copy: the typing after them may follow (`noteCharMoves`).
    const charPairs: { source: Unit; copy: Unit }[] = [];
    if (own) matches = matchRuns(deletedRuns, insertedRuns, false);
    else {
      // Another replica's: text only, then the nodes around the text it copied.
      // Text deleted here already that it could have had counts toward its copies, and makes no pair; the redo of such
      // text is carried by its copy (`redoneCopies`).
      const text = (run: Run) => run.units[0]!.item.parent instanceof Y.XmlText;
      const tagged = (parent: Y.AbstractType<unknown>) => under(parent, (holder) => holder.deleted);
      const moved = this.movedAlready(transaction);
      // In a change that deletes no node (`charsOnly`, the browser's Enter), characters out of a text node still shown
      // move only in stretches of `MIN_STRICT`: Enter before the last character moves one, which could be any
      // character the change wrote. A change that deletes a node compares every run, as before.
      const found = matchRuns(
        deletedRuns.filter((run) => text(run) && (!charsOnly || run.tagged || run.units.length >= MIN_STRICT)),
        insertedRuns.filter(text),
        true,
        runsOf(moved, tagged, membership(moved)).filter(text),
        membership(this.deletedAlready(transaction)),
      );
      matches = realStretches(found);
      for (const match of found) this.redoneCopies(match);
      // Characters moved out of a text node still shown that the change wrote more than once (the Enter's copy and a
      // paste of the same text) have no one copy: not sure. The typing after them stays, and a change that deletes no
      // node makes no pair of them, as before the Enter rule.
      unsure = unsureMatches(matches, insertedRuns.filter(text));
      if (charsOnly && unsure.size) matches = matches.filter((match) => !unsure.has(match));
    }
    for (const match of matches) {
      const { from, at, to, into, len } = match;
      for (let k = 0; k < len; k++) {
        const pair = { source: from.units[at + k]!, copy: to.units[into + k]! };
        pairs.push(pair);
        if (!own && !unsure.has(match)) charPairs.push(pair);
      }
    }
    if (!own) pairs.push(...this.nodePairs(transaction, matches, deleted, inserted));
    if (!pairs.length) return;
    // A repair copies what was deleted already; replayed, its sources are the ones the row did not delete itself.
    const repairing = transaction.origin === DOCUMENT_REPAIR_ORIGIN;
    const ids = pairs.map(({ source, copy }) => {
      const id = unitId(source);
      const pair: Pair = { source: id, copy: unitId(copy), settles: !repairing && Y.isDeleted(transaction.deleteSet, id) };
      if (repairing) pair.cause = this.causeOf(source.item);
      return pair;
    });
    for (const { source, copy } of ids) index.add(source, copy);
    if (!own) {
      for (const { copy } of ids) this.otherCopies.add(copy.client, copy.clock, 1);
      this.noteCharMoves(transaction, charPairs);
    }
    if (own) {
      this.changes++;
      this.addMoves(ids);
    }
  }

  /** Adds own moves, one per copies' client, and forgets the oldest past `MAX_MOVES` or `MAX_PAIRS`, never the newest. */
  private addMoves(pairs: readonly Pair[]) {
    for (const byClient of groupBy(pairs, ({ copy }) => copy.client)) {
      this.moves.push({ client: byClient[0]!.copy.client, end: copiesEnd(byClient), pairs: byClient });
      this.pairCount += byClient.length;
    }
    let drop = 0;
    let dropped = 0;
    while (this.moves.length - drop > 1 && (this.moves.length - drop > MAX_MOVES || this.pairCount - dropped > MAX_PAIRS)) dropped += this.moves[drop++]!.pairs.length;
    if (!drop) return;
    this.moves.splice(0, drop);
    this.pairCount -= dropped;
  }

  /**
   * Notes another replica's pairs whose source lies in a text node still shown: characters it moved out of a paragraph
   * it kept. With them, how far each own client had written: only what was written before can have been after them.
   */
  private noteCharMoves(transaction: Y.Transaction, pairs: readonly { source: Unit; copy: Unit }[]) {
    let byText: Map<Y.XmlText, IdSet> | undefined;
    for (const { source } of pairs) {
      const parent = source.item.parent;
      if (!(parent instanceof Y.XmlText) || parent._item?.deleted || !(source.item.content instanceof Y.ContentString)) continue;
      byText ??= new Map();
      let sources = byText.get(parent);
      if (!sources) byText.set(parent, (sources = new IdSet()));
      sources.add(source.item.id.client, source.item.id.clock + source.offset, 1);
    }
    if (!byText) return;
    const written = new Map<number, number>();
    for (const [client, clock] of transaction.beforeState) if (this.own.has(client)) written.set(client, clock);
    for (const [text, sources] of byText) {
      const formats = new IdSet();
      for (let item = text._start; item; item = item.right)
        if (item.content instanceof Y.ContentFormat && Y.isDeleted(transaction.deleteSet, item.id)) formats.add(item.id.client, item.id.clock, 1);
      this.charMoves.push({ text, sources, written, formats });
    }
    if (this.charMoves.length > MAX_CHAR_MOVES) this.charMoves.splice(0, this.charMoves.length - MAX_CHAR_MOVES);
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
          if (!unit.deleted || !unit.countable || keysOf(unit) === undefined) continue;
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
      if (!from.evidence[at + k] || !item.redone || !this.own.has(item.redone.client)) continue;
      const copy = unitId(to.units[into + k]!);
      this.otherIndex.add(Y.createID(item.redone.client, item.redone.clock + offset), copy);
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
      while (removed(a) && added(b) && keysOf(a) === keysOf(b)) {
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
    const deleted = this.deletedUnits(transaction, ds, false);
    if (deleted?.length) this.inferMoves(transaction, deleted, this.ownIndex, true);
    if (transaction.origin instanceof Y.UndoManager) this.noteRewritten(transaction, transaction.origin);
    // The nodes this transaction deleted, with where its insertions end: a later rescue of content inside them settles
    // only until then (see `Pair`).
    let end: End | undefined;
    for (const [client, after] of transaction.afterState)
      if (this.own.has(client) && after > (transaction.beforeState.get(client) ?? 0)) end = { client, end: after };
    for (const [client, ranges] of rangesOf(ds)) {
      for (const { item } of itemsIn(this.doc, client, ranges)) {
        if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) this.ownDeletedTexts.add(item.id.client, item.id.clock, 1);
      }
    }
    // A transaction that only deleted (Backspace in an empty paragraph) ends nowhere: its rescues settle like typing.
    if (transaction.origin !== DOCUMENT_REPAIR_ORIGIN) {
      const cause = end ?? { client: this.doc.clientID, end: 0 };
      for (const [client, ranges] of rangesOf(ds)) {
        for (const { item } of itemsIn(this.doc, client, ranges)) {
          if (item.content instanceof Y.ContentType) this.deletedBy.set(keyOf(item.id.client, item.id.clock), cause);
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
    if (replay) {
      // Another replica's content the row deleted only because it deleted a node around it.
      for (const [client, ranges] of rangesOf(transaction.deleteSet)) {
        if (this.own.has(client)) continue;
        for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
          if (!Y.isDeleted(ds, Y.createID(client, item.id.clock + from))) this.candidates.add(client, item.id.clock + from, to - from);
        }
      }
    }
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
          let copy: Y.ID | undefined = original;
          let taken: Y.ID | undefined;
          for (let step = 0; !taken && step < MAX_CHAIN && (copy = this.ownIndex.get(copy.client, copy.clock)); step++)
            if (this.existed(transaction, copy) && Y.isDeleted(transaction.deleteSet, copy)) taken = copy;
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
    // Characters deleted out of a text node still shown: a move only with a node the transaction made (Enter).
    let chars = false;
    for (const [client, ranges] of rangesOf(ds)) {
      const before = transaction.beforeState.get(client) ?? 0;
      const held = this.own.has(client) ? (this.held.get(client) ?? 0) : Infinity;
      for (const { item, from, to } of itemsIn(this.doc, client, ranges)) {
        if (item.id.clock + from >= before) continue;
        if (item.content instanceof Y.ContentType) nodes = true;
        else if (item.content instanceof Y.ContentString && item.parent instanceof Y.XmlText && !item.parent._item?.deleted) chars = true;
        // Own items the server does not hold, deleted with a node around them: candidates to follow that node's copy.
        // Own items it holds were there for the other replica to see: delete wins.
        if (held !== Infinity && item.parent instanceof Y.AbstractType && under(item.parent, (holder) => holder.deleted)) {
          const start = Math.max(item.id.clock + from, held);
          const end = item.id.clock + to;
          if (start >= end) continue;
          this.candidates.add(client, start, end - start);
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
    }
    if (nodes || (chars && this.madeNode(transaction))) {
      const deleted = this.deletedUnits(transaction, ds, true);
      // Text another replica typed and moved before this replica read either is not among them: the server collects
      // deleted content, so it arrives without its text, and the copy matches only what was there before.
      if (deleted) this.inferMoves(transaction, deleted, this.otherIndex, false, !nodes);
    }
    // Another replica's new content that arrived inside a node an own move or undo deleted.
    if (!this.moves.length && this.ownDeletedTexts.empty) return;
    for (const item of insertedItems(this.doc, transaction)) {
      if (item.deleted && !this.own.has(item.id.client) && item.parent instanceof Y.AbstractType && under(item.parent, (holder) => holder.deleted)) {
        this.candidates.add(item.id.client, item.id.clock, item.length);
      }
    }
  }

  /** Whether the transaction inserted a node that is still there. */
  private madeNode(transaction: Y.Transaction): boolean {
    for (const item of insertedItems(this.doc, transaction)) if (!item.deleted && item.content instanceof Y.ContentType) return true;
    return false;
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
   */
  repair(server: Y.Snapshot, options: RepairOptions = {}): boolean {
    this.serverHolds(server.sv, server.ds);
    const settled = this.settledCopies(server);
    let settles = this.planSettles(settled);
    // A copy whose text the server may show only hidden here settles once a rescue shows that text (`keptCopies`).
    const hidden = settles.length && !this.candidates.empty ? this.hiddenCopies(settles, server) : new Map<string, Y.ID[]>();
    const unsure = hidden.size ? settles.filter((copy) => hidden.has(keyOf(copy.client, copy.clock))) : [];
    if (unsure.length) settles = settles.filter((copy) => !hidden.has(keyOf(copy.client, copy.clock)));
    let wrote = this.liveFollows(server, settled, !!options.follow);
    let transactions = 0;
    // A piece whose anchor is copied by a rescue of this repair (typing beside another replica's in a paragraph that
    // replica moved into one the iPad moved) finds it in the next round. A transaction that left rescues out to stay
    // within a row is no round: the rest follows in the next transaction, before the move can reach the server.
    for (let round = 0; round < REPAIR_ROUNDS && transactions < MAX_REPAIR_TRANSACTIONS; transactions++) {
      const planned = this.planRescues(server, settled);
      const { rescues, oversized, deferred } = withinRow(planned.rescues);
      if (!deferred) round++;
      const unanchored = planned.unanchored;
      if (!oversized.empty) this.candidates.remove((client, clock) => oversized.has(Y.createID(client, clock)));
      if (!rescues.length) {
        if (!unanchored.empty) this.candidates.remove((client, clock) => unanchored.has(Y.createID(client, clock)));
        if (!settles.length) break;
      }
      this.doc.transact((transaction) => {
        for (const rescue of rescues) wrote = this.write(transaction, rescue) || wrote;
        wrote = deleteUnits(this.doc, settles) || wrote;
      }, DOCUMENT_REPAIR_ORIGIN);
      settles = [];
      if (!rescues.length) break;
    }
    if (unsure.length) {
      // Its text shown through a rescue, or a tie of which one was: it settles, as it did before this check.
      const shown: Y.ID[] = [];
      const rescued = new Map<readonly Y.ID[], boolean>();
      for (const copy of unsure) {
        const found = hidden.get(keyOf(copy.client, copy.clock))!;
        if (!rescued.has(found)) rescued.set(found, found.some((id) => !!this.finalCopy(id)));
        if (rescued.get(found)) shown.push(copy);
        else this.keptCopies.add(copy.client, copy.clock, 1);
      }
      if (shown.length && transactions < MAX_REPAIR_TRANSACTIONS)
        this.doc.transact(() => {
          wrote = deleteUnits(this.doc, shown) || wrote;
        }, DOCUMENT_REPAIR_ORIGIN);
    }
    return wrote;
  }

  /**
   * Own typing the server does not hold, still shown in a text node another replica moved characters out of, that was
   * written before that move and after a unit it moved (`liveAnchor`): written after that unit's copy, and deleted where
   * it was, in the repair's own delete set. Each anchor's typing goes whole in one transaction within a row, or stays.
   * The moves are forgotten once looked at, followed or not (`follow`): typing written since came after them.
   */
  private liveFollows(server: Y.Snapshot, settled: readonly Y.ID[], follow: boolean): boolean {
    if (!this.charMoves.length) return false;
    if (!follow) {
      this.charMoves = [];
      return false;
    }
    // A copy this read settles goes, or stays as it is: it does not follow.
    const settling = new IdSet();
    for (const id of settled) settling.add(id.client, id.clock, 1);
    const byText = new Map<Y.XmlText, CharMove[]>();
    for (const move of this.charMoves) {
      if (move.text._item?.deleted) continue;
      const list = byText.get(move.text);
      if (list) list.push(move);
      else byText.set(move.text, [move]);
    }
    this.charMoves = [];
    const rescues: Rescue[] = [];
    for (const [text, moves] of byText) {
      let current: Rescue | undefined;
      let piece: Piece | undefined;
      // The typing keeps the formatting it showed: the marks the move deleted with the text count.
      const moved = moves.map((move) => move.formats);
      const formats = (id: Y.ID) => moved.some((set) => set.has(id));
      const close = () => {
        if (piece && current) current.pieces.push(this.content(text as unknown as Y.AbstractType<unknown>, piece, server, formats));
        piece = undefined;
      };
      for (let item = text._start; item; item = item.right) {
        if (item.deleted || !item.countable || !(item.content instanceof Y.ContentString) || !this.own.has(item.id.client)) {
          // Deleted units between two pieces of one anchor (a correction) leave them one rescue.
          if (!item.deleted && item.countable) {
            close();
            current = undefined;
          }
          continue;
        }
        for (let offset = 0; offset < item.length; offset++) {
          const unit = Y.createID(item.id.client, item.id.clock + offset);
          const anchor = this.typedUnsent(unit) && !settling.has(unit) ? this.liveAnchor(item, offset, text, moves) : undefined;
          if (!anchor) {
            close();
            current = undefined;
            continue;
          }
          if (!current || current.anchor.id.client !== anchor.id.client || current.anchor.id.clock !== anchor.id.clock) {
            close();
            current = { anchor, pieces: [] };
            rescues.push(current);
          }
          if (piece && piece.item === item && piece.to === offset) piece.to++;
          else {
            close();
            piece = { item, from: offset, to: offset + 1 };
          }
        }
      }
      close();
    }
    let wrote = false;
    let batch: Rescue[] = [];
    let used = 0;
    const flush = () => {
      if (!batch.length) return;
      const writing = batch;
      batch = [];
      used = 0;
      this.doc.transact(() => {
        for (const rescue of writing) wrote = this.writeLive(rescue) || wrote;
      }, DOCUMENT_REPAIR_ORIGIN);
    };
    for (const rescue of rescues) {
      if (!rescue.pieces.length) continue;
      const bytes = rescue.pieces.reduce((sum, piece) => sum + estimatedBytes(piece), 0);
      if (bytes > MAX_REPAIR_BYTES) continue;
      if (used + bytes > MAX_REPAIR_BYTES) flush();
      batch.push(rescue);
      used += bytes;
    }
    flush();
    return wrote;
  }

  /**
   * Where a unit of own typing goes when it follows (`liveFollows`): after the copy of the unit it was written after,
   * which another replica's move in `moves` took after the typing was written, while that copy is shown. Written after
   * is the unit before it in its item, or the unit its item was written after (`origin`), through own typing the server
   * does not hold. Undefined otherwise: it stays.
   */
  private liveAnchor(item: Y.Item, offset: number, text: Y.XmlText, moves: readonly CharMove[]): Anchor | undefined {
    const id = Y.createID(item.id.client, item.id.clock + offset);
    let at: Unit = { item, offset };
    for (let step = 0; step < MAX_CHAIN; step++) {
      let origin: Y.ID | null;
      if (at.offset > 0) {
        const { client, clock } = at.item.id;
        const held = this.own.has(client) ? (this.held.get(client) ?? 0) : Infinity;
        // The units before it in its item, from the first the server does not hold, were typed one after another.
        origin = held > clock + at.offset - 1 ? Y.createID(client, clock + at.offset - 1) : held > clock ? Y.createID(client, held - 1) : at.item.origin;
      } else origin = at.item.origin;
      if (!origin) return undefined;
      if (!this.unheld(origin.client, origin.clock)) {
        const after = origin;
        const copy = this.otherIndex.get(after.client, after.clock);
        if (!copy || !moves.some((move) => move.sources.has(after) && id.clock < (move.written.get(id.client) ?? 0))) return undefined;
        return this.shownCopy(copy);
      }
      if (!this.typedUnsent(origin)) return undefined;
      const unit = itemAt(this.doc, origin);
      if (!unit || unit.item.parent !== text) return undefined;
      at = unit;
    }
    return undefined;
  }

  /**
   * Whether an own unit the server does not hold is typing: not a copy an own move made (`copiedFrom`), nor what an undo
   * or redo wrote again.
   */
  private typedUnsent(id: Y.ID): boolean {
    return this.unheld(id.client, id.clock) && !this.copiedFrom(id) && !this.rewrittenFrom.get(id.client, id.clock);
  }

  /** After a copy, or its live final copy, while one is shown. */
  private shownCopy(copy: Y.ID): Anchor | undefined {
    const unit = itemAt(this.doc, copy);
    const shown = unit && !unit.item.deleted ? unit : this.finalCopy(copy);
    return shown ? { id: unitId(shown), after: true } : undefined;
  }

  /** Writes typing that follows (`liveFollows`) after its anchor and deletes it where it was: an own move. */
  private writeLive(rescue: Rescue): boolean {
    const unit = itemAt(this.doc, rescue.anchor.id);
    const text = unit?.item.parent;
    if (!unit || unit.item.deleted || !(text instanceof Y.XmlText)) return false;
    const client = this.doc.clientID;
    const start = Y.getState(this.doc.store, client);
    let index = liveIndex(text, unit.item) + unit.offset + 1;
    for (const piece of rescue.pieces) {
      text.insert(index, piece.text!, piece.attributes);
      index += piece.text!.length;
    }
    const copies: Y.ID[] = [];
    for (const { item, from, to } of itemsIn(this.doc, client, [{ clock: start, len: Y.getState(this.doc.store, client) - start }]))
      if (item.content instanceof Y.ContentString) for (let offset = from; offset < to; offset++) copies.push(Y.createID(client, item.id.clock + offset));
    const sources = rescue.pieces.flatMap((piece) => Array.from({ length: piece.len }, (_, k) => Y.createID(piece.id.client, piece.id.clock + k)));
    deleteUnits(this.doc, sources);
    const pairs: Pair[] = [];
    for (let k = 0; k < Math.min(copies.length, sources.length); k++) {
      this.ownIndex.add(sources[k]!, copies[k]!);
      pairs.push({ source: sources[k]!, copy: copies[k]!, settles: false });
    }
    if (pairs.length) {
      this.changes++;
      this.addMoves(pairs);
    }
    return true;
  }

  /**
   * For own copies about to settle, by key, the units that may be their text moved where this replica cannot show it:
   * another replica's text the server shows and this replica deleted with a node around it (a rescue candidate). Such a
   * unit holds the copy's character inside the longest stretch the copy's text shares with any such text, as the
   * server shows the one and this replica the other, one unit or more; units tied for the longest are all listed. A
   * stretch of copies is decided whole: when any of its units has such units, every unit of it lists those of all.
   * Past `MAX_WORK` units compared, every such unit with its character.
   */
  private hiddenCopies(copies: readonly Y.ID[], server: Y.Snapshot): Map<string, Y.ID[]> {
    const hidden = new Map<string, Y.ID[]>();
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
      theirs.forEach((other, l) => {
        const shown = shownAll[l]!;
        // Each diagonal of the two stretches, in runs of equal units: every pair of units in a run shares its length.
        for (let offset = 1 - mine.length; offset < shown.length; offset++) {
          const first = Math.max(0, -offset);
          let start = first;
          for (let index = first; index <= mine.length && index + offset <= shown.length; index++) {
            if (index < mine.length && index + offset < shown.length && mine[index] === shown[index + offset]) continue;
            const length = index - start;
            if (length >= 1) {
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
          const settled =
            !item.deleted ||
            this.isSource(id) ||
            !(parent instanceof Y.AbstractType) ||
            (own ? obsolete.has(id) || !this.unheld(client, id.clock) || this.rewritesHeld(id) : !visibleIn(server, id));
          if (settled) {
            gone.add(client, id.clock, 1);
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
  private content(parent: Y.AbstractType<unknown>, piece: Piece, server: Y.Snapshot, formats?: (id: Y.ID) => boolean): RescuedPiece {
    const { item, from, to } = piece;
    const id = Y.createID(item.id.client, item.id.clock + from);
    const content = item.content;
    const attributes = formatsBefore(parent, item, server, this.own, formats);
    if (content instanceof Y.ContentString) return { id, len: to - from, text: content.str.slice(from, to), attributes };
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
   * own redo wrote again of them; not the copies a settle left (`keptCopies`), nor those made of them.
   */
  private settledCopies(server: Y.Snapshot): Y.ID[] {
    const ids: Y.ID[] = [];
    for (const move of this.moves) {
      if (move.end <= (server.sv.get(move.client) ?? 0)) continue;
      for (const { source, copy, settles, cause } of move.pairs) {
        const deletedElsewhere = settles || (!!cause && cause.end > (server.sv.get(cause.client) ?? 0));
        if (!deletedElsewhere || !this.own.has(copy.client) || !(source.clock < (server.sv.get(source.client) ?? 0) && Y.isDeleted(server.ds, source)))
          continue;
        const chain: Y.ID[] = [copy];
        for (let step = 0; chain.length && step < MAX_CHAIN; step++) {
          const current = chain.shift()!;
          if (this.keptCopies.has(current)) continue;
          ids.push(current);
          const next = this.ownIndex.get(current.client, current.clock);
          if (next) chain.push(next);
          // A copy an own undo deleted and its redo wrote again (Yjs notes it, `redone`) is the same copy.
          const unit = itemAt(this.doc, current);
          if (unit?.item.deleted && unit.item.redone) chain.push(Y.createID(unit.item.redone.client, unit.item.redone.clock + unit.offset));
        }
      }
    }
    return ids;
  }

  /** The settled copies still shown, text only: a copied node can hold what the person typed into it since. */
  private planSettles(settled: readonly Y.ID[]): Y.ID[] {
    return settled.filter((copy) => {
      const unit = itemAt(this.doc, copy);
      return !!unit && !unit.item.deleted && unit.item.content instanceof Y.ContentString;
    });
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
    for (const piece of rescue.pieces) {
      let copied = false;
      if (textTarget && piece.text !== undefined) {
        textTarget.type.insert(textTarget.index, piece.text, piece.attributes);
        textTarget.index += piece.text.length;
        copied = true;
      } else if (textTarget && piece.embed !== undefined) {
        textTarget.type.insertEmbed(textTarget.index, piece.embed, piece.attributes);
        textTarget.index += 1;
        copied = true;
      } else if (nodeTarget && piece.node) {
        nodeTarget.type.insert(nodeTarget.index, [piece.node]);
        nodeTarget.index += 1;
        copied = true;
      }
      if (!copied) continue;
      wrote = true;
      // Listed as deleted by this repair, which they already are: replayed, the repair shows the piece, and what a
      // node copy holds, was copied.
      markCopied(transaction, piece.id, piece.len);
      for (const id of piece.copied ?? []) markCopied(transaction, id, 1);
    }
    return wrote;
  }

  /** Makes a removed paragraph, or text node, again in its place, holding the pieces' text. */
  private recreate(transaction: Y.Transaction, node: Y.Item, pieces: readonly RescuedPiece[]): boolean {
    const outer = node.parent;
    const old = node.content instanceof Y.ContentType ? node.content.type : undefined;
    const texts = pieces.filter((piece) => piece.text !== undefined);
    if (!(old instanceof Y.XmlElement || old instanceof Y.XmlText) || !(outer instanceof Y.XmlFragment || outer instanceof Y.XmlElement) || !texts.length)
      return false;
    const text = new Y.XmlText();
    if (old instanceof Y.XmlText) outer.insert(liveIndex(outer, node), [text]);
    else {
      const element = new Y.XmlElement(old.nodeName);
      for (const [key, value] of Object.entries(old.getAttributes())) element.setAttribute(key, value as string);
      element.insert(0, [text]);
      outer.insert(liveIndex(outer, node), [element]);
    }
    let index = 0;
    for (const piece of texts) {
      text.insert(index, piece.text!, piece.attributes);
      index += piece.text!.length;
      markCopied(transaction, piece.id, piece.len);
    }
    return true;
  }
}

type Piece = { item: Y.Item; from: number; to: number };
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
};
type Rescue = { anchor: Anchor; pieces: RescuedPiece[] };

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

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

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

/** The formatting at `item` in `parent` as the server shows it, own formats counted too, and those `also` names. */
function formatsBefore(
  parent: Y.AbstractType<unknown>,
  item: Y.Item,
  server: Y.Snapshot,
  own: ReadonlySet<number>,
  also?: (id: Y.ID) => boolean,
): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  if (!(parent instanceof Y.XmlText)) return attributes;
  for (let current = parent._start; current && current !== item; current = current.right) {
    if (!(current.content instanceof Y.ContentFormat)) continue;
    if (!visibleIn(server, current.id) && !own.has(current.id.client) && !also?.(current.id)) continue;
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
): Y.XmlElement | Y.XmlText | undefined {
  if (type instanceof Y.XmlText) {
    const text = new Y.XmlText();
    const delta: { insert: unknown; attributes?: Record<string, unknown> }[] = [];
    const attributes: Record<string, unknown> = {};
    for (let item = type._start; item; item = item.right) {
      const content = item.content;
      if (content instanceof Y.ContentFormat) {
        if (!shown(item.id, item)) continue;
        if (content.value === null) delete attributes[content.key];
        else attributes[content.key] = content.value;
        continue;
      }
      // Per unit: deleted items merge, one the person deleted with one deleted with the node.
      for (let offset = 0; offset < item.length; offset++) {
        const id = Y.createID(item.id.client, item.id.clock + offset);
        if (!shown(id, item) || source(id)) continue;
        if (content instanceof Y.ContentString) delta.push({ insert: content.str[offset], attributes: { ...attributes } });
        else if (content instanceof Y.ContentEmbed) delta.push({ insert: content.embed, attributes: { ...attributes } });
        else continue;
        copied.push(id);
      }
    }
    text.applyDelta(delta.map(({ insert, attributes }) => (Object.keys(attributes ?? {}).length ? { insert, attributes } : { insert })));
    for (const [key, value] of Object.entries(type.getAttributes())) text.setAttribute(key, value as string);
    return text;
  }
  if (type instanceof Y.XmlElement) {
    const element = new Y.XmlElement(type.nodeName);
    for (const [key, value] of Object.entries(type.getAttributes())) element.setAttribute(key, value as string);
    const children: (Y.XmlElement | Y.XmlText)[] = [];
    for (let item = type._start; item; item = item.right) {
      if (!(item.content instanceof Y.ContentType) || !shown(item.id, item) || source(item.id)) continue;
      const child = cloneVisible(item.content.type, shown, source, copied);
      if (!child) continue;
      children.push(child);
      copied.push(item.id);
    }
    element.insert(0, children);
    return element;
  }
  return undefined;
}

/** Deletes the given live text units, grouped by parent, from the end. */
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
    for (const position of positions) {
      (parent as Y.XmlText).delete(position, 1);
      wrote = true;
    }
  }
  return wrote;
}

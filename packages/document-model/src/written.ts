import * as Y from "yjs";
import { documentSchema } from "./schema";

/**
 * What a device's own transaction wrote, unit by unit, told by the edit itself and never found by comparing text with
 * what was typed. A unit is a UTF-16 unit of text, an embed or an inline node (a hard break, a mention). The package's
 * README, "What an edit wrote", says what each part means and how the units are lined up.
 */

/** Units `clock` to `clock + len - 1` of a client. */
export type UnitRange = { client: number; clock: number; len: number };
/** Units that stand for others, each for the one at the same place in the range that starts at `source`. */
export type CopyRange = UnitRange & { source: { client: number; clock: number } };
/** `inserted` false: the character got no unit of its own, since the equal one named here was there and shows it. */
export type TypedRange = UnitRange & { inserted: boolean };

export type Written = {
  /** The units that show what was typed, in the order of the typed text. */
  typed: TypedRange[];
  /**
   * Units that stand for another unit from now on. Most were inserted, for one this transaction deleted or that was
   * deleted before it (an undo, a repair). Where letters repeat, one that was there can take an equal one's place and
   * is told here too. Read them in order: each names what its source stood for until then.
   */
  copies: CopyRange[];
  /** Units the transaction deleted only because the unit they are a copy of is gone from the server's state. */
  gone: CopyRange[];
  /** The copies are an undo's or a redo's, of what this device's own edits had deleted. */
  undone: boolean;
};

type Type = Y.AbstractType<unknown>;
/**
 * What an edit means for the units: text or a hard break put in place of `length` units, or an inline node and text after
 * it (`inline`), a block removed, what `shows` tells unit by unit put in place of all from one point to another (`across`:
 * the points can be in two blocks, and what is left of the later one can move to the first), spaces put before or taken
 * from lines of code (`indented`), or content only moved or formatted (`joined`: a block's to the end of another one, past
 * what lies between; `swapped`: neighbours that changed places, as they stood before).
 */
export type EditMeaning =
  | { kind: "typed"; block: Type; offset: number; length: number; text: string }
  | { kind: "hardBreak"; block: Type; offset: number }
  | { kind: "inline"; block: Type; offset: number; length: number; name: string; text: string }
  | { kind: "removed"; block: Type }
  | { kind: "across"; from: { block: Type; offset: number }; to: { block: Type; offset: number }; shows: readonly string[] }
  | { kind: "indented" }
  | { kind: "moved"; joined?: { block: Type; into: Type }; swapped?: { upper: readonly Type[]; lower: readonly Type[] } };

const MEANING = Symbol("nibloft.meaning");
const REPORT = Symbol("nibloft.report");
const TOLD = Symbol("nibloft.told");

/** Notes what the edit running in this transaction means, for `writtenBy`. */
export const noteMeaning = (transaction: Y.Transaction, meaning: EditMeaning) => void transaction.meta.set(MEANING, meaning);

type Id = { client: number; clock: number };
/** What a repair notes as it writes: from which clock it wrote copies of which units, in their order, and what it deletes for which gone source. */
type RepairReport = { copied: { from: number; to: number; sources: readonly (Id & { len?: number })[] }[]; gone: { copy: Id; source: Id }[] };

/** The report of the repair running in this transaction, for `writtenBy`. */
export function repairReport(transaction: Y.Transaction): RepairReport {
  let report = transaction.meta.get(REPORT) as RepairReport | undefined;
  if (!report) transaction.meta.set(REPORT, (report = { copied: [], gone: [] }));
  return report;
}

/**
 * Per document, each transaction in which one that was there took an equal one's place, and each undo or redo of one, by a
 * unit it inserted, or else one it deleted: the undo step that lists that unit there is the step of that transaction.
 */
const equalOnes = new WeakMap<Y.Doc, { list: "insertions" | "deletions"; id: Y.ID }[]>();
const keyOf = ({ client, clock }: Id) => `${client}:${clock}`;

function noteEqual({ doc, beforeState, afterState, deleteSet }: Y.Transaction) {
  const from = beforeState.get(doc.clientID) ?? 0;
  const [deleted] = deleteSet.clients;
  if (!equalOnes.has(doc)) equalOnes.set(doc, []);
  if ((afterState.get(doc.clientID) ?? 0) > from) equalOnes.get(doc)!.push({ list: "insertions", id: Y.createID(doc.clientID, from) });
  else if (deleted) equalOnes.get(doc)!.push({ list: "deletions", id: Y.createID(deleted[0], deleted[1][0]!.clock) });
}

const nothing = (): Written => ({ typed: [], copies: [], gone: [], undone: false });

function addCopy(list: CopyRange[], copy: Id, source: Id, len = 1) {
  const last = list[list.length - 1];
  const follows = last && last.client === copy.client && last.clock + last.len === copy.clock;
  if (follows && last.source.client === source.client && last.source.clock + last.len === source.clock) last.len += len;
  else list.push({ client: copy.client, clock: copy.clock, len, source: { client: source.client, clock: source.clock } });
}

function addTyped(list: TypedRange[], id: Id, inserted: boolean, len = 1) {
  const last = list[list.length - 1];
  if (last && last.inserted === inserted && last.client === id.client && last.clock + last.len === id.clock) last.len += len;
  else list.push({ client: id.client, clock: id.clock, len, inserted });
}

const isTextblock = (type: unknown) => type instanceof Y.XmlElement && !!documentSchema.nodes[type.nodeName]?.isTextblock;

/**
 * Whether an item holds units: text, an embed, or an inline node. Blocks and text nodes hold them inside. In a text block
 * whatever is no text node is a unit, as offsets count it: also a shared type or a value this package never writes there.
 */
function holdsUnits({ content, countable, parent, parentSub }: Y.Item): boolean {
  if (content instanceof Y.ContentString || content instanceof Y.ContentEmbed) return true;
  if (!countable || parentSub !== null) return false;
  return parent instanceof Y.XmlText || (isTextblock(parent) && !(content instanceof Y.ContentType && content.type instanceof Y.XmlText));
}

/** A hard break shows what a newline character in code does: the one becomes the other when code becomes text or text code. */
const LINE_BREAK = "\n";
/** What a space in the title of a toggle shows: it can be a copy of a line break, which a title does not take. */
const TITLE_SPACE = " in a title";
/** Whether a unit shows the same as the one it is written for. */
const showsAs = (shows: string, was: string) =>
  shows === was || (shows === TITLE_SPACE && (was === " " || was === LINE_BREAK)) || (was === TITLE_SPACE && shows === " ");

/** What each unit of an item shows: its character, or the name of its node. */
function shownBy({ content, parent }: Y.Item): (offset: number) => string {
  if (content instanceof Y.ContentString) {
    const line = parent instanceof Y.XmlText ? parent.parent : undefined;
    const title = line instanceof Y.XmlElement && line.nodeName === "detailsSummary";
    return (offset) => (title && content.str[offset] === " " ? TITLE_SPACE : content.str[offset]!);
  }
  const node = content instanceof Y.ContentType && content.type instanceof Y.XmlElement ? content.type.nodeName : undefined;
  const name = node === "hardBreak" ? LINE_BREAK : node ? `<${node}>` : "<embed>";
  return () => name;
}

/** The items that hold units among what a client wrote from one clock to another, in the order written. */
function* unitItems(doc: Y.Doc, client: number, from: number, to: number): Generator<Y.Item> {
  const structs = doc.store.clients.get(client) as (Y.Item | Y.GC)[] | undefined;
  const last = structs?.[structs.length - 1];
  if (!structs || !last || from >= Math.min(to, last.id.clock + last.length)) return;
  for (let index = Y.findIndexSS(structs as never, from); index < structs.length && structs[index]!.id.clock < to; index++) {
    const struct = structs[index]!;
    if (struct instanceof Y.Item && holdsUnits(struct)) yield struct;
  }
}

/** The items holding units a transaction inserted, client by client, in the order written. */
function* insertedUnits(transaction: Y.Transaction): Generator<Y.Item> {
  for (const [client, to] of transaction.afterState) {
    const from = transaction.beforeState.get(client) ?? 0;
    if (to > from) yield* unitItems(transaction.doc, client, from, to);
  }
}

/** The units a client wrote from one clock to another, each with what it shows. */
function* unitsIn(doc: Y.Doc, { client, clock }: Id, len: number): Generator<Id & { shows: string }> {
  for (const item of unitItems(doc, client, clock, clock + len)) {
    const shows = shownBy(item);
    for (let at = Math.max(clock, item.id.clock); at < Math.min(clock + len, item.id.clock + item.length); at++)
      yield { client, clock: at, shows: shows(at - item.id.clock) };
  }
}

/** What a repair wrote. Copies that are not as many as their sources, or do not show the same, are left out: `tellsAll` finds them. */
function repairWritten({ doc }: Y.Transaction, report: RepairReport): Written {
  const written = nothing();
  for (const { from, to, sources } of report.copied) {
    const copies = [...unitsIn(doc, { client: doc.clientID, clock: from }, to - from)];
    const copied = sources.flatMap((source) => [...unitsIn(doc, source, source.len ?? 1)]);
    if (copies.length !== copied.length || copies.some(({ shows }, index) => !showsAs(shows, copied[index]!.shows))) continue;
    copies.forEach((copy, index) => addCopy(written.copies, copy, copied[index]!));
  }
  // The tracker can reach a copy by two ways, each from the same source.
  const given = new Set<string>();
  for (const { copy, source } of report.gone) {
    const id = keyOf(copy);
    if (!given.has(id)) addCopy(written.gone, copy, source);
    given.add(id);
  }
  return written;
}

/** One unit: what it shows (its character, or its node's name), and whether it showed before the transaction and shows after it. */
type Unit = { client: number; clock: number; shows: string; before: boolean; after: boolean };
/** An item that holds units, with the same. */
type Piece = { item: Y.Item; before: boolean; after: boolean };
/** Where a type's units lie among all units that showed before the transaction. */
type Spans = Map<unknown, { from: number; to: number }>;

/**
 * The items whose units showed before the transaction or show after it, in document order: those of the text block that was
 * typed in, or else those of the top-level blocks the transaction changed and of those that hold the blocks it names.
 * `count`: how many units showed before.
 */
function piecesOf(fragment: Y.XmlFragment, transaction: Y.Transaction, meaning: EditMeaning): { pieces: Piece[]; spans: Spans; count: number } {
  // Yjs splits items at the edges of what a transaction deletes, so an item went whole or not at all.
  const showed = (item: Y.Item) =>
    item.id.clock < (transaction.beforeState.get(item.id.client) ?? 0) && (!item.deleted || Y.isDeleted(transaction.deleteSet, item.id));
  const pieces: Piece[] = [];
  const spans: Spans = new Map();
  let count = 0;
  const visit = (type: Type, was: boolean, is: boolean) => {
    const from = count;
    for (let item = type._start; item; item = item.right) {
      const before = was && showed(item);
      const after = is && !item.deleted;
      if (!before && !after) continue;
      if (holdsUnits(item)) {
        pieces.push({ item, before, after });
        if (before) count += item.length;
      } else if (item.content instanceof Y.ContentType) visit(item.content.type, before, after);
    }
    if (was) spans.set(type, { from, to: count });
  };
  if (meaning.kind === "typed" || meaning.kind === "hardBreak" || meaning.kind === "inline") {
    visit(meaning.block, true, true);
    return { pieces, spans, count };
  }
  const touched = new Set<Y.Item>();
  const named = meaning.kind === "removed" ? [meaning.block] : meaning.kind === "across" ? [meaning.from.block, meaning.to.block] : [];
  for (const type of [...transaction.changed.keys(), ...named]) {
    let item = (type as Type)._item;
    while (item && item.parent !== fragment) item = (item.parent as Type)._item;
    if (item) touched.add(item);
  }
  for (let item = fragment._start; item; item = item.right) {
    if (!(item.content instanceof Y.ContentType)) continue;
    const before = showed(item);
    const after = !item.deleted;
    if (touched.has(item) || before !== after) visit(item.content.type, before, after);
  }
  return { pieces, spans, count };
}

function unitsOf(pieces: readonly Piece[]): Unit[] {
  const units: Unit[] = [];
  for (const { item, before, after } of pieces) {
    const { client, clock } = item.id;
    const shows = shownBy(item);
    for (let offset = 0; offset < item.length; offset++) units.push({ client, clock: clock + offset, shows: shows(offset), before, after });
  }
  return units;
}

/** What the units an edit types show, in order. */
function typedBy(meaning: EditMeaning): string[] {
  if (meaning.kind === "hardBreak") return [LINE_BREAK];
  if (meaning.kind === "inline") return [`<${meaning.name}>`, ...meaning.text.split("")];
  if (meaning.kind === "across") return [...meaning.shows];
  return meaning.kind === "typed" ? meaning.text.split("") : [];
}

/**
 * The two edits that change the order of what is there: the units from `middle` to `to` go before those from `from` on.
 * Of blocks of the page that change places only what is written anew is looked at (`piecesOf`), and its order stays.
 */
function turnedBy(meaning: EditMeaning, spans: Spans): { from: number; middle: number; to: number } | undefined {
  if (meaning.kind !== "moved") return undefined;
  const { joined, swapped } = meaning;
  if (joined) {
    const [into, block] = [spans.get(joined.into), spans.get(joined.block)];
    return into && block && { from: into.to, middle: block.from, to: block.to };
  }
  const [upper, lower] = [swapped?.upper, swapped?.lower].map((types = []) => types.flatMap((type) => spans.get(type) ?? []));
  return upper?.length && lower?.length ? { from: upper[0]!.from, middle: lower[0]!.from, to: lower.at(-1)!.to } : undefined;
}

/**
 * What an edit wrote. An edit keeps the order of the content (but for the two in `turnedBy`), so the units after it are,
 * one by one, the units before it with the typed ones put in place of what they replaced; undefined where they do not show the same. A new unit that
 * takes the place of an old one is a copy of it. The inline reconciler keeps equal letters where they are, so an old unit
 * can end up in another one's place. It then stands for that one, and the new unit in its old place for what it was.
 */
function editWritten(fragment: Y.XmlFragment, transaction: Y.Transaction, meaning: Exclude<EditMeaning, { kind: "indented" }>): Written | undefined {
  const { pieces, spans, count } = piecesOf(fragment, transaction, meaning);
  let [from, to] = [count, count];
  if (meaning.kind === "across") {
    const [first, last] = [spans.get(meaning.from.block), spans.get(meaning.to.block)];
    if (!first || !last) return undefined;
    [from, to] = [first.from + meaning.from.offset, last.from + meaning.to.offset];
    if (from > first.to || to > last.to || (first !== last && first.to > last.from) || from > to) return undefined;
  } else if (meaning.kind !== "moved") {
    const span = spans.get(meaning.block);
    if (!span) return undefined;
    [from, to] = meaning.kind === "removed" ? [span.from, span.to] : [span.from + meaning.offset, span.from + meaning.offset];
    if (meaning.kind === "typed" || meaning.kind === "inline") to += meaning.length;
    if (to > span.to) return undefined;
  }
  const turned = turnedBy(meaning, spans);
  if (turned) [from, to] = [turned.from, turned.to];
  else if (meaning.kind === "moved" && meaning.joined) return undefined;
  // What stands at both ends and stayed keeps its place, and is not looked at unit by unit: every Enter of a paste has
  // the text after the caret behind it.
  const stays = (piece: Piece | undefined) => piece?.before && piece.after;
  let [first, end, ahead, behind] = [0, pieces.length, 0, count];
  for (; stays(pieces[first]) && ahead + pieces[first]!.item.length <= from; first++) ahead += pieces[first]!.item.length;
  if (meaning.kind === "moved" && !turned) to = from = ahead;
  for (; end > first && stays(pieces[end - 1]) && behind - pieces[end - 1]!.item.length >= to; end--) behind -= pieces[end - 1]!.item.length;
  pieces.splice(end);
  pieces.splice(0, first);
  [from, to] = [from - ahead, to - ahead];
  const units = unitsOf(pieces);
  const before = units.filter((unit) => unit.before);
  if (turned) {
    before.splice(from, 0, ...before.splice(turned.middle - ahead, turned.to - turned.middle));
    to = from;
  }
  const after = units.filter((unit) => unit.after);
  const typed = typedBy(meaning);
  if (after.length !== before.length - (to - from) + typed.length) return undefined;
  /** The unit before the edit that belongs at a place after it, or the typed one: -1 is the first. */
  const belongs = (place: number) => (place < from ? place : place < from + typed.length ? from - place - 1 : place - typed.length + (to - from));
  /** Where the old units are that ended up in another one's place. */
  const placeOf = new Map<Unit, number>();
  for (const [place, unit] of after.entries()) {
    const at = belongs(place);
    if (!showsAs(unit.shows, at < 0 ? typed[-1 - at]! : before[at]!.shows)) return undefined;
    if (unit.before && unit !== before[at]) placeOf.set(unit, place);
  }
  const written = nothing();
  const shown: Unit[] = after.slice(from, from + typed.length);
  const inserted = new Array<boolean>(typed.length).fill(false);
  /** Who stands for whom, by the steps from the new unit: read in this order, each source still stands for what it was. */
  const steps: [Unit, Unit][][] = [];
  // From a unit in an old one's place, on to where that old one is now, until one that is gone or a typed one. Each place
  // belongs to one unit, so these ways never meet and never return: together they take at most one step per unit.
  let equal = false;
  let apart = false;
  const follow = (unit: Unit, place: number) => {
    const way: [Unit, Unit][] = [];
    let at = belongs(place);
    while (at >= 0) {
      const source = before[at]!;
      way.push([way.length ? way[way.length - 1]![1] : unit, source]);
      const next = placeOf.get(source);
      if (next === undefined) break;
      at = belongs(next);
    }
    if (at < 0) {
      // Typed beside its place, where an equal old one stands: `typed` is read before `copies`, so no list says both.
      if (way.length) apart = true;
      else if (!unit.before) [shown[-1 - at], inserted[-1 - at]] = [unit, true];
      return;
    }
    way.forEach((step, index) => (steps[index] ??= []).push(step));
    equal ||= unit.before || way.length > 1;
  };
  for (const [place, unit] of after.entries()) if (!unit.before) follow(unit, place);
  // What was to go and stayed: no new unit is in its place.
  for (const unit of before.slice(from, to)) if (placeOf.has(unit)) follow(unit, placeOf.get(unit)!);
  if (equal || apart) noteEqual(transaction);
  if (apart) return undefined;
  for (const step of steps) for (const [unit, source] of step) addCopy(written.copies, unit, source);
  for (const [index, unit] of shown.entries()) addTyped(written.typed, unit, inserted[index]!);
  return written;
}

/**
 * What an undo or a redo wrote again: Yjs notes on each item it brings back which one replaced it (`redone`), in the
 * document only. Undefined for a step in which one that was there took an equal one's place, and for its redo: that one
 * stands for itself again, or for the other once more, which no copy says, and Yjs's links do not show it.
 */
function undoWritten(transaction: Y.Transaction, manager: Y.UndoManager): Written | undefined {
  const step = manager.currStackItem;
  if (!step) return nothing();
  const { doc, beforeState } = transaction;
  const found: { copy: Y.ID; source: Y.ID; len: number }[] = [];
  for (const [client, ranges] of step.deletions.clients) {
    for (const { clock, len } of ranges) {
      for (const { id, redone, length } of unitItems(doc, client, clock, clock + len)) {
        if (redone && redone.clock >= (beforeState.get(redone.client) ?? 0)) found.push({ copy: redone, source: id, len: length });
      }
    }
  }
  if (equalOnes.get(doc)?.some(({ list, id }) => Y.isDeleted(step[list], id))) {
    noteEqual(transaction);
    return undefined;
  }
  if (!found.length) return nothing();
  const written = { ...nothing(), undone: true };
  for (const { copy, source, len } of found.sort((a, b) => a.copy.clock - b.copy.clock)) addCopy(written.copies, copy, source, len);
  return written;
}

/** Whether each new unit that is told is told once, was inserted by this device in the transaction, and none that shows is left out. */
function tellsAll(transaction: Y.Transaction, { typed, copies }: Written): boolean {
  const { clientID } = transaction.doc;
  const isNew = ({ client, clock }: Id) => clock >= (transaction.beforeState.get(client) ?? 0);
  const told = [...typed.filter(({ inserted }) => inserted), ...copies.filter(isNew)].sort((a, b) => a.clock - b.clock);
  let end = transaction.beforeState.get(clientID) ?? 0;
  for (const { client, clock, len } of told) {
    if (client !== clientID || clock < end) return false;
    end = clock + len;
  }
  if (end > (transaction.afterState.get(clientID) ?? 0)) return false;
  let next = 0;
  for (const { id, length, deleted } of insertedUnits(transaction)) {
    if (deleted) continue;
    if (id.client !== clientID) return false;
    for (let at = id.clock; at < id.clock + length; at = told[next]!.clock + told[next]!.len) {
      while (next < told.length && told[next]!.clock + told[next]!.len <= at) next++;
      if (next === told.length || told[next]!.clock > at) return false;
    }
  }
  return true;
}

function tell(fragment: Y.XmlFragment, transaction: Y.Transaction): Written | undefined {
  const meaning = transaction.meta.get(MEANING) as EditMeaning | undefined;
  const report = transaction.meta.get(REPORT) as RepairReport | undefined;
  if (report) return repairWritten(transaction, report);
  if (transaction.origin instanceof Y.UndoManager) return undoWritten(transaction, transaction.origin);
  const typing = meaning?.kind === "typed" && meaning.text ? meaning : undefined;
  const items = [...insertedUnits(transaction)];
  const deletes = meaning?.kind === "removed" || meaning?.kind === "across" || (meaning?.kind === "typed" && meaning.length > 0);
  // A mark, an empty paragraph, who edited one. Of a deletion, only that it took equal letters elsewhere has to be told.
  if (!items.length && !typing && !deletes) return nothing();
  if (!meaning) return undefined;
  if (meaning.kind === "indented") {
    // The model writes the last line's spaces first.
    const written = nothing();
    for (const { id, length } of items.reverse()) addTyped(written.typed, id, true, length);
    return written;
  }
  // Typing that deleted nothing, told without looking at the rest of its block: what it inserted is what was typed.
  if (
    typing &&
    !transaction.deleteSet.clients.size &&
    items.map(({ content }) => (content instanceof Y.ContentString ? content.str : "\0")).join("") === typing.text
  ) {
    const written = nothing();
    for (const { id, length } of items) addTyped(written.typed, id, true, length);
    return written;
  }
  return editWritten(fragment, transaction, meaning);
}

/**
 * What an own transaction of this document wrote. Ask in its `afterTransaction` event: what it deleted is listed then,
 * and Yjs has merged and collected nothing yet. Asking changes nothing. Undefined when the transaction inserted a unit
 * nothing accounts for: one no edit, undo or repair of this package made, or one whose units do not line up.
 */
export function writtenBy(fragment: Y.XmlFragment, transaction: Y.Transaction): Written | undefined {
  if (!transaction.meta.has(TOLD)) {
    transaction.meta.set(TOLD, undefined);
    try {
      const written = tell(fragment, transaction);
      if (written && tellsAll(transaction, written)) transaction.meta.set(TOLD, written);
    } catch {
      // The edit is made and must go on: an error in its event would stop it halfway.
    }
  }
  return transaction.meta.get(TOLD) as Written | undefined;
}

/**
 * What each unit of a range stands for after all of `copies`, read in order: from the last back, the latest one that
 * names a unit says what it stands for, and that what it stood for until then.
 */
export function standsFor(copies: readonly CopyRange[], { client, clock, len }: UnitRange): { unit: Id; source: UnitRange }[] {
  let parts = [{ unit: { client, clock }, source: { client, clock, len } }];
  for (let index = copies.length - 1; index >= 0; index--) {
    const copy = copies[index]!;
    const end = copy.clock + copy.len;
    if (!parts.some(({ source }) => source.client === copy.client && source.clock < end && copy.clock < source.clock + source.len)) continue;
    parts = parts.flatMap(({ unit, source }) => {
      if (source.client !== copy.client) return [{ unit, source }];
      const cut = (from: number, to: number, base: Id) =>
        to > from
          ? [{ unit: { client: unit.client, clock: unit.clock + from - source.clock }, source: { client: base.client, clock: base.clock, len: to - from } }]
          : [];
      const last = source.clock + source.len;
      const from = Math.min(Math.max(source.clock, copy.clock), last);
      const to = Math.max(from, Math.min(last, end));
      return [
        ...cut(source.clock, from, source),
        ...cut(from, to, { client: copy.source.client, clock: copy.source.clock + from - copy.clock }),
        ...cut(to, last, { client: source.client, clock: to }),
      ];
    });
  }
  return parts;
}

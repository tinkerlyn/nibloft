import { ContentString, createID, decodeUpdate, ID, isDeleted, Item, mergeDeleteSets } from "yjs";

/**
 * The text a page created on this iPad keeps when access to it ends: what each save typed, never the bytes of its
 * rows. Plain-text editing turns a line someone else wrote into new items when the person presses Enter inside it or
 * replaces it, so a draft row can carry copies of other people's text.
 */

/** Typed text for a person to read: an item an edit put in (a mention, a date, a link chip) is one U+FFFC in it, and no text. */
export const readable = (typed: string) => typed.replaceAll("\uFFFC", "");

const high = (code: number) => code >= 0xd800 && code <= 0xdbff;
const low = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The text one save of the plain-text draft typed or pasted, from the text before it and after it. A save holds the
 * whole text, so what changed is inferred, and a save can hold more than one change: a drag inside the field, keystrokes
 * coalesced while an earlier save was being written, or typing after saves that were refused. Text that moved within
 * the save is not typed, and it can be someone else's (moving a paragraph above someone else's line looks exactly like
 * typing that line). So the rule records only what the save certainly added, and records nothing when that is not
 * clear. After the common start and end of the two texts, one stretch of the old text was replaced by a stretch of new:
 *
 * - nothing was replaced (an insertion, Enter included): the new stretch;
 * - the new stretch has no character in common with the old one (a deletion, or a replacement by fresh characters):
 *   the new stretch;
 * - otherwise, when the old text from the common start on survives whole and in order in the new text, the save only
 *   inserted, at one place or several (Enter in someone else's line and typing at its end): what is left of the new text
 *   once the old is taken out of it, in order, matched from the start;
 * - otherwise the save removed characters and added some that were among those it removed: a move, a swap, or a
 *   replacement sharing a character with what it replaced (autocorrect, a paste over a selection), or several changes
 *   including a deletion. It records nothing.
 *
 * Whatever the save did, the result never holds more of any character than the save added to the text (its count after
 * minus its count before), so never a character the person did not type or paste in that save. The common end is
 * trimmed only to find the replaced stretch: matched from the start, the end of the line stays with the line, and Enter
 * in "…here" followed by " and mine" reads "\n and mine". Linear in the length of the text.
 */
export function addedText(before: string, after: string): string {
  const limit = Math.min(before.length, after.length);
  let start = 0;
  while (start < limit && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  // Never split a surrogate pair between the common part and the change.
  if (start > 0 && high(after.charCodeAt(start - 1))) start--;
  let end = 0;
  while (end < limit - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  if (end > 0 && low(after.charCodeAt(after.length - end))) end--;
  const removed = before.slice(start, before.length - end);
  const added = after.slice(start, after.length - end);
  if (!removed || !added) return added;
  const old = new Set(removed);
  if (![...added].some((character) => old.has(character))) return added;
  const rest = [...before.slice(start)];
  const kept: string[] = [];
  let next = 0;
  for (const character of after.slice(start)) {
    if (next < rest.length && character === rest[next]) next++;
    else kept.push(character);
  }
  return next === rest.length ? kept.join("") : "";
}

const letters = (text: string) => text.replaceAll("\n", "").length;

type Decoded = ReturnType<typeof decodeUpdate>;
type Shape = {
  /** The clients the row inserts items of. */
  clients: number[];
  /** The items the row's items are placed next to or inside of. */
  refs: ID[];
  /** The row's items, as client and clock ranges. */
  spans: { client: number; clock: number; end: number }[];
  /** Every deletion the row carries: Yjs writes the editor's whole delete set into each update, earlier ones included. */
  ds: Decoded["ds"];
  /** The text the row inserted and kept. */
  text: string;
  /** The characters that text stands right after. Text typed where text was deleted stands after the last deleted one. */
  after: ID[];
};

function shape(update: Uint8Array): Shape | undefined {
  let decoded: Decoded;
  try {
    decoded = decodeUpdate(update);
  } catch {
    return;
  }
  let text = "";
  const refs: ID[] = [];
  const after: ID[] = [];
  const items = new Map<string, Item>();
  for (const struct of decoded.structs) if (struct instanceof Item) items.set(`${struct.id.client}:${struct.id.clock}`, struct);
  const item = (id: unknown) => (id instanceof ID ? items.get(`${id.client}:${id.clock}`) : undefined);
  for (const struct of decoded.structs) {
    if (!(struct instanceof Item)) continue;
    for (const id of [struct.origin, struct.rightOrigin, struct.parent]) if (id instanceof ID) refs.push(id);
    if (!(struct.content instanceof ContentString)) continue;
    const { client, clock } = struct.id;
    let value = "";
    for (let offset = 0; offset < struct.content.str.length; offset++) {
      if (!isDeleted(decoded.ds, createID(client, clock + offset))) value += struct.content.str[offset];
    }
    if (!value) continue;
    if (struct.origin) after.push(struct.origin);
    // An item with no left neighbour starts a text. When the row created its paragraph after another one, the text
    // starts a new line, as Enter does in a recorded save ("\n" and the line); otherwise it starts the text of a line
    // that was there, which is put on a line of its own after text the row inserted elsewhere.
    const paragraph = struct.origin === null ? item(item(struct.parent)?.parent) : undefined;
    text += (paragraph ? paragraph.origin !== null : text && struct.origin === null) ? `\n${value}` : value;
  }
  return {
    clients: [...new Set(decoded.structs.map((struct) => struct.id.client))],
    refs,
    spans: decoded.structs.map(({ id, length }) => ({ client: id.client, clock: id.clock, end: id.clock + length })),
    ds: decoded.ds,
    text,
    after,
  };
}

/** The ranges of a delete set that another does not hold in full, by client. */
function deletedSince(ds: Decoded["ds"], known: Decoded["ds"]) {
  return [...ds.clients].flatMap(([client, ranges]) => {
    const cover = known.clients.get(client) ?? [];
    const added = ranges.filter(({ clock, len }) => !cover.some((range) => range.clock <= clock && clock + len <= range.clock + range.len));
    return added.length ? [{ client, ranges: added }] : [];
  });
}

/**
 * The clients whose items a row deleted itself. Its delete set also holds what was deleted before it was written, so
 * the deletions of each row it was written on are taken out: a row that holds an item this row is placed next to or
 * inside of. That row's update, its deletions included, was in this row's base. A row that holds an item of this row
 * is never its base, whatever its position in the list: the same row given twice (a row in both tables), or a later
 * update that merged it. A deletion that reached the iPad from the server between two rows stays in: it counts as the
 * later row's, which then gives no text.
 */
function deletedClients(row: Shape, rows: readonly (Shape | undefined)[]): number[] {
  const overlaps = (a: Shape["spans"][number], b: Shape["spans"][number]) => a.client === b.client && a.clock < b.end && b.clock < a.end;
  const bases = rows.filter(
    (other): other is Shape =>
      !!other &&
      !other.spans.some((span) => row.spans.some((own) => overlaps(span, own))) &&
      row.refs.some((id) => other.spans.some(({ client, clock, end }) => client === id.client && clock <= id.clock && id.clock < end)),
  );
  return deletedSince(row.ds, mergeDeleteSets(bases.map(({ ds }) => ds))).map(({ client }) => client);
}

/**
 * The text each of a page's own rows inserted, for rows written before each save recorded its typed text (builds up to
 * 11, and replicas opened with an older schema), given every row of the page this iPad wrote: its local rows, sent or
 * not, and rows an earlier build set aside when access ended. Plain-text editing copies other people's text into a row
 * only together with deleting the original (Enter in the middle of a line moves its end to a new line; a line the
 * person replaced is rewritten in place), so a row that deletes no item of anyone else holds only text the person typed
 * or pasted, or moved within their own text. A client is the iPad's own when a row inserts items of that client only:
 * each draft save and each editing session writes with a client of its own, while a row that carries items of several
 * clients (server content an editing session repaired a page with) proves nothing. A client is untrusted when a row of
 * it deletes an item of a client that is not the iPad's own, or of an untrusted client (`deletedClients`): its copies
 * may be someone else's text, and so may the copies of those copies. A row gives its text only when it inserts items of
 * one trusted own client; otherwise "", the characters typed with it included: they cannot be told from the copies.
 * A paragraph the row created after another one begins with a line break, as in a recorded save, so the texts of
 * several rows join without one.
 */
export function ownRowTexts(rows: readonly Uint8Array[]): string[] {
  const { shapes, trusted } = trust(rows);
  return shapes.map((row) => (row?.clients.length === 1 && trusted(row) ? row.text : ""));
}

/** Whether a row inserted text it kept, whoever wrote it first. A row that cannot be read may have. */
export function insertsText(row: Uint8Array): boolean {
  return shape(row)?.text !== "";
}

/**
 * Whether a save of a draft shows all it did in what it recorded: it inserted no more than it typed. A save that did
 * (Enter in the middle of a line moves its end) keeps a row of its own, for `deletesOthersText` and `endedTyping` to
 * find.
 */
export function insertsOnlyTyped(row: Uint8Array, typed: string): boolean {
  const read = shape(row);
  return !!read && letters(read.text) <= letters(typed);
}

/** The clients whose items `after` deletes and `before`, an earlier state of the same document, does not. */
export function deletesItemsOf(before: Uint8Array, after: Uint8Array): number[] {
  return deletedSince(decodeUpdate(after).ds, decodeUpdate(before).ds).map(({ client }) => client);
}

/**
 * Whether an unsent save of a draft deleted text of someone else's, as far as the rows can tell. A letter typed over
 * the same letter of theirs changes nothing, so it is in no record ("ask Anna" typed over a line that begins with "a"
 * records "sk Anna"), and such a save looks like one that only deleted. Takes every row of the page this iPad wrote, in
 * the order written, with what each save recorded.
 *
 * A row carries every deletion made before it, so what it deleted itself is what the rows before it do not hold. For
 * the first unsent row that can also be what others deleted on the page before it was written, which is so on most pages
 * someone else types on. It counts only when the row shows that it deleted something: it inserted nothing, it inserted
 * more than was typed (Enter in the middle of a line moves its end), or its text stands right after a deleted character
 * of theirs. Each can be so of a save that deleted only the person's own text or nothing. The other way round, a first
 * save that took away the end of their line, or lines of theirs, and put its text elsewhere shows nothing of it: the same
 * bytes are a note typed below a line someone had shortened before. Text the person already sent, their own or moved,
 * counts as someone else's: the records of the unsent saves lack a letter typed over the same letter of it as well.
 */
export function deletesOthersText(rows: readonly { bytes: Uint8Array; unsent: boolean; typed?: string }[]): boolean {
  const shapes = rows.map(({ bytes }) => shape(bytes));
  // What the person already sent counts as someone else's here: a letter typed over the same letter of it is missing too.
  const own = ownClients(shapes.filter((_, index) => rows[index]!.unsent));
  let known = mergeDeleteSets([]);
  let first = true;
  for (const [index, row] of shapes.entries()) {
    if (!row) continue;
    const { unsent, typed } = rows[index]!;
    if (unsent) {
      const theirs = deletedSince(row.ds, known).filter(({ client }) => !own.has(client));
      const deleted = () =>
        !row.spans.length ||
        (typed !== undefined && letters(row.text) > letters(typed)) ||
        row.after.some((id) => theirs.some(({ client, ranges }) => client === id.client && ranges.some(({ clock, len }) => clock <= id.clock && id.clock < clock + len)));
      if (theirs.length && (!first || deleted())) return true;
      first = false;
    }
    known = mergeDeleteSets([known, row.ds]);
  }
  return false;
}

/**
 * Whether each of a page's own rows is known to hold nobody else's text, by the rule of `ownRowTexts`. A row that only
 * deletes inserts nothing, so it holds none.
 */
export function onlyOwnText(rows: readonly Uint8Array[]): boolean[] {
  const { shapes, trusted } = trust(rows);
  return shapes.map((row) => !!row && trusted(row));
}

/** The iPad's own clients: those a row inserts items of alone. */
const ownClients = (shapes: readonly (Shape | undefined)[]) => new Set(shapes.flatMap((row) => (row?.clients.length === 1 ? row.clients : [])));

function trust(rows: readonly Uint8Array[]) {
  const shapes = rows.map(shape);
  const own = ownClients(shapes);
  const deletes = shapes.map((row) => (row ? deletedClients(row, shapes) : []));
  const untrusted = new Set<number>();
  for (let changed = true; changed;) {
    changed = false;
    shapes.forEach((row, index) => {
      if (!row || !deletes[index]!.some((client) => !own.has(client) || untrusted.has(client))) return;
      for (const client of row.clients) {
        if (untrusted.has(client)) continue;
        untrusted.add(client);
        changed = true;
      }
    });
  }
  return { shapes, trusted: (row: Shape) => row.clients.every((client) => own.has(client) && !untrusted.has(client)) };
}

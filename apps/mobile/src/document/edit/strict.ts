import * as Y from "yjs";

/**
 * Strict Document updates on the iPad (the README, "Sending and refusals"). The server refuses a strict batch that would
 * leave a content unit deleted that no delete set of the batch names (apps/server/src/mobile/documents/README.md,
 * "Strict updates"). `hiddenContent` is the iPad's copy of that check (`watchHiddenContent` in
 * apps/server/src/mobile/documents/wire.ts), and `planNames` decides, after a refusal, which of those units the iPad
 * may name and which typing becomes recovery text. The real-server tests compare the copy with the server.
 */

type DeleteSet = Y.Snapshot["ds"];
export type StrictRange = { client: number; clock: number; len: number };
export type HiddenReason = "arrives_deleted" | "deletes_unnamed";

/** Item info: the low five bits are the content type, bit 6 marks a map entry, as the server reads them. */
const CONTENT_BITS = 0b1_1111;
const MAP_ENTRY = 0b10_0000;
/** Text, an embed or a node: `ContentString`, `ContentEmbed`, `ContentType`. */
const CONTENT = new Set([4, 5, 7]);
const isContent = (struct: Y.Item | Y.GC): struct is Y.Item => struct instanceof Y.Item && struct.parentSub === null && CONTENT.has(struct.content.getRef());
/** The most units a plan looks at; past it, everything still hidden counts as unaccounted. */
const MAX_PLAN_UNITS = 50_000;
/** Copies of copies followed back to the server's unit. */
const MAX_CHAIN = 32;

function walk(doc: Y.Doc, client: number, from: number, to: number, visit: (struct: Y.Item | Y.GC, start: number, end: number) => void) {
  const structs = doc.store.clients.get(client) as (Y.Item | Y.GC)[] | undefined;
  if (!structs) return;
  for (let i = Y.findIndexSS(structs as never, from); i < structs.length; i++) {
    const struct = structs[i]!;
    if (struct.id.clock >= to) break;
    visit(struct, Math.max(from, struct.id.clock), Math.min(to, struct.id.clock + struct.length));
  }
}

/** Whether a merged delete set lists every clock of the range. */
function names(ds: DeleteSet, { client, clock, len }: StrictRange) {
  const ranges = ds.clients.get(client) ?? [];
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle]!;
    if (range.clock + range.len <= clock) low = middle + 1;
    else if (range.clock > clock) high = middle - 1;
    else return range.clock + range.len >= clock + len;
  }
  return false;
}

/** Decodes an update with each struct's info byte, which the decoded structs do not keep. */
function decodeWithInfos(update: Uint8Array) {
  const infos: number[] = [];
  const decoded = Y.decodeUpdateV2(
    update,
    class extends Y.UpdateDecoderV1 {
      override readInfo() {
        const info = super.readInfo();
        infos.push(info);
        return info;
      }
    } as never,
  );
  return { decoded, infos };
}

export type HiddenCheck = {
  /** The first update the server refuses and why; undefined when it takes the batch. */
  refusal?: { index: number; reason: HiddenReason };
  /** Every unit no delete set of the batch names, with the update that deleted it or brought it deleted. */
  unnamed: { index: number; reason: HiddenReason; range: StrictRange }[];
  /** The batch's delete sets, merged. */
  named: DeleteSet;
  /** An update left something pending: the server refuses the batch for missing dependencies first. */
  pending: boolean;
  /** Whether a unit is deleted in the server's state with the batch applied. */
  deletedAfter: (id: Y.ID) => boolean;
};

/**
 * The server's strict check of a batch on the server's state `base`, as the update route runs it: each update applied
 * in order on a document that collects garbage, collecting the content units it deletes that existed before its
 * transaction and the content units it inserts that are deleted when its transaction ends. Throws where the server's
 * check fails (`400 invalid_document_update`).
 */
export function hiddenContent(base: Uint8Array, updates: readonly Uint8Array[]): HiddenCheck {
  const doc = new Y.Doc();
  try {
    if (base.length) Y.applyUpdate(doc, base);
    const named: DeleteSet[] = [];
    const found: { deletes: StrictRange[]; arrives: StrictRange[] }[] = [];
    let current: (typeof found)[number] | undefined;
    let failed: unknown;
    const observe = (transaction: Y.Transaction) => {
      if (!current || transaction.local) return;
      try {
        for (const [client, items] of transaction.deleteSet.clients) {
          const before = transaction.beforeState.get(client) ?? 0;
          for (const { clock, len } of items) {
            const end = Math.min(clock + len, before);
            if (clock < end)
              walk(doc, client, clock, end, (struct, start, stop) => {
                if (isContent(struct)) current!.deletes.push({ client, clock: start, len: stop - start });
              });
          }
        }
      } catch (error) {
        failed = error;
      }
    };
    doc.on("beforeObserverCalls", observe);
    let pending = false;
    for (const update of updates) {
      const { decoded, infos } = decodeWithInfos(update);
      named.push(decoded.ds);
      const before = new Map<number, number>();
      const lastGroup = new Map<number, number>();
      decoded.structs.forEach(({ id: { client, clock } }, index) => {
        const previous = decoded.structs[index - 1];
        if (previous?.id.client !== client || previous.id.clock + previous.length !== clock) lastGroup.set(client, index);
        if (!before.has(client)) before.set(client, Y.getState(doc.store, client));
      });
      const entry = { deletes: [] as StrictRange[], arrives: [] as StrictRange[] };
      found.push(entry);
      current = entry;
      try {
        Y.applyUpdate(doc, update);
      } finally {
        current = undefined;
      }
      if (doc.store.pendingStructs || doc.store.pendingDs) {
        pending = true;
        break;
      }
      decoded.structs.forEach((struct, index) => {
        const info = infos[index]!;
        if (!(struct instanceof Y.Item) || !CONTENT.has(info & CONTENT_BITS)) return;
        const { client, clock } = struct.id;
        if (index < lastGroup.get(client)!) return;
        if (struct.origin === null && struct.rightOrigin === null && info & MAP_ENTRY) return;
        const from = Math.max(clock, before.get(client)!);
        const to = Math.min(clock + struct.length, Y.getState(doc.store, client));
        if (from < to)
          walk(doc, client, from, to, (stored, start, stop) => {
            if (stored.deleted && !(stored instanceof Y.Item && stored.parentSub !== null)) entry.arrives.push({ client, clock: start, len: stop - start });
          });
      });
    }
    doc.off("beforeObserverCalls", observe);
    if (failed) throw failed;
    const all = Y.mergeDeleteSets(named);
    const unnamed: HiddenCheck["unnamed"] = [];
    let refusal: HiddenCheck["refusal"];
    found.forEach(({ deletes, arrives }, index) => {
      for (const range of deletes) if (!names(all, range)) unnamed.push({ index, reason: "deletes_unnamed", range });
      for (const range of arrives) if (!names(all, range)) unnamed.push({ index, reason: "arrives_deleted", range });
      if (refusal) return;
      if (deletes.some((range) => !names(all, range))) refusal = { index, reason: "deletes_unnamed" };
      else if (arrives.some((range) => !names(all, range))) refusal = { index, reason: "arrives_deleted" };
    });
    const after = Y.createDeleteSetFromStructStore(doc.store);
    return { refusal: pending ? undefined : refusal, unnamed, named: all, pending, deletedAfter: (id) => Y.isDeleted(after, id) };
  } finally {
    doc.destroy();
  }
}

/** A zero-struct update whose delete set lists `ranges`: how the iPad names content it accounted for. */
export function namingUpdate(ranges: readonly StrictRange[]): Uint8Array {
  const bytes: number[] = [];
  const varuint = (value: number) => {
    while (value > 0x7f) {
      bytes.push(0x80 | (value & 0x7f));
      value = Math.floor(value / 128);
    }
    bytes.push(value);
  };
  const byClient = new Map<number, StrictRange[]>();
  for (const range of ranges) byClient.set(range.client, [...(byClient.get(range.client) ?? []), range]);
  varuint(0);
  varuint(byClient.size);
  for (const [client, list] of byClient) {
    varuint(client);
    varuint(list.length);
    for (const { clock, len } of list) {
      varuint(clock);
      varuint(len);
    }
  }
  return Uint8Array.from(bytes);
}

/** Merges unit IDs into sorted ranges per client. */
function rangesOf(ids: Iterable<Y.ID>): StrictRange[] {
  const byClient = new Map<number, Set<number>>();
  for (const { client, clock } of ids) byClient.set(client, (byClient.get(client) ?? new Set()).add(clock));
  const ranges: StrictRange[] = [];
  for (const [client, clocks] of [...byClient].sort(([a], [b]) => a - b)) {
    let last: StrictRange | undefined;
    for (const clock of [...clocks].sort((a, b) => a - b)) {
      if (last && last.clock + last.len === clock) last.len++;
      else ranges.push((last = { client, clock, len: 1 }));
    }
  }
  return ranges;
}

const key = (id: Y.ID) => `${id.client}:${id.clock}`;

function itemAt(doc: Y.Doc, id: Y.ID): Y.Item | undefined {
  const structs = doc.store.clients.get(id.client) as (Y.Item | Y.GC)[] | undefined;
  if (!structs || id.clock >= Y.getState(doc.store, id.client)) return undefined;
  const struct = structs[Y.findIndexSS(structs as never, id.clock)];
  return struct instanceof Y.Item ? struct : undefined;
}

/**
 * Hidden typing side by side in one text node, typed by one row, in document order: each unit with the unit that was
 * typed (`root`: itself, or what it is a copy of) and its character. `joined` continues the recovery text's line.
 */
type TypedRun = { row: number; units: { id: Y.ID; root: Y.ID; text: string }[]; joined: boolean };
const textOf = (run: TypedRun) => run.units.map(({ text }) => text).join("");
const tally = (counts: Map<string, number>, character: string) => counts.set(character, (counts.get(character) ?? 0) + 1);

/**
 * A row's typed text without `units`, or undefined when it does not hold them in the order they were typed. Typed text
 * lists the characters in that order, and so do the units' clocks (a row is one Yjs client's), wherever on the page each
 * went. Units with consecutive clocks, or with only attributes written between them (the editor notes who edited a
 * paragraph after the first edit in it), were typed together: each such stretch is looked up whole, before the stretch
 * typed after it. Searched from the end, that finds the stretches whenever typed text holds them in that order at all.
 */
function withoutTyped(doc: Y.Doc, typed: string, units: TypedRun["units"]): string | undefined {
  const together = (a: Y.ID, b: Y.ID) => {
    for (let clock = a.clock + 1; clock < b.clock;) {
      const item = itemAt(doc, Y.createID(b.client, clock));
      if (!item || item.parentSub === null) return false;
      clock = item.id.clock + item.length;
    }
    return true;
  };
  const order = [...units].sort((a, b) => a.root.clock - b.root.clock);
  const kept: string[] = [];
  let end = typed.length;
  for (let last = order.length; last > 0;) {
    let first = last - 1;
    while (first > 0 && together(order[first - 1]!.root, order[first]!.root)) first--;
    const stretch = order
      .slice(first, last)
      .map(({ text }) => text)
      .join("");
    const at = stretch.length > end ? -1 : typed.lastIndexOf(stretch, end - stretch.length);
    if (at < 0) return undefined;
    kept.push(typed.slice(at + stretch.length, end));
    end = at;
    last = first;
  }
  return typed.slice(0, end) + kept.reverse().join("");
}

/** One row of a batch as the naming plan reads it. */
export type BatchRow = {
  operationId: string;
  bytes: Uint8Array;
  typed: string;
  /** A row the person's editing wrote on this iPad: an editor row that carries no server state. */
  own: boolean;
};

/**
 * The units of `structs` that may be text an undo or a redo wrote again, of what this batch did not type (`others`). Yjs
 * writes it right before the text it replaces, or into a new node right before the node it replaces (`redoItem`). Typing
 * can look the same: a letter typed before an equal one, a paragraph made before someone else's. Text replaced and since
 * collected cannot be compared and counts as equal.
 */
function writtenAgain(doc: Y.Doc, structs: readonly (readonly (Y.Item | Y.GC | Y.Skip)[])[], others: (id: Y.ID) => boolean): ReadonlySet<string> {
  // Units, and nodes. What was written again, deleted and written once more replaces this batch's own rewrite: a client's
  // structs come in the order they were written, so that one is here already.
  const again = new Set<string>();
  const theirs = (id: Y.ID) => others(id) || again.has(key(id));
  const standsAt = ({ client, clock }: Y.ID, text: string) => {
    for (let offset = 0; offset < text.length; offset++) {
      const id = Y.createID(client, clock + offset);
      const item = itemAt(doc, id);
      if (!item || item.content instanceof Y.ContentDeleted) continue;
      if (!(item.content instanceof Y.ContentString) || item.content.str[id.clock - item.id.clock] !== text[offset] || !theirs(id)) return false;
    }
    return true;
  };
  const inNewNode = (item: Y.Item | undefined) => {
    for (let node = (item?.parent as Y.AbstractType<any> | undefined)?._item; node; node = (node.parent as Y.AbstractType<any>)._item) {
      if (again.has(key(node.id))) return true;
    }
    return false;
  };
  for (const struct of structs.flat()) {
    if (!(struct instanceof Y.Item)) continue;
    const { id, content, rightOrigin, length } = struct;
    const node = content instanceof Y.ContentType && rightOrigin !== null && theirs(rightOrigin);
    const text = content instanceof Y.ContentString && ((rightOrigin !== null && standsAt(rightOrigin, content.str)) || inNewNode(itemAt(doc, id)));
    if (node || text) for (let offset = 0; offset < length; offset++) again.add(key(Y.createID(id.client, id.clock + offset)));
  }
  return again;
}

/** Why units stay unaccounted, for the tests and the README's table. */
export type Unaccounted = "deletes" | "other" | "server-row" | "copy-of-live" | "not-typed" | "node" | "embed" | "budget";

export type NamingPlan = {
  /** The units the plan names, as ranges: the naming row's delete set. Empty when nothing needs naming. */
  named: StrictRange[];
  /** The naming row, or undefined when nothing needs naming. */
  names?: Uint8Array;
  /** Typing that becomes recovery text, in document order: pieces typed into one place are joined. */
  recovered: string;
  /** New typed text of each row that gave typing to `recovered`, by operation ID. */
  typed: Map<string, string>;
  /** The units whose text `recovered` holds, by the operation ID of the row whose typed text gave it. */
  moved: Map<string, StrictRange[]>;
  /** Units no rule accounts for, with the rule's reason: the batch stays refused. */
  unaccounted: { range: StrictRange; why: Unaccounted }[];
  /** The batch with the naming row is predicted to be taken. */
  taken: boolean;
  /** The guard refused the naming row: a range of another Yjs client, or a unit the server state shows live. */
  guard?: "client" | "live";
  /** The batch left something pending on the server's state: the server refuses it for missing dependencies. */
  pending?: boolean;
};

/**
 * After `409 document_update_hides_content`: which hidden units of the batch (`rows`, in order, on the server's state
 * `server` as read) the iPad accounts for, and how (the README, "Sending and refusals", has the table):
 *
 * - another person's unit, or one a row of server state carries, is never named here: only the tracker's rescue, which
 *   is in the batch already, names those;
 * - an own copy (`copiedFrom`, followed back to the first unit the server had) is named when the server had deleted
 *   that unit before the batch, or still shows it after the batch; not when the batch deletes it, which would leave
 *   the text nowhere;
 * - own typing, or a copy of own typing the server never had, is named once its text is found in the typed text of the
 *   row that typed it, as the page showed it or in the order it was typed: that text moves to the recovery text;
 * - an own node is named once every content unit inside it is named, by the batch or here.
 *
 * `doc` is the page as the iPad built it from its body and every stored row in sequence order (`openInOrder`), which
 * keeps deleted content. This iPad's Yjs clients are those of the batch's own rows: a unit the plan may name was
 * inserted by one of them, since what the batch deletes is never named and what arrives deleted is the batch's own. The
 * guard runs before anything is returned (`namingGuard`), or the plan names nothing.
 */
export function planNames(input: { server: Uint8Array; rows: readonly BatchRow[]; doc: Y.Doc; copiedFrom: (id: Y.ID) => Y.ID | undefined }): NamingPlan {
  const { server, rows, doc, copiedFrom } = input;
  const structs = rows.map(({ bytes }) => Y.decodeUpdate(bytes).structs);
  const own = new Set<number>();
  rows.forEach((row, index) => {
    if (row.own) for (const struct of structs[index]!) own.add(struct.id.client);
  });
  const check = hiddenContent(
    server,
    rows.map(({ bytes }) => bytes),
  );
  const empty: NamingPlan = {
    named: [],
    recovered: "",
    typed: new Map(),
    moved: new Map(),
    unaccounted: [],
    taken: !check.refusal && !check.pending,
    pending: check.pending,
  };
  if (check.pending || !check.unnamed.length) return empty;
  const serverState = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(server));
  const serverDs = Y.decodeUpdate(server).ds;
  const inServer = (id: Y.ID) => id.clock < (serverState.get(id.client) ?? 0);

  // Which row inserted each unit: own units are looked up in the rows' own structs.
  const inserted = new Map<number, { clock: number; end: number; row: number }[]>();
  structs.forEach((items, row) => {
    for (const struct of items) {
      if (!(struct instanceof Y.Item)) continue;
      const list = inserted.get(struct.id.client) ?? [];
      list.push({ clock: struct.id.clock, end: struct.id.clock + struct.length, row });
      inserted.set(struct.id.client, list);
    }
  });
  const rowOf = (id: Y.ID) => inserted.get(id.client)?.find(({ clock, end }) => clock <= id.clock && id.clock < end)?.row;

  const unaccounted: NamingPlan["unaccounted"] = [];
  const hidden = new Map<string, { id: Y.ID; reason: HiddenReason }>();
  // The server reports a stored struct's whole range when any unit of it is unnamed: a unit the batch names itself (a
  // deletion the person made, a move's source, a repair's name) is not hidden, and is never recovered again.
  const namedByBatch = (id: Y.ID) => names(check.named, { client: id.client, clock: id.clock, len: 1 });
  for (const { range, reason } of check.unnamed) {
    for (let clock = range.clock; clock < range.clock + range.len; clock++) {
      const id = Y.createID(range.client, clock);
      if (!hidden.has(key(id)) && !namedByBatch(id)) hidden.set(key(id), { id, reason });
    }
  }
  const fail = (id: Y.ID, why: Unaccounted) => unaccounted.push({ range: { client: id.client, clock: id.clock, len: 1 }, why });
  if (hidden.size > MAX_PLAN_UNITS) {
    for (const { id } of hidden.values()) fail(id, "budget");
    return { ...empty, unaccounted: compact(unaccounted), taken: false };
  }

  /** Follows own copies back to the unit first written on this iPad, or to the server's unit it copied (`source`). */
  const rootOf = (id: Y.ID): { root: Y.ID; source?: Y.ID } => {
    let root = id;
    for (let step = 0; step < MAX_CHAIN; step++) {
      const source = copiedFrom(root);
      if (!source) break;
      if (inServer(source)) return { root, source };
      root = source;
    }
    return { root };
  };

  const accounted = new Set<string>();
  /** Own typing to find in typed text: the unit that was typed (`root`: itself, or what it is a copy of) and its row. */
  const typing = new Map<string, { id: Y.ID; root: Y.ID; item: Y.Item; row: number }>();
  const nodes: { id: Y.ID; item: Y.Item }[] = [];
  for (const { id, reason } of hidden.values()) {
    if (reason === "deletes_unnamed") {
      fail(id, "deletes");
      continue;
    }
    if (!own.has(id.client)) {
      fail(id, "other");
      continue;
    }
    const row = rowOf(id);
    if (row === undefined || !rows[row]!.own) {
      fail(id, "server-row");
      continue;
    }
    const item = itemAt(doc, id);
    if (!item) {
      fail(id, "not-typed");
      continue;
    }
    if (item.content instanceof Y.ContentType) {
      nodes.push({ id, item });
      continue;
    }
    const { root, source } = rootOf(id);
    if (source) {
      if (Y.isDeleted(serverDs, source) || !check.deletedAfter(source)) accounted.add(key(id));
      else fail(id, "copy-of-live");
    } else if (!(item.content instanceof Y.ContentString)) fail(id, "embed");
    else {
      const typedBy = rowOf(root);
      if (typedBy === undefined || !rows[typedBy]!.own) fail(id, "not-typed");
      else typing.set(key(id), { id, root, item, row: typedBy });
    }
  }

  // Typing: runs of hidden units side by side in one text node, typed by one row, found in that row's typed text.
  const typed = new Map<number, string>();
  const runs: TypedRun[] = [];
  if (typing.size) {
    const parents = new Set<Y.AbstractType<any>>();
    for (const { item } of typing.values()) parents.add(item.parent as Y.AbstractType<any>);
    const visitText = (text: Y.XmlText) => {
      let run: TypedRun | undefined;
      // Text the batch deleted between two hidden runs (a correction, a cut) leaves them one piece.
      let across = false;
      for (let item = text._start; item; item = item.right) {
        if (!item.countable) continue;
        for (let offset = 0; offset < item.length; offset++) {
          const id = Y.createID(item.id.client, item.id.clock + offset);
          const unit = typing.get(key(id));
          if (!unit) {
            across = item.deleted && namedByBatch(id) && (run !== undefined || across);
            run = undefined;
            continue;
          }
          // Text typed by two rows side by side stays one piece of recovery text.
          if (run?.row !== unit.row) runs.push((run = { row: unit.row, units: [], joined: across || run !== undefined }));
          across = false;
          run!.units.push({ id: unit.id, root: unit.root, text: (item.content as Y.ContentString).str[offset]! });
        }
      }
    };
    // Document order: every node, deleted ones included, depth first.
    const visit = (type: Y.AbstractType<any>) => {
      if (type instanceof Y.XmlText) {
        if (parents.has(type)) visitText(type);
        return;
      }
      for (let item = type._start; item; item = item.right) {
        if (item.content instanceof Y.ContentType) visit(item.content.type);
      }
    };
    for (const type of doc.share.values()) visit(type);
  }
  const found = new Set<TypedRun>();
  if (runs.length) {
    // How often each row's own text shows each character, hidden typing included: not what the batch deleted itself, nor
    // copies of the server's text. A copy counts for the row that typed what it copies.
    const shows = rows.map(() => new Map<string, number>());
    // The same with what the batch deleted itself: all the row wrote. A character written no more often than typed is typing.
    const wrote = rows.map(() => new Map<string, number>());
    structs.forEach((items, index) => {
      for (const struct of items) {
        if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
        for (let offset = 0; offset < struct.length; offset++) {
          const id = Y.createID(struct.id.client, struct.id.clock + offset);
          const { root, source } = rootOf(id);
          const by = root === id ? index : rowOf(root);
          if (source || by === undefined) continue;
          tally(wrote[by]!, struct.content.str[offset]!);
          if (!check.deletedAfter(id) || hidden.has(key(id))) tally(shows[by]!, struct.content.str[offset]!);
        }
      }
    });
    const others = (id: Y.ID) => {
      const row = rowOf(id);
      return inServer(id) || row === undefined || !rows[row]!.own;
    };
    const again = writtenAgain(doc, structs, others);
    // Text the tracker copied, and what stands beside such copies in one insertion with no source of its own: Enter and a
    // join write a line again in one go, so that is a copy too, whose source the tracker gave to equal text typed elsewhere.
    const copied = new Set<string>();
    const unpaired = new Set<string>();
    for (const { id, length } of structs.flat()) {
      const units = Array.from({ length }, (_, offset) => Y.createID(id.client, id.clock + offset));
      const sources = units.map((unit) => copiedFrom(unit));
      if (!sources.some(Boolean)) continue;
      sources.forEach((source, offset) => (source ? copied.add(key(source)) : unpaired.add(key(units[offset]!))));
    }
    // Characters the batch deleted from text it did not type, with no copy the tracker knows: an undo, or Enter and a join in
    // one row, may have written them again anywhere in it.
    const removed = new Set<string>();
    for (const [client, ranges] of check.named.clients) {
      for (const { clock, len } of ranges) {
        for (let at = clock; at < clock + len; at++) {
          const id = Y.createID(client, at);
          const item = copied.has(key(id)) ? undefined : itemAt(doc, id);
          if (item?.content instanceof Y.ContentString && (others(id) || again.has(key(id)) || rootOf(id).source)) removed.add(item.content.str[at - item.id.clock]!);
        }
      }
    }
    const byRow = new Map<number, TypedRun[]>();
    for (const run of runs) byRow.set(run.row, [...(byRow.get(run.row) ?? []), run]);
    for (const [row, list] of byRow) {
      const entered = rows[row]!.typed;
      const times = new Map<string, number>();
      for (let at = 0; at < entered.length; at++) tally(times, entered[at]!);
      // A row that shows a character more often than the person typed it wrote some of them again itself (an undo's
      // rewrite, a copy the tracker missed), and nothing tells which: typed text then proves nothing about them.
      // Text that may be someone else's, written again, must also have been written no more often than typed, or what the
      // person typed and deleted again would stand in for it.
      const provable = (units: TypedRun["units"]) =>
        units.every(({ root, text }) => {
          const entries = times.get(text) ?? 0;
          if (unpaired.has(key(root)) || (shows[row]!.get(text) ?? 0) > entries) return false;
          return !(again.has(key(root)) || removed.has(text)) || (wrote[row]!.get(text) ?? 0) <= entries;
        });
      // Each run as the page showed it first: what this finds, typing out of order elsewhere must not take apart.
      let left = entered;
      for (const run of list) {
        const text = textOf(run);
        const at = left.lastIndexOf(text);
        if (at < 0) continue;
        left = left.slice(0, at) + left.slice(at + text.length);
        found.add(run);
      }
      // If a run is missing, all of the row's hidden typing at once, in the order it was typed: found one after the other,
      // runs can take each other's characters.
      const all = list.flatMap(({ units }) => units);
      const rest = list.every((run) => found.has(run)) || !provable(all) ? undefined : withoutTyped(doc, entered, all);
      if (rest !== undefined) {
        left = rest;
        for (const run of list) found.add(run);
      }
      // Something in the row is not its typing: each run still missing on its own, in the order it was typed.
      for (const run of list) {
        const without = found.has(run) || !provable(run.units) ? undefined : withoutTyped(doc, left, run.units);
        if (without === undefined) continue;
        left = without;
        found.add(run);
      }
      if (list.some((run) => found.has(run))) typed.set(row, left);
    }
  }
  const pieces: { text: string; joined: boolean }[] = [];
  const moved = new Map<string, StrictRange[]>();
  for (const run of runs) {
    if (found.has(run)) {
      pieces.push({ text: textOf(run), joined: run.joined });
      const { operationId } = rows[run.row]!;
      if (!moved.has(operationId)) moved.set(operationId, []);
      for (const { id } of run.units) moved.get(operationId)!.push({ client: id.client, clock: id.clock, len: 1 });
    }
    for (const { id } of run.units) {
      if (found.has(run)) accounted.add(key(id));
      else fail(id, "not-typed");
    }
  }

  // Nodes, deepest first: named once every content unit inside is named by the batch or here.
  const depth = (item: Y.Item) => {
    let count = 0;
    for (let parent = (item.parent as Y.AbstractType<any>)._item; parent; parent = (parent.parent as Y.AbstractType<any>)._item) count++;
    return count;
  };
  nodes.sort((a, b) => depth(b.item) - depth(a.item));
  const covered = (id: Y.ID) => accounted.has(key(id)) || names(check.named, { client: id.client, clock: id.clock, len: 1 }) || !hidden.has(key(id));
  for (const { id, item } of nodes) {
    const type = (item.content as Y.ContentType).type;
    let complete = true;
    for (let child = type._start; child && complete; child = child.right) {
      if (child.parentSub !== null || !CONTENT.has(child.content.getRef())) continue;
      for (let offset = 0; offset < child.length && complete; offset++) {
        complete = covered(Y.createID(child.id.client, child.id.clock + offset));
      }
    }
    if (complete) accounted.add(key(id));
    else fail(id, "node");
  }

  const ids = [...hidden.values()].filter(({ id }) => accounted.has(key(id))).map(({ id }) => id);
  const named = rangesOf(ids);
  const row = named.length ? namingUpdate(named) : undefined;
  const guard = namingGuard({ server, rows, named });
  if (guard) return { ...empty, unaccounted: compact(unaccounted), taken: false, guard };
  let recovered = "";
  for (const { text, joined } of pieces) recovered += recovered && !joined ? `\n${text}` : text;
  const rowTyped = new Map([...typed].map(([index, text]) => [rows[index]!.operationId, text]));
  let taken = false;
  if (!unaccounted.length) {
    const again = hiddenContent(server, [...rows.map(({ bytes }) => bytes), ...(row ? [row] : [])]);
    taken = !again.refusal && !again.pending;
  }
  return { named, names: row, recovered, typed: rowTyped, moved, unaccounted: compact(unaccounted), taken };
}

/**
 * The guard on a naming row, run on the rows as they will be sent: every unit it names was inserted by one of the
 * batch's own rows (`BatchRow.own`: an editor row that carries no server state, as the journal marks it while the row is
 * unacknowledged), so it is this iPad's own text and no other person's, nor text the server lost that this iPad sends
 * back (`client`); and every unit it names is deleted in the server's state as read (`server`) with the batch applied
 * (`live`). A naming row that named a live unit, or another person's, would itself delete text: the sender writes none
 * and falls back instead.
 */
export function namingGuard(input: { server: Uint8Array; rows: readonly Pick<BatchRow, "bytes" | "own">[]; named: readonly StrictRange[] }): "client" | "live" | undefined {
  const { server, rows, named } = input;
  if (!named.length) return undefined;
  // What the batch's own rows inserted, per client, as sorted and merged clock ranges.
  const inserted = new Map<number, { clock: number; end: number }[]>();
  for (const row of rows) {
    if (!row.own) continue;
    for (const struct of Y.decodeUpdate(row.bytes).structs) {
      if (!(struct instanceof Y.Item)) continue;
      const list = inserted.get(struct.id.client) ?? [];
      list.push({ clock: struct.id.clock, end: struct.id.clock + struct.length });
      inserted.set(struct.id.client, list);
    }
  }
  for (const list of inserted.values()) {
    list.sort((a, b) => a.clock - b.clock);
    let write = 0;
    for (const range of list) {
      const last = list[write - 1];
      if (last && range.clock <= last.end) last.end = Math.max(last.end, range.end);
      else list[write++] = { ...range };
    }
    list.length = write;
  }
  const insertedByOwn = ({ client, clock, len }: StrictRange) => (inserted.get(client) ?? []).some((range) => range.clock <= clock && clock + len <= range.end);
  if (!named.every(insertedByOwn)) return "client";
  const check = hiddenContent(
    server,
    rows.map(({ bytes }) => bytes),
  );
  for (const { client, clock, len } of named) {
    for (let offset = 0; offset < len; offset++) if (!check.deletedAfter(Y.createID(client, clock + offset))) return "live";
  }
  return undefined;
}

function compact(list: NamingPlan["unaccounted"]): NamingPlan["unaccounted"] {
  const sorted = [...list].sort((a, b) => a.range.client - b.range.client || a.range.clock - b.range.clock);
  const out: NamingPlan["unaccounted"] = [];
  for (const entry of sorted) {
    const last = out[out.length - 1];
    if (last && last.why === entry.why && last.range.client === entry.range.client && last.range.clock + last.range.len === entry.range.clock) last.range.len += entry.range.len;
    else out.push({ range: { ...entry.range }, why: entry.why });
  }
  return out;
}

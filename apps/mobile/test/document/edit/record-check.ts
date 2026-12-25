import * as Y from "yjs";
import type { DocumentJournal, JournalEntry } from "../../../src/document/edit/journal";
import { decodeRecord, encodeRecord, joinRecords, UNKNOWN, type RowRecord } from "../../../src/document/edit/record";
import type { DocumentSessions } from "../../../src/document/edit/session";
import type { Edit } from "../../../src/document/input/protocol";
import type { UnitRange } from "../../../src/reuse/document";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../../src/storage";
import { idOf, idsOf, shownBy } from "./record-fixture";

/** What an update inserts and deletes. `shows`: each unit it inserts that shows text, with the character. */
type Content = { shows: Map<string, string>; inserts: UnitRange[]; deletes: UnitRange[] };

function contentOf(bytes: Uint8Array): Content {
  const { structs, ds } = Y.decodeUpdate(bytes);
  const content: Content = { shows: new Map(), inserts: [], deletes: [] };
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue;
    const { client, clock } = struct.id;
    content.inserts.push({ client, clock, len: struct.length });
    if (struct instanceof Y.Item && struct.content instanceof Y.ContentString) {
      for (const [offset, character] of shownBy(struct).entries()) content.shows.set(idOf(client, clock + offset), character);
    }
  }
  ds.clients.forEach((ranges, client) => content.deletes.push(...ranges.map(({ clock, len }) => ({ client, clock, len }))));
  return content;
}

/** Whether some ranges cover another one whole. */
function covers(ranges: readonly UnitRange[], { client, clock, len }: UnitRange): boolean {
  let at = clock;
  for (const range of ranges.filter((range) => range.client === client).sort((a, b) => a.clock - b.clock)) {
    if (range.clock > at) break;
    at = Math.max(at, range.clock + range.len);
  }
  return at >= clock + len;
}

/**
 * What is wrong with the record of a row, given what its bytes hold: the units it names have to be the row's own, or
 * units `known` says exist, and to show the row's typed text. `typed` is undefined for a row the server has.
 */
function disagreements(record: RowRecord, content: Content, typed: string | undefined, known: (range: UnitRange) => boolean, told: boolean): string[] {
  const faults: string[] = [];
  const say = (what: string, range?: UnitRange) => faults.push(range ? `${what} ${range.client}:${range.clock}+${range.len}` : what);
  let at = 0;
  for (const range of record.typed) {
    if (range.clock >= 0 && !covers(content.inserts, range)) say("typed, but not by this row:", range);
    if (range.clock === UNKNOWN && record.complete) say("unknown text in a complete record");
    for (const id of idsOf(range)) {
      const shows = content.shows.get(id);
      if (typed !== undefined && shows !== undefined && shows !== typed[at]) say(`${id} shows ${JSON.stringify(shows)}, not ${JSON.stringify(typed[at])}`);
      at++;
    }
  }
  if (typed !== undefined && at !== typed.length) say(`${at} units for ${typed.length} typed characters`);
  for (const range of [...record.copies, ...record.gone]) {
    if (!known(range)) say("a copy nobody has:", range);
    if (!known({ ...range.source, len: range.len })) say("a source nobody has:", { ...range.source, len: range.len });
  }
  for (const range of record.gone) if (!covers(content.deletes, range)) say("gone, but not deleted by this row:", range);
  for (const range of record.moved) if (!covers(content.inserts, range)) say("moved, but not typed by this row:", range);
  for (const range of record.back) if (!covers(record.copies, range)) say("brought back, but no copy:", range);
  // A row of server state claims nothing: its kind says that none of it was typed here.
  if (told && record.complete && record.kind !== "server") {
    const ranges = [...record.typed, ...record.copies, ...record.moved, ...content.deletes];
    for (const id of content.shows.keys()) {
      const [client, clock] = id.split(":").map(Number);
      if (!covers(ranges, { client: client!, clock: clock!, len: 1 })) say(`the row wrote ${id} and does not tell what it is`);
    }
  }
  return faults;
}

/** A row a test put in the replica with no edit behind it (`untold`). */
const UNTOLD = "written by the test itself";
/** The plan compares text, and took something for typing that the records say is not: the faults step C is for. */
const PLAN = "a naming plan by text that the records do not bear out";

/** A row the session or a test queued, as it was handed over. */
type Queued = { content: Content; typed: string; record: RowRecord; why?: string };

/** What a watch counted: rows by the kind of their record, and those whose record is not complete by the reason. */
export type RecordCounts = { rows: number; complete: number; bytes: number; kinds: Record<string, number>; incomplete: Record<string, number> };
export const recordCounts = (): RecordCounts => ({ rows: 0, complete: 0, bytes: 0, kinds: {}, incomplete: {} });
export function describeRecords({ rows, complete, bytes, kinds, incomplete }: RecordCounts): string {
  const share = ((100 * (rows - complete)) / rows).toFixed(2);
  return `Records: ${rows} rows ${JSON.stringify(kinds)}, ${(bytes / rows).toFixed(1)} bytes each; not complete: ${rows - complete} (${share} %) ${JSON.stringify(incomplete)}`;
}

/**
 * Watches the records of one iPad's rows of a page, across its launches: every row on disk has the record of what was
 * queued in it, one that agrees with its bytes and its typed text, and is complete unless one of the known reasons says
 * why not. `counts` counts each row once, as it was first found.
 *
 * `told: false`: the rows are written with Yjs alone, and their records tell the typed text and nothing else.
 */
export class RecordWatch {
  /** Per client, the clock up to which anything of the page was ever on this iPad. */
  private known = new Map<number, number>();
  /** The same of the server's full states that the sender read, which it opens unsent edits on when no body is stored. */
  private read = new Map<number, number>();
  private queued: Queued[] = [];
  private counted = new Set<string>();
  private contents = new Map<string, Content>();
  private edits: readonly Edit[] = [];

  constructor(
    private counts: RecordCounts,
    private options: { told?: boolean } = {},
  ) {}

  /** Notes what each launch queues for the page, and which edits of the input view wrote it. */
  watch(launch: { drafts: { journal: DocumentJournal }; sessions?: DocumentSessions }, pageId = "p") {
    const { journal } = launch.drafts;
    const queue = journal.queue.bind(journal);
    journal.queue = (entry, admit, repair) => {
      if (entry.pageId === pageId) this.note(entry);
      return queue(entry, admit, repair);
    };
    const queueRead = journal.queueRead.bind(journal);
    journal.queueRead = (id, read, entries, admit) => {
      if (id === pageId) for (const entry of entries) this.note(entry);
      return queueRead(id, read, entries, admit);
    };
    const queueBody = journal.queueBody.bind(journal);
    journal.queueBody = (id, body, admit) => {
      const apply = () => {
        const entries = body.apply();
        if (id === pageId) for (const entry of entries) this.note(entry);
        return entries;
      };
      return queueBody(id, { ...body, apply }, admit);
    };
    const { sessions } = launch;
    if (!sessions) return;
    const open = sessions.open.bind(sessions);
    sessions.open = (id, send) => {
      const pane = open(id, send);
      const receive = pane.receive.bind(pane);
      pane.receive = (event) => {
        this.edits = event.type === "edits" ? event.edits.map(({ edit }) => edit) : [];
        try {
          receive(event);
        } finally {
          this.edits = [];
        }
      };
      return pane;
    };
  }

  private note({ update, typed, record }: JournalEntry) {
    this.queued.push({ content: contentOf(update), typed, record, why: record.complete ? undefined : this.reason(record, typed) });
  }

  /** Why what is being queued has no complete record; undefined for no reason the README knows. */
  private reason({ kind }: RowRecord, typed: string): string | undefined {
    if (kind !== "edit") return undefined;
    if (!this.edits.length) return UNTOLD;
    const types = new Set(this.edits.map(({ type }) => type));
    if (types.has("undo") || types.has("redo")) return "undo or redo";
    const over = this.edits.some((edit) => edit.type === "replace" || (edit.type === "paste" && edit.range.from.offset !== edit.range.to.offset));
    if (over) return "typed over a selection";
    return !typed && this.edits.some((edit) => "text" in edit) ? "refused, and left a change behind" : undefined;
  }

  /** Notes a full state of the page that the sender read. Only the rows of a page with no stored body may name it. */
  senderRead(update: Uint8Array) {
    this.see(update, this.read);
  }

  private see(update: Uint8Array, seen = this.known) {
    try {
      for (const [client, clock] of Y.parseUpdateMeta(update).to) seen.set(client, Math.max(clock, seen.get(client) ?? 0));
    } catch {
      // Some tests store a row that cannot be read.
    }
  }

  /** What is wrong with the records on disk now. */
  check(replica: Pick<Replica, "readSnapshot">, pageId = "p"): Promise<string[]> {
    return replica.readSnapshot((tx) => this.found(tx, pageId));
  }

  /**
   * Checks the records at the end of every write of a replica, where it commits: a kill leaves what one of its writes
   * committed, and nothing in between. Returns what was wrong since the last call.
   */
  checkWrites(replica: Pick<Replica, "write">, pageId = "p"): () => string[] {
    const faults: string[] = [];
    const write = replica.write.bind(replica);
    const found = (tx: ReadTransaction) => this.found(tx, pageId);
    replica.write = <T>(run: (tx: WriteTransaction) => Task<T>) =>
      write(function* (tx) {
        const result = yield* run(tx);
        for (const fault of yield* found(tx)) faults.push(`after a write, ${fault}`);
        return result;
      });
    return () => faults.splice(0);
  }

  private *found(tx: ReadTransaction, pageId: string): Task<string[]> {
    const rows = yield* tx.all<{
      id: string;
      bytes: Uint8Array;
      written: Uint8Array | null;
      origin: string;
      edit: number;
      server: number;
      typed: string | null;
    }>(
      `SELECT u.operation_id AS id, u.bytes, u.written, u.origin, e.operation_id IS NOT NULL AS edit, coalesce(e.server, 0) AS server, e.typed
       FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
       WHERE u.page_id = ? ORDER BY u.sequence`,
      [pageId],
    );
    const [body] = yield* tx.all<{ body: Uint8Array | null }>("SELECT body FROM download_pages WHERE page_id = ?", [pageId]);
    if (body?.body) this.see(body.body);
    for (const { bytes } of rows) this.see(bytes);
    const known = ({ client, clock, len }: UnitRange) =>
      clock + len <= Math.max(this.known.get(client) ?? 0, body?.body ? 0 : (this.read.get(client) ?? 0));
    const faults: string[] = [];
    for (const { id, bytes, written, origin, edit, server, typed } of rows) {
      const say = (what: string) => faults.push(`row ${id}: ${what}`);
      if (origin === "remote") {
        if (written) say("a remote row has a record");
        continue;
      }
      // A draft row has none; nor has a row the server has, unless an editor wrote it.
      if (!edit && !written && !this.counted.has(id)) continue;
      const record = decodeRecord(written, edit ? typed! : undefined);
      if (!record) {
        say(written ? "its record cannot be read" : "no record");
        continue;
      }
      const key = `${id}:${bytes.length}`;
      let content = this.contents.get(key);
      if (!content) this.contents.set(key, (content = contentOf(bytes)));
      for (const fault of disagreements(record, content, edit ? typed! : undefined, known, this.options.told !== false)) say(fault);
      if (edit && !!server !== (record.kind === "server")) say(`a ${record.kind} record on a row ${server ? "with" : "without"} the server's mark`);
      const why = record.kind === "server" ? undefined : record.kind === "naming" ? PLAN : this.compare(record, content, edit ? typed! : undefined, say);
      if (this.counted.has(id)) continue;
      this.counted.add(id);
      this.counts.rows++;
      this.counts.bytes += written!.length;
      this.counts.kinds[record.kind] = (this.counts.kinds[record.kind] ?? 0) + 1;
      if (record.complete) this.counts.complete++;
      else {
        const reason = why ?? "nothing told it";
        if (!why) say(`its record is not complete, for no known reason: ${JSON.stringify(record)}`);
        this.counts.incomplete[reason] = (this.counts.incomplete[reason] ?? 0) + 1;
      }
    }
    return faults;
  }

  /** Compares a row's record with those of what was queued in it; returns why it is not complete. */
  private compare(record: RowRecord, content: Content, typed: string | undefined, say: (what: string) => void): string | undefined {
    const parts = this.queued.filter(
      ({ content: { inserts, deletes } }) =>
        inserts.length + deletes.length > 0 &&
        inserts.every((range) => covers(content.inserts, range)) &&
        deletes.every((range) => covers(content.deletes, range)),
    );
    if (!parts.length) return record.kind === "edit" ? UNTOLD : undefined;
    // A repair that only deletes is queued again by the next launch when a kill came before its row was written: one
    // deletion of the same units, not two.
    const deletions = new Set<string>();
    const again = ({ content: { inserts }, record: queued }: Queued) => {
      const key = JSON.stringify(queued);
      return !inserts.length && (deletions.has(key) || !deletions.add(key));
    };
    const joined = joinRecords(parts.filter((part) => !again(part)))!;
    const before = parts.map((part) => part.typed).join("");
    const why = parts.find((part) => part.why)?.why;
    if (Buffer.compare(encodeRecord(joined)!, encodeRecord(record)!) === 0) return why;
    // A naming plan took typing out of the row: what left `typed` is in `moved`, and nothing else changed.
    if (typed === undefined ? record.moved.length || !record.complete : typed !== before) {
      if (!record.complete) return why ?? PLAN;
      const units = (ranges: readonly UnitRange[]) => ranges.filter(({ clock }) => clock >= 0).flatMap(idsOf);
      const left = new Set([...units(record.typed), ...units(record.moved)]);
      const all = units(joined.typed);
      if (left.size !== all.length || all.some((unit) => !left.has(unit))) say("what left the typed text is not what became recovery text");
      return why;
    }
    if (joined.complete && !record.complete) return "merged with a naming row";
    say(`its record is not the one of what was queued in it:\n  ${JSON.stringify(record)}\n  ${JSON.stringify(joined)}`);
    return why;
  }
}

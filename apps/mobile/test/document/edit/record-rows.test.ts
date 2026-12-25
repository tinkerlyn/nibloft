import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DocumentDrafts } from "../../../src/document/drafts";
import { endDocumentAccess, moveTypedToRecovery, readRecoveredText, reconcileDocumentRows, serverStateFirst } from "../../../src/document/edit/access";
import {
  acknowledgeDocumentEdits,
  appendDocumentEdit,
  discardDocumentEdits,
  mergeUndispatched,
  prependDocumentEdit,
  readPendingRows,
  readRecords,
  renumberDocumentEdit,
  type JournalEntry,
} from "../../../src/document/edit/journal";
import { emptyRecord, encodeRecord, joinRecords, RECORD_LIMIT, type RowRecord } from "../../../src/document/edit/record";
import { content } from "../../../src/document/input/prototypeDocument";
import type { Edit } from "../../../src/document/input/protocol";
import { appendDocumentUpdate, type Replica } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { catalog, generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { contentDocument, point } from "./helpers";
import { recordingEditor, type Attempt } from "./record-fixture";

/** What becomes of a row's record in the replica: it is there when the row is, and goes wherever the row's bytes go. */

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** Every statement that changes the replica from now on, with what it binds. */
type Statement = { sql: string; args: readonly unknown[] };

async function setup() {
  const root = makeTestTempDir("nibloft-record-rows-");
  cleanup.push(() => removeTestTempDir(root));
  const statements: Statement[] = [];
  const traced: typeof nodeSql = {
    ...nodeSql,
    async open(directory) {
      const connection = await nodeSql.open(directory);
      return {
        ...connection,
        run: (sql, args) => {
          statements.push({ sql, args: args ?? [] });
          return connection.run(sql, args);
        },
      };
    },
  };
  const replica = await new ReplicaManager(traced, nodeFiles(root)).open(identity);
  cleanup.push(() => replica.close());
  await catalog(replica, [space(), page("p"), page("q")]);
  statements.length = 0;
  let last = 0;
  const newId = () => `row-${++last}`;
  return { replica, statements, newId, drafts: new DocumentDrafts(replica, () => true, newId) };
}

/** The rows of an editor's own edits, on a page that says "The first line" and "The second line". */
function typist() {
  const attempts: Attempt[] = [];
  const doc = contentDocument([content.paragraph(null, "The first line"), content.paragraph(null, "The second line")], 7);
  const base = Y.encodeStateAsUpdate(doc);
  const page = recordingEditor(doc, (attempt) => attempts.push(attempt));
  cleanup.push(() => page.destroy());
  return {
    base,
    get doc() {
      return page.context.doc;
    },
    row(edit: (ref: (index: number) => string) => Edit): JournalEntry {
      page.pause();
      expect(page.batch(edit((index) => page.replica.blocks[index]!.ref)).acks).toMatchObject([{ status: "applied" }]);
      const { updates, typed, record } = attempts.at(-1)!;
      return { pageId: "p", session: "session", generation, update: Y.mergeUpdates(updates), typed, record };
    },
  };
}
const type =
  (text: string, line = 0) =>
  (ref: (index: number) => string): Edit => ({ type: "insert", at: point(ref(line), 3), text });
const enter = (ref: (index: number) => string): Edit => ({ type: "split", at: point(ref(0), 6) });

const records = async (replica: Replica) => (await replica.readSnapshot((tx) => readRecords(tx, "p"))).map(({ record }) => record);
const written = (replica: Replica) =>
  replica.read<{ operation_id: string; written: Uint8Array | null }>("SELECT operation_id, written FROM document_updates ORDER BY sequence");
/** Each row with what has to stay together: its ID, its bytes and its record. */
const wholeRows = async (replica: Replica) =>
  (
    await replica.read<{ operation_id: string; bytes: Uint8Array; written: Uint8Array | null }>(
      "SELECT operation_id, bytes, written FROM document_updates WHERE page_id = 'p' ORDER BY sequence",
    )
  ).map(({ operation_id, ...row }) => [operation_id, row] as const);
const append = async ({ replica, newId }: Awaited<ReturnType<typeof setup>>, ...entries: JournalEntry[]) => {
  const ids = entries.map(newId);
  await replica.write(function* (tx) {
    for (const [index, entry] of entries.entries()) yield* appendDocumentEdit(tx, { ...entry, operationId: ids[index]! });
  });
  return ids;
};

describe("a row's record on disk", () => {
  it("is written by the statement that writes the row's bytes, and reads back as it was", async () => {
    const d = await setup();
    const t = typist();
    const [typed, split] = [t.row(type("new ")), t.row(enter)];
    await Promise.all([d.drafts.journal.queue(typed), d.drafts.journal.queue(split)]);
    expect(await records(d.replica)).toEqual([typed.record, split.record]);
    expect(typed.record).toMatchObject({ complete: true, typed: [{ len: 4 }] });
    expect(split.record.copies).not.toEqual([]);
    const touching = d.statements.filter(({ sql }) => sql.includes("document_updates"));
    expect(touching.map(({ sql, args }) => [sql.replace(/\s+/g, " "), args])).toEqual(
      [typed, split].map((row, index) => [
        "INSERT INTO document_updates(page_id, operation_id, bytes, origin, acknowledged, written) VALUES (?, ?, coalesce(?, x''), ?, ?, ?)",
        ["p", `row-${index + 1}`, row.update, "local", 0, encodeRecord(row.record)],
      ]),
    );
  });

  it("is none for a draft's row and for a row of the server's, whose statement is the one it was before there were records", async () => {
    const { replica, statements, newId } = await setup();
    const { update } = typist().row(type("new "));
    await replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: newId(), bytes: update, origin: "local" });
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: newId(), bytes: update, origin: "remote" });
    });
    expect((await written(replica)).map((row) => row.written)).toEqual([null, null]);
    const statement = "INSERT INTO document_updates(page_id, operation_id, bytes, origin, acknowledged) VALUES (?, ?, coalesce(?, x''), ?, ?)";
    expect(statements.filter(({ sql }) => sql.includes("document_updates")).map(({ sql }) => sql.replace(/\s+/g, " "))).toEqual([statement, statement]);
  });

  it("is none when it would take more than 64 KiB: the row is written, and counts as one nothing is known of", async () => {
    const d = await setup();
    const row = typist().row(type("new "));
    // Pieces that lie apart in no order, so that none can be joined with the next.
    const typed = Array.from({ length: 20_000 }, (_, index) => ({ client: 7, clock: 1_000_000 + ((index * 7_919) % 20_000) * 90, len: 1 }));
    const long: JournalEntry = { ...row, typed: "x".repeat(typed.length), record: { ...emptyRecord(), typed } };
    expect(encodeRecord(long.record)).toBeUndefined();
    await append(d, row, long);
    expect((await written(d.replica)).map((stored) => stored.written?.length ?? null)).toEqual([encodeRecord(row.record)!.length, null]);
    expect(await records(d.replica)).toEqual([row.record, undefined]);
    // Merged with one that has a record, it is unknown text.
    await d.replica.write((tx) => mergeUndispatched(tx, "p", d.newId));
    const [merged] = await records(d.replica);
    expect(merged).toMatchObject({ complete: false });
    expect(encodeRecord(merged!)!.length).toBeLessThan(RECORD_LIMIT);
  });

  it("joins those of the rows that are merged, in their order", async () => {
    const d = await setup();
    const t = typist();
    const rows = [t.row(type("one ")), t.row(enter), t.row(type("two ", 1)), t.row(() => ({ type: "undo" })), t.row(type("three ", 1))];
    await append(d, ...rows);
    expect(await d.replica.write((tx) => mergeUndispatched(tx, "p", d.newId))).toBe(1);
    const [row] = await d.replica.readSnapshot((tx) => readPendingRows(tx, "p"));
    expect(row!.typed).toBe(rows.map(({ typed }) => typed).join(""));
    expect(await records(d.replica)).toEqual([joinRecords(rows)]);
    expect((await records(d.replica))[0]).toMatchObject({ kind: "edit", complete: true });
  });

  it("stays with a row the merge leaves alone, and a naming row merged with typing makes one that is not complete", async () => {
    const d = await setup();
    const t = typist();
    const [sent, kept, naming, typed] = [
      t.row(type("sent ")),
      t.row(type("kept ")),
      { ...t.row(type("x")), typed: "", record: emptyRecord("naming") },
      t.row(type("more ")),
    ];
    const ids = await append(d, sent, kept, naming, typed);
    expect(await d.replica.write((tx) => mergeUndispatched(tx, "p", d.newId, undefined, new Set([ids[0]!])))).toBe(1);
    const [first, second] = await records(d.replica);
    expect(first).toEqual(sent.record);
    expect(second).toMatchObject({ kind: "edit", complete: false });
  });

  it("stays with the bytes under a new ID, in a new restore generation, and once the server has them", async () => {
    const d = await setup();
    const t = typist();
    const rows = [t.row(type("one ")), t.row(enter)];
    const [first, second] = await append(d, ...rows);
    const before = await wholeRows(d.replica);
    await d.replica.write((tx) => renumberDocumentEdit(tx, "p", first!, "again"));
    expect(await wholeRows(d.replica)).toEqual([["again", before[0]![1]], before[1]]);
    await d.replica.write((tx) => acknowledgeDocumentEdits(tx, "p", ["again"]));
    expect(await wholeRows(d.replica)).toEqual([["again", before[0]![1]], before[1]]);
    await d.replica.write((tx) =>
      reconcileDocumentRows(tx, "p", Y.mergeUpdates([t.base, rows[0]!.update]), { session: "later", generation: "d".repeat(32) }, () => "restored"),
    );
    const after = await wholeRows(d.replica);
    expect(after.at(-1)).toEqual(["restored", before[1]![1]]);
    expect(after.map(([id]) => id)).not.toContain(second);
  });

  it("goes along when a repair is put ahead of the rows, and when the rows take a new order", async () => {
    const d = await setup();
    const t = typist();
    const lost = { ...t.row(type("lost ")), typed: "", record: emptyRecord("server") };
    const typed = [t.row(type("one ")), t.row(enter)];
    const ids = await append(d, ...typed);
    const before = await wholeRows(d.replica);
    await d.replica.write((tx) => prependDocumentEdit(tx, { ...lost, operationId: "repair" }));
    const rows = await wholeRows(d.replica);
    expect(rows).toEqual([["repair", { bytes: lost.update, written: encodeRecord(lost.record)! }], ...before]);
    // A row of server state between the person's rows goes ahead of them (`serverStateFirst`).
    const late = { ...t.row(type("late ")), typed: "", record: emptyRecord("server"), server: true };
    await append(d, late);
    expect(await d.replica.write((tx) => serverStateFirst(tx, "p", { session: "session", generation }))).toBe(true);
    const moved = await wholeRows(d.replica);
    expect(moved.map(([id]) => id)).toEqual(["repair", "row-3", ...ids]);
    expect(new Map(moved)).toEqual(new Map([...rows, ["row-3", { bytes: late.update, written: encodeRecord(late.record)! }]]));
  });

  it("changes with the typed text, in one write, when typing becomes recovery text", async () => {
    const d = await setup();
    const t = typist();
    const [one, two] = [t.row(type("one ")), t.row(type("two "))];
    const [first] = await append(d, one, two);
    const record: RowRecord = { ...one.record, typed: [], moved: one.record.typed };
    await expect(
      d.replica.write(function* (tx) {
        yield* moveTypedToRecovery(tx, "p", new Map([[first!, { text: "", record }]]), "one ");
        throw new Error("killed");
      }),
    ).rejects.toThrow("killed");
    expect(await records(d.replica)).toEqual([one.record, two.record]);
    await d.replica.write((tx) => moveTypedToRecovery(tx, "p", new Map([[first!, { text: "", record }]]), "one "));
    expect(await d.replica.readSnapshot((tx) => readRecoveredText(tx, "p"))).toBe("one ");
    expect((await d.replica.readSnapshot((tx) => readPendingRows(tx, "p"))).map(({ typed }) => typed)).toEqual(["", "two "]);
    expect(await records(d.replica)).toEqual([record, two.record]);
  });

  it.each([
    ["is discarded", (tx) => discardDocumentEdits(tx, "p")],
    ["becomes recovery text at the end of access", (tx) => endDocumentAccess(tx, "p")],
  ] as [string, (tx: Parameters<Parameters<Replica["write"]>[0]>[0]) => ReturnType<typeof discardDocumentEdits>][])(
    "goes with a row that %s",
    async (_, end) => {
      const d = await setup();
      const t = typist();
      await append(d, t.row(type("one ")), t.row(enter));
      await d.replica.write(end);
      expect(await d.replica.read("SELECT 1 FROM document_updates WHERE written IS NOT NULL")).toEqual([]);
      expect(await d.replica.read("SELECT 1 FROM document_edits")).toEqual([]);
    },
  );
});

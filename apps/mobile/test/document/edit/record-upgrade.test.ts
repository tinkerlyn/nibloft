import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recorded } from "../../../src/document/edit/record";
import { mergeUndispatched, readPendingRows, readRecords } from "../../../src/document/edit/journal";
import { documentRecordMigration } from "../../../src/document/edit/migration";
import { recoveryUpdate } from "../../../src/document/edit/access";
import { releaseDocumentEdits } from "../../../src/policy/document-access";
import { acknowledgeDocumentUpdate, appendDocumentUpdate, type Replica } from "../../../src/storage";
import { storageTransaction } from "../../../src/storage/transaction";
import { searchLinkTitlesMigration } from "../../../src/search/migration";
import { databaseCopyMigration } from "../../../src/database/model/copyState";
import { rowKeysMigration } from "../../../src/database/model/rowKeys";
import { sectionFoldsMigration } from "../../../src/database/presentation/folds";
import { commentFilesMigration, commentUploadsMigration } from "../../../src/discussion/migration";
import { pageFilesMigration } from "../../../src/database/files/page/store";
import { pageWatchingMigration } from "../../../src/notices/watching/store";
import { pageLinkListsMigration } from "../../../src/pageLinks/store";
import { manyRowsMigration } from "../../../src/database/manyRows/command";
import { watchedViewsMigration } from "../../../src/notices/watching/views/store";
import { lastTabMigration } from "../../../src/database/presentation/lastTab";
import { rowActivityMigration } from "../../../src/database/model/rowActivityStore";
import { sectionViewsMigration } from "../../../src/database/model/sectionViewsStore";
import { relatedGroupsMigration } from "../../../src/database/model/relatedGroupsStore";
import { replicaMigrations } from "../../../src/storage/migrations";
import { page } from "../../downloads/fixtures";
import { cleanup } from "./access-fixture";
import { build11, legacyDevice } from "./legacy-device";
import { author } from "./session-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const updates = (replica: Replica) =>
  replica.read("SELECT sequence, page_id, operation_id, bytes, origin, acknowledged FROM document_updates ORDER BY sequence");
const detached = (replica: Replica) => replica.read("SELECT sequence, page_id, operation_id, bytes FROM sync_detached_updates ORDER BY sequence");
const columns = async (replica: Replica, table: string) =>
  (await replica.read<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).map(({ name }) => name);
const newest = replicaMigrations.slice(0, replicaMigrations.indexOf(documentRecordMigration));

describe("migration 608, the records of editor rows", () => {
  it("comes after every migration of the build before it, and only the search's 403, the database's 506 to 515, the watchers' 1201 and 1202, the page links' 802 and the many rows' 803 after it", () => {
    expect(replicaMigrations.slice(newest.length)).toEqual([documentRecordMigration, searchLinkTitlesMigration, databaseCopyMigration, rowKeysMigration, sectionFoldsMigration, relatedGroupsMigration, lastTabMigration, rowActivityMigration, sectionViewsMigration, pageFilesMigration, pageWatchingMigration, watchedViewsMigration, commentFilesMigration, commentUploadsMigration, pageLinkListsMigration, manyRowsMigration]);
  });

  it("keeps every row of a replica of build 11, a sent draft, an unsent one and recovery text, and each has no record", async () => {
    const d = await legacyDevice(build11);
    expect(await columns(d.replica, "document_updates")).not.toContain("written");
    const sent = await d.createPage("Sent line");
    const unsent = await d.createPage("Unsent line");
    await d.replica.write(function* (tx) {
      for (const { operation_id } of yield* tx.all<{ operation_id: string }>("SELECT operation_id FROM document_updates WHERE page_id = ?", [sent])) {
        yield* acknowledgeDocumentUpdate(tx, sent, operation_id);
      }
      yield* appendDocumentUpdate(tx, { pageId: sent, operationId: "from-the-web", bytes: author().append("remote"), origin: "remote" });
      yield* storageTransaction(tx).runInternal(
        { table: "sync_detached_updates", key: "gone" },
        "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, ?, ?)",
        ["gone", "recovered-text", recoveryUpdate("Kept words")],
      );
    });
    const [before, kept] = [await updates(d.replica), await detached(d.replica)];
    expect(before.length).toBeGreaterThan(1);
    expect(kept).toHaveLength(1);
    await d.upgrade();
    expect(await updates(d.replica)).toEqual(before);
    expect(await detached(d.replica)).toEqual(kept);
    expect(await d.replica.read("SELECT operation_id FROM document_updates WHERE written IS NOT NULL")).toEqual([]);
    expect(await d.replica.read("SELECT operation_id FROM sync_detached_updates WHERE ended <> 0")).toEqual([]);
    const records = await d.replica.readSnapshot((tx) => readRecords(tx, unsent));
    expect(records.length).toBeGreaterThan(0);
    expect(records.every(({ record }) => record === undefined)).toBe(true);
    // The upgrade also locks recovery text of an earlier build until access to its page is confirmed (migration 104).
    expect(await d.recovered("gone")).toBeUndefined();
    await d.replica.write((tx) => releaseDocumentEdits(tx, "gone"));
    expect(await d.recovered("gone")).toBe("Kept words");
    // A draft saved and sent after the upgrade writes no record either: only the editor does.
    await d.drafts.save(unsent, "Unsent line and more");
    expect(await d.replica.read("SELECT operation_id FROM document_updates WHERE written IS NOT NULL")).toEqual([]);
  });

  it("keeps every editor row of the build before it, which merge and are sent as rows with no record", async () => {
    const d = await legacyDevice(newest);
    expect(await columns(d.replica, "document_edits")).toContain("server");
    expect(await columns(d.replica, "document_updates")).not.toContain("written");
    await d.publish([page("p")]);
    const typist = author(77);
    cleanup.push(async () => typist.destroy());
    const rows = ["one", "two", "three"].map((typed) => ({ operationId: d.newId(), typed, bytes: typist.append(typed) }));
    await d.replica.write(function* (tx) {
      for (const { operationId, typed, bytes } of rows) {
        // The statements of that build's journal.
        yield* storageTransaction(tx).runInternal(
          { table: "document_updates", key: "p" },
          "INSERT INTO document_updates(page_id, operation_id, bytes, origin, acknowledged) VALUES (?, ?, coalesce(?, x''), ?, ?)",
          ["p", operationId, bytes, "local", 0],
        );
        yield* tx.run(
          { table: "document_edits", key: "p" },
          "INSERT INTO document_edits(operation_id, page_id, session, generation, typed) VALUES (?, ?, ?, ?, ?)",
          [operationId, "p", "session", d.generation(), typed],
        );
      }
    });
    const before = await updates(d.replica);
    const pending = await d.replica.readSnapshot((tx) => readPendingRows(tx, "p"));
    await d.upgrade();
    expect(await updates(d.replica)).toEqual(before);
    expect(await d.replica.readSnapshot((tx) => readPendingRows(tx, "p"))).toEqual(pending);
    const records = await d.replica.readSnapshot((tx) => readRecords(tx, "p"));
    expect(records).toEqual(rows.map(({ operationId, typed }) => ({ operationId, typed, record: undefined })));
    expect(recorded(records.map(({ record }) => record))).toBe(false);
    // Rows without a record merge into one without a record.
    const merged = d.newId();
    expect(await d.replica.write((tx) => mergeUndispatched(tx, "p", () => merged))).toBe(1);
    expect(await d.replica.read("SELECT operation_id, written FROM document_updates")).toEqual([{ operation_id: merged, written: null }]);
    await d.flush();
    expect(d.requests.map(({ ids }) => ids)).toEqual([[merged]]);
    expect(d.server.text("p")).toContain("three");
  });
});

import { acknowledgeDocumentUpdate, appendDocumentUpdate, compactDocument } from "../../src/storage/base/documents";
import { abandonBlobUpload, confirmBlobUpload, releaseBlobOwner } from "../../src/storage/base/blobs";
import { putCursor } from "../../src/storage/base/cursors";
import { purgeSearchPage, putSearchEntry } from "../../src/storage/base/search";
import type { Binding, ReplicaFiles, Row, SqlConnection, SqlDriver } from "../../src/storage/driver";
import { ReplicaError } from "../../src/storage/errors";
import { accountLayout, child } from "../../src/storage/layout";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations, validateMigrations, type AccountIdentity, type Migration } from "../../src/storage/migrations";
import { walLimitBytes, type Commit, type Replica } from "../../src/storage/replica";
import { putSearchPage } from "./search-pages";
import { documentEdit, documentKeys } from "./yjs-fixture";
import { defineCorpus, type Value } from "../runtime/suite";

export const testIdentity: AccountIdentity = {
  canonicalOrigin: "https://example.test",
  instanceId: "0123456789abcdef0123456789abcdef",
  accountId: "account-a",
};
const nextIdentity = { ...testIdentity, accountId: "account-b" };
const thirdIdentity = { ...testIdentity, canonicalOrigin: "https://clone.example.test" };
const fourthIdentity = { ...testIdentity, instanceId: "0123456789abcdef0123456789abcdee" };
const base = replicaMigrations[0]!;
const feature: Migration = { owner: "R05", id: 404, statements: ["CREATE TABLE search_feature(id TEXT PRIMARY KEY)"] };
const other: Migration = { owner: "R02", id: 105, statements: ["CREATE TABLE journal_feature(id TEXT PRIMARY KEY)"] };

const expectedMigrationOrder = [
  1,
  2,
  1000,
  1001,
  100,
  101,
  102,
  200,
  300,
  301,
  1100,
  1200,
  1300,
  900,
  500,
  400,
  401,
  201,
  501,
  800,
  1500,
  1501,
  1101,
  103,
  801,
  202,
  700,
  1400,
  203,
  204,
  502,
  1002,
  302,
  303,
  304,
  305,
  3,
  701,
  702,
  306,
  600,
  601,
  602,
  402,
  1401,
  603,
  503,
  504,
  505,
  604,
  605,
  606,
  4,
  607,
  703,
  104,
  704,
  608,
  403,
  506,
  507,
  508,
  509,
  510,
  511,
  512,
  513,
  1201,
  1202,
  514,
  515,
  802,
  803,
  feature.id,
  other.id,
];

export interface StorageFixture {
  files: ReplicaFiles;
  sql: SqlDriver;
  cleanup(): Promise<void>;
}

function ok(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

async function rejects(fn: () => unknown, code?: ReplicaError["code"]) {
  try {
    await fn();
  } catch (error) {
    if (!code || (error instanceof ReplicaError && error.code === code)) return;
    throw new Error(`Expected ${code}, received ${String(error)}`);
  }
  throw new Error(`Expected failure ${code ?? ""}`);
}

async function keyFor(files: ReplicaFiles, identity = testIdentity) {
  return files.sha256(JSON.stringify([identity.canonicalOrigin, identity.instanceId, identity.accountId]));
}

export async function testDirectory(files: ReplicaFiles, identity = testIdentity) {
  return child(child(await files.root(), "accounts"), await keyFor(files, identity));
}

async function usingReplica<T>(manager: ReplicaManager, run: (store: Replica) => Promise<T>, identity = testIdentity): Promise<T> {
  const store = await manager.open(identity);
  try {
    return await run(store);
  } finally {
    await store.close();
  }
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

export function storageCorpus(createFixture: () => Promise<StorageFixture>) {
  async function withFixture(run: (fixture: StorageFixture, manager: ReplicaManager) => Promise<Value>) {
    const fixture = await createFixture();
    try {
      return await run(fixture, new ReplicaManager(fixture.sql, fixture.files));
    } finally {
      await fixture.cleanup();
    }
  }

  return defineCorpus("storage", (test, fact) => {
    test(
      "account, instance and origin namespaces isolate rows and originals over relaunch",
      () =>
        withFixture(async ({ files }, manager) => {
          const hash = await files.sha256("abc");
          await usingReplica(manager, async (first) => {
            await first.write((tx) => putSearchEntry(tx, "page", "title", "private"));
            const staged = await first.createStaging();
            await first.appendStaging(staged, Uint8Array.of(97, 98, 99));
            await first.publishBlob(staged, { hash, size: 3, owner: "page" });
            for (const identity of [nextIdentity, thirdIdentity, fourthIdentity]) {
              await usingReplica(
                manager,
                async (otherStore) => {
                  ok((await otherStore.read("SELECT * FROM replica_search_entries")).length === 0, "Other namespace exposed rows");
                  ok((await otherStore.originalPath(hash)) === null, "Other namespace exposed an original");
                },
                identity,
              );
            }
            await rejects(() => first.read("ATTACH DATABASE ? AS other", ["unused"]));
            await rejects(() => first.write((tx) => tx.run({ table: "test" }, "ATTACH DATABASE ? AS other", ["unused"])));
          });
          return usingReplica(manager, async (first) => [
            (await first.read("SELECT text FROM replica_search_entries"))[0]?.text === "private",
            (await first.originalPath(hash)) !== null,
            (await files.list(child(await files.root(), "accounts"))).length,
          ]);
        }),
      [true, true, 4],
    );

    test(
      "cross-runtime leases and account identity fence",
      () =>
        withFixture(async ({ files, sql }, manager) => {
          const otherManager = new ReplicaManager(sql, files);
          await usingReplica(manager, async () => {
            await rejects(() => otherManager.open(testIdentity), "inaccessible");
          });
          const colliding = new ReplicaManager(sql, {
            ...files,
            sha256: (value) => (value.startsWith("[") ? keyFor(files) : files.sha256(value)),
          });
          await rejects(() => colliding.open(nextIdentity), "identity-mismatch");
          return usingReplica(otherManager, async () => true);
        }),
      true,
    );

    test(
      "tombstone precedes deletion and next startup finishes it",
      () =>
        withFixture(async ({ files, sql }, manager) => {
          await usingReplica(manager, (store) => store.write((tx) => putSearchEntry(tx, "page", "title", "pending removal")));
          const directory = await testDirectory(files);
          const tombstone = child(child(await files.root(), "tombstones"), await keyFor(files));
          const interrupted = new ReplicaManager(sql, {
            ...files,
            async remove(path) {
              if (path === directory) {
                ok(await files.exists(tombstone), "Deletion started before the tombstone");
                throw new Error("Injected removal interruption");
              }
              await files.remove(path);
            },
          });
          await rejects(() => interrupted.delete(testIdentity), "file-io");
          const next = new ReplicaManager(sql, files);
          await next.initialize();
          ok(!(await files.exists(directory)) && !(await files.exists(tombstone)), "Interrupted deletion did not finish");
          const store = await next.open(testIdentity);
          await next.delete(testIdentity);
          await rejects(() => store.read("SELECT 1"), "closed");
          return true;
        }),
      true,
    );

    test(
      "inaccessible storage remains intact and opens again after unlock",
      () =>
        withFixture(async ({ files, sql }, manager) => {
          await usingReplica(manager, (store) => store.write((tx) => putSearchEntry(tx, "page", "title", "safe")));
          const interrupted = new ReplicaManager(sql, {
            ...files,
            async lease() {
              throw new Error("REPLICA_INACCESSIBLE: locked");
            },
          });
          await rejects(() => interrupted.open(testIdentity), "inaccessible");
          return usingReplica(manager, async (store) => (await store.read("SELECT text FROM replica_search_entries"))[0]?.text === "safe");
        }),
      true,
    );

    test(
      "damaged replica is quarantined and held for recovery",
      () =>
        withFixture(async ({ files }, manager) => {
          await usingReplica(manager, async () => {});
          const directory = await testDirectory(files);
          const { database } = accountLayout(directory);
          await files.remove(database);
          await files.create(database, false);
          await files.append(database, new Uint8Array(4096).fill(42));
          await rejects(() => manager.open(testIdentity), "corrupt");
          await rejects(() => manager.open(testIdentity), "corrupt");
          const quarantine = child(child(await files.root(), "quarantine"), await keyFor(files));
          ok(await files.exists(accountLayout(quarantine).database), "Damaged file was lost");
          await rejects(() => manager.delete(testIdentity), "pending-work");
          await rejects(() => manager.delete(testIdentity, { discardUnsent: true }), "pending-work");
          return await files.exists(accountLayout(quarantine).database);
        }),
      true,
    );

    test(
      "all earlier migration versions upgrade in release order",
      () =>
        withFixture(async ({ files, sql }) => {
          const migrations = [...replicaMigrations, feature, other];
          const seq: number[][] = [];
          for (let prefix = 0; prefix < migrations.length; prefix++) {
            const identity = { ...testIdentity, accountId: `prefix-${prefix}` };
            if (prefix) {
              const earlier = new ReplicaManager(sql, files, migrations.slice(0, prefix));
              await usingReplica(earlier, (store) => store.write((tx) => putSearchEntry(tx, "page", "title", "preserved")), identity);
            }
            const current = new ReplicaManager(sql, files, migrations);
            await usingReplica(
              current,
              async (store) => {
                const rows = await store.read("SELECT id FROM replica_migrations ORDER BY version");
                seq.push(rows.map((row) => Number(row.id)));
                const previous = await store.read("SELECT text FROM replica_search_entries");
                ok(previous.length === (prefix ? 1 : 0), "Earlier replica state was lost");
              },
              identity,
            );
          }
          return seq;
        }),
      Array.from({ length: expectedMigrationOrder.length }, () => expectedMigrationOrder),
    );

    test(
      "migration rollback, checksum edits and allocation violations",
      () =>
        withFixture(async ({ files, sql }, manager) => {
          await usingReplica(manager, (store) => store.write((tx) => putSearchEntry(tx, "page", "title", "preserved")));
          const broken: Migration = { ...other, statements: ["CREATE TABLE before_failure(id TEXT)", "INSERT INTO missing VALUES (1)"] };
          await rejects(() => new ReplicaManager(sql, files, [...replicaMigrations, feature, broken]).open(testIdentity), "migration");
          const rolledBack = await usingReplica(manager, async (store) => [
            (await store.read("SELECT name FROM sqlite_schema WHERE name IN ('before_failure', 'search_feature')")).length,
            (await store.read("SELECT text FROM replica_search_entries"))[0]?.text === "preserved",
            (await store.read("SELECT version FROM replica_migrations")).length,
          ]);
          await rejects(
            () =>
              new ReplicaManager(sql, files, [
                { ...base, statements: [...base.statements, "CREATE TABLE edited(id TEXT)"] },
                ...replicaMigrations.slice(1),
              ]).open(testIdentity),
            "migration",
          );
          for (const invalid of [
            [base, feature, feature],
            [base, { ...feature, id: 401 }],
            [base, { ...other, id: 200 }],
          ]) {
            await rejects(() => validateMigrations(invalid), "migration");
          }
          return rolledBack;
        }),
      [0, true, replicaMigrations.length],
    );

    test(
      "newer DB is refused before a writable Expo connection opens",
      () =>
        withFixture(async ({ files, sql }) => {
          const newer = new ReplicaManager(sql, files, [...replicaMigrations, feature]);
          await usingReplica(newer, async () => {});
          const db = accountLayout(await testDirectory(files)).database;
          const before = await files.digest(db);
          const old = new ReplicaManager(
            {
              ...sql,
              async open() {
                throw new Error("Writable connection opened against a newer database");
              },
            },
            files,
          );
          await rejects(() => old.open(testIdentity), "update-app");
          const after = await files.digest(db);
          return before.hash === after.hash;
        }),
      true,
    );

    test(
      "cursor and body are atomic even if SQLITE_FULL already aborted the transaction",
      () =>
        withFixture(async ({ files, sql }) => {
          let fail = false;
          const fault: SqlDriver = {
            ...sql,
            async open(directory) {
              const db = await sql.open(directory);
              return {
                ...db,
                async run(sql, args) {
                  if (fail && sql.includes("INSERT INTO replica_cursors")) {
                    await db.exec("ROLLBACK");
                    throw new Error("SQLITE_FULL: injected disk full");
                  }
                  return db.run(sql, args);
                },
              };
            },
          };
          return usingReplica(new ReplicaManager(fault, files), async (store) => {
            const commit = (title: string, cursor: string) =>
              store.write(function* (tx) {
                yield* putSearchEntry(tx, "page", "title", title);
                yield* putCursor(tx, {
                  stream: "surface",
                  scope: "page/sheet",
                  cursor,
                  position: Number(cursor),
                  epoch: { incarnation: "test", generation: 1 },
                });
              });
            await commit("before", "1");
            fail = true;
            await rejects(() => commit("after", "2"), "disk-full");
            return store.readSnapshot(function* (tx) {
              const [data] = yield* tx.all("SELECT text FROM replica_search_entries");
              const [cursor] = yield* tx.all("SELECT cursor FROM replica_cursors");
              return [data?.text === "before", cursor?.cursor === "1"];
            });
          });
        }),
      [true, true],
    );

    test(
      "ordered document log compaction retains unacknowledged edits",
      () =>
        withFixture(async (_fixture, manager) =>
          usingReplica(manager, async (store) => {
            const edits = { local: documentEdit("local"), remote: documentEdit("remote") };
            const update = (operationId: string, origin: "local" | "remote") =>
              store.write((tx) => appendDocumentUpdate(tx, { pageId: "doc", operationId, bytes: edits[origin], origin }));
            const a = await update("local", "local");
            const b = await update("remote", "remote");
            ok(a < b && a === (await update("local", "local")), "Update order or retry changed");
            await store.write((tx) => compactDocument(tx, "doc"));
            const retained = await store.read("SELECT operation_id, acknowledged FROM document_updates");
            await store.write(function* (tx) {
              yield* acknowledgeDocumentUpdate(tx, "doc", "local");
              yield* compactDocument(tx, "doc");
            });
            const [snapshot] = await store.read<{ snapshot: Uint8Array }>("SELECT snapshot FROM document_snapshots");
            return [
              retained[0]?.operation_id === "local",
              retained[0]?.acknowledged === 0,
              (await store.read("SELECT * FROM document_updates")).length,
              documentKeys(snapshot!.snapshot),
            ];
          }),
        ),
      [true, true, 0, ["local", "remote"]],
    );

    test(
      "FTS diacritics, CJK, replacement and grant purge",
      () =>
        withFixture(async (_fixture, manager) =>
          usingReplica(manager, async (store) => {
            const count = async (term: string) => (await store.read("SELECT rowid FROM replica_search WHERE replica_search MATCH ?", [term])).length;
            await store.write(function* (tx) {
              yield* putSearchPage(tx, "one", "RÉSUMÉ Häuser español italiano 中文測試", "body example");
              yield* putSearchPage(tx, "two", "unrelated");
            });
            const langs = [];
            // A run of CJK characters is one Unicode word: its start matches as a prefix.
            for (const term of ["resume", "hauser", "espanol", "italiano", "中文測*"]) langs.push(await count(term));
            await store.write((tx) => putSearchPage(tx, "one", "replacement", "body example"));
            const old = await count("resume");
            await store.write((tx) => purgeSearchPage(tx, "one"));
            return [...langs, old, await count("replacement"), await count("example"), await count("unrelated")];
          }),
        ),
      [1, 1, 1, 1, 1, 0, 0, 0, 1],
    );

    test(
      "partial and interrupted originals never publish invalid bytes",
      () =>
        withFixture(async ({ sql, files }) => {
          let appendFails = true;
          let publishFails = true;
          const hash = await files.sha256("abc");
          const manifest = { hash, size: 3, owner: "page", pendingUploadId: "upload" };
          const alteredFiles: ReplicaFiles = {
            ...files,
            async append(path, bytes) {
              if (appendFails) {
                await files.append(path, bytes.slice(0, 1));
                throw new Error("ENOSPC");
              }
              await files.append(path, bytes);
            },
            async move(from, to) {
              await files.move(from, to);
              if (publishFails && to.endsWith(hash)) throw new Error("Injected interruption after atomic rename");
            },
          };
          const manager = new ReplicaManager(sql, alteredFiles);
          let stage = "";
          await usingReplica(manager, async (store) => {
            stage = await store.createStaging();
            await rejects(() => store.appendStaging(stage, Uint8Array.of(97, 98, 99)), "disk-full");
            ok((await store.stagingSize(stage)) === 1, "The partial offset was lost");
            await rejects(() => store.publishBlob(stage, manifest), "blob-integrity");
            appendFails = false;
            await store.appendStaging(stage, Uint8Array.of(98, 99));
            await rejects(() => store.publishBlob(stage, manifest), "file-io");
            ok((await store.originalPath(hash)) === null, "Orphan was published");
          });
          publishFails = false;
          return usingReplica(manager, async (store) => {
            await store.publishBlob(stage, manifest);
            await store.publishBlob(stage, manifest);
            ok(!(await store.collectBlob(hash)), "Referenced original removed");
            const [row] = await store.read("SELECT refcount, hold_count, backed_up, verified FROM replica_blob_status");
            await store.write((tx) => releaseBlobOwner(tx, hash, "page"));
            ok(!(await store.collectBlob(hash)), "Pinned original removed");
            await store.write((tx) => confirmBlobUpload(tx, hash, "upload", "receipt"));
            return [
              row?.refcount === 1,
              row?.hold_count === 1,
              row?.backed_up === 1,
              row?.verified === 1,
              await store.collectBlob(hash),
              (await store.originalPath(hash)) === null,
            ];
          });
        }),
      [true, true, true, true, true, true],
    );

    fact("writer commit with a reader snapshot held (milliseconds)", () =>
      withFixture(async ({ sql, files }) => {
        const readStarted = latch();
        const resumeRead = latch();
        const fault: SqlDriver = {
          ...sql,
          async open(directory) {
            const db = await sql.open(directory);
            return {
              ...db,
              async all<T extends Row>(statement: string, args?: readonly Binding[]) {
                const rows = await db.all<T>(statement, args);
                if (statement.includes("/* held snapshot */")) {
                  readStarted.release();
                  await resumeRead.wait;
                }
                return rows;
              },
            };
          },
        };
        return usingReplica(new ReplicaManager(fault, files), async (store) => {
          await store.write((tx) => putSearchEntry(tx, "p", "title", "old"));
          const snapshot = store.readSnapshot(function* (tx) {
            const before = yield* tx.all("SELECT text FROM replica_search_entries /* held snapshot */");
            const after = yield* tx.all("SELECT text FROM replica_search_entries");
            return [before[0]?.text === "old", after[0]?.text === "old"];
          });
          await readStarted.wait;
          const timeout = setTimeout(resumeRead.release, 1500);
          const start = performance.now();
          let writeMs: number;
          let committedWhileHeld = true;
          void resumeRead.wait.then(() => {
            committedWhileHeld = false;
          });
          try {
            await store.write((tx) => putSearchEntry(tx, "p", "title", "new"));
            writeMs = performance.now() - start;
            ok(committedWhileHeld && writeMs < 1500, "Writer waited on a long snapshot");
          } finally {
            clearTimeout(timeout);
            resumeRead.release();
            await snapshot;
          }
          ok((await snapshot).every(Boolean), "The reader did not see a stable WAL snapshot");
          ok((await store.read("SELECT text FROM replica_search_entries"))[0]?.text === "new", "A later read missed the commit");
          return { writeMs };
        });
      }),
    );

    test(
      "notifications are ordered, post-commit and absent for rollback and nested writes",
      () =>
        withFixture(async (_fixture, manager) =>
          usingReplica(manager, async (store) => {
            const commits: Commit[] = [];
            const observed: Promise<boolean>[] = [];
            store.subscribe((commit) => {
              commits.push(commit);
              observed.push(
                store.read("SELECT page_id FROM replica_search_entries WHERE page_id = ?", [commit.changes[0]?.key ?? ""]).then((rows) => rows.length === 1),
              );
              throw new Error("A broken observer cannot fail writes");
            });
            await rejects(
              () =>
                store.write(function* (tx) {
                  yield* putSearchEntry(tx, "discarded", "title", "Discard");
                  store.write((inner) => putSearchEntry(inner, "nested", "title", "Nested"));
                }),
              "nested-write",
            );
            await Promise.all([
              store.write((tx) => putSearchEntry(tx, "first", "title", "First")),
              store.write((tx) => putSearchEntry(tx, "second", "title", "Second")),
            ]);
            return [
              commits.map((commit) => commit.sequence),
              commits.map((commit) => commit.changes[0]?.key ?? ""),
              await Promise.all(observed),
              (await store.read("SELECT page_id FROM replica_search_entries")).length,
            ];
          }),
        ),
      [[1, 2], ["first", "second"], [true, true], 2],
    );

    test(
      "quarantine recovers readable pending edits despite an unreadable row",
      () =>
        withFixture(async ({ files, sql }) => {
          let damaged = false;
          const manager = new ReplicaManager(
            {
              ...sql,
              async open(directory) {
                const db = await sql.open(directory);
                return {
                  ...db,
                  all: (statement, args) =>
                    damaged &&
                    (statement === "PRAGMA quick_check(1)" ||
                      (statement.includes('FROM "document_updates" NOT INDEXED') && statement.includes('"bytes"') && (!args || args.includes(2))))
                      ? Promise.reject(new Error("SQLITE_CORRUPT: unreadable edit"))
                      : db.all(statement, args),
                };
              },
            },
            files,
          );
          await usingReplica(manager, (store) =>
            store.write(function* (tx) {
              for (const id of ["one", "two", "three"]) {
                yield* appendDocumentUpdate(tx, { pageId: "page", operationId: id, bytes: Uint8Array.of(1), origin: "local" });
              }
            }),
          );
          damaged = true;
          await rejects(() => manager.open(testIdentity), "corrupt");
          const salvage = await manager.salvageQuarantined(testIdentity);
          return [salvage.documentUpdates.map((row) => row.operation_id), salvage.counts.documentUpdates.unreadable];
        }),
      [["one", "three"], 1],
    );

    test(
      "an invalid install marker is atomically replaced and restore acknowledgement persists",
      () =>
        withFixture(async ({ files }, manager) => {
          await usingReplica(manager, async () => {});
          const install = child(await files.root(), "install-id");
          await files.remove(install);
          await files.writeText(install, "damaged marker", true);
          await usingReplica(manager, async (store) => {
            ok(store.restoredFromBackup && store.installMarkerLost, "Missing installed replica recovery signal");
            await store.acknowledgeRestore();
          });
          return usingReplica(manager, async (store) => [store.restoredFromBackup, store.installMarkerLost]);
        }),
      [false, false],
    );

    test(
      "abandoning a deleted authored file records its reason and permits collection",
      () =>
        withFixture(async ({ files }, manager) =>
          usingReplica(manager, async (store) => {
            const hash = await files.sha256("abc");
            const stage = await store.createStaging({ authored: true });
            await store.appendStaging(stage, Uint8Array.of(97, 98, 99));
            await store.publishBlob(stage, { hash, size: 3, owner: "page", pendingUploadId: "upload" });
            await store.write(function* (tx) {
              yield* releaseBlobOwner(tx, hash, "page");
              yield* abandonBlobUpload(tx, hash, "upload", "Page deleted before upload");
            });
            const [record] = await store.read("SELECT reason FROM replica_blob_upload_abandonments");
            return [record?.reason === "Page deleted before upload", await store.collectBlob(hash)];
          }),
        ),
      [true, true],
    );

    test(
      "live writer and reader enforce the durability and safety pragmas",
      () =>
        withFixture(async ({ files, sql }) => {
          const connections: SqlConnection[] = [];
          const traced: SqlDriver = {
            ...sql,
            async open(path) {
              const db = await sql.open(path);
              connections.push(db);
              return db;
            },
          };
          return usingReplica(new ReplicaManager(traced, files), async () => {
            const values = [];
            for (const db of connections) {
              const row = [];
              for (const name of [
                "journal_mode",
                "synchronous",
                "fullfsync",
                "checkpoint_fullfsync",
                "foreign_keys",
                "busy_timeout",
                "query_only",
                "temp_store",
                "secure_delete",
                "journal_size_limit",
                "wal_autocheckpoint",
              ]) {
                const [entry] = await db.all(`PRAGMA ${name}`);
                const value = Object.values(entry ?? {})[0];
                ok(typeof value === "number" || typeof value === "string", `SQLite did not report ${name}`);
                row.push(value);
              }
              values.push(row);
            }
            return values;
          });
        }),
      [
        ["wal", 2, 1, 1, 1, 2500, 0, 2, 1, walLimitBytes, 1000],
        ["wal", 2, 1, 1, 1, 2500, 1, 2, 1, walLimitBytes, 0],
      ],
    );

    test(
      "an empty document update binds as an empty BLOB",
      () =>
        withFixture(async (_fixture, manager) =>
          usingReplica(manager, async (store) => {
            await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "empty", bytes: new Uint8Array(), origin: "local" }));
            const [row] = await store.read("SELECT typeof(bytes) AS kind, length(bytes) AS length FROM document_updates");
            return [row?.kind === "blob", row?.length === 0];
          }),
        ),
      [true, true],
    );

    fact("replica benchmark (milliseconds)", () =>
      withFixture(async ({ files, sql }) => {
        const bench: Migration = {
          owner: "R03",
          id: 200,
          statements: ["CREATE TABLE catalog_benchmark(id TEXT PRIMARY KEY, workspace TEXT NOT NULL, parent TEXT, title TEXT NOT NULL, rank INTEGER NOT NULL)"],
        };
        return usingReplica(new ReplicaManager(sql, files, [base, bench]), async (store) => {
          const catalogStart = performance.now();
          await store.write(function* (tx) {
            for (let batch = 0; batch < 100; batch++) {
              const rows = Array.from({ length: 100 }, (_, slot) => {
                const i = batch * 100 + slot;
                return [`page-${i}`, `workspace-${i % 5}`, `parent-${i % 100}`, `A catalog page title for page ${i}`, i];
              });
              yield* tx.run({ table: "catalog_benchmark" }, `INSERT INTO catalog_benchmark VALUES ${rows.map(() => "(?, ?, ?, ?, ?)").join(",")}`, rows.flat());
            }
          });
          const catalogMs = performance.now() - catalogStart;
          const times: number[] = [];
          for (let i = 0; i < 1000; i++) {
            const start = performance.now();
            await store.write((tx) => appendDocumentUpdate(tx, { pageId: "demo", operationId: `update-${i}`, bytes: new Uint8Array(256), origin: "local" }));
            times.push(performance.now() - start);
          }
          times.sort((a, b) => a - b);
          const [catalog] = await store.read("SELECT count(*) AS total FROM catalog_benchmark");
          const [updates] = await store.read("SELECT count(*) AS total FROM document_updates");
          ok(catalog?.total === 10000 && updates?.total === 1000, "Benchmark rows were not committed");
          return { catalogRows: 10000, catalogMs, updates: 1000, bytesPerUpdate: 256, p50Ms: times[499]!, p95Ms: times[949]! };
        });
      }),
    );
  });
}

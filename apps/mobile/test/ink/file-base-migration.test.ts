// Replica migration 1401: queued PDF ink commands from TestFlight builds up to 11, which recorded no base revision,
// take one on update (archive issue 382). Sending them after the update: file-base.real-server.test.mjs.
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { documentDraftLifecycleMigration } from "../../src/document/migration";
import { fileInkBaseMigration } from "../../src/ink/sync/migration";
import type { SqlDriver } from "../../src/storage/driver";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** Every migration build 11 ran: the released list up to its last one, whatever lands after 1401 later. */
const build11 = replicaMigrations.slice(0, replicaMigrations.indexOf(documentDraftLifecycleMigration) + 1);

const value = (strokes: number) => JSON.stringify({ kind: "ink", color: "blue", anchor: { v: 1, pages: [{ page: 1 }], strokes: Array(strokes).fill(null) } });

type Legacy = { sequence: number; page?: string; annotation: string; type: "create" | "change" | "delete"; state?: "queued" | "failed"; error?: string };

/**
 * A replica as a build up to 11 leaves it: confirmed annotations by page and ID with their revision on this iPad, and
 * journal rows with that build's columns only. `detached` sequences belong to a journal kept for recovery.
 */
async function legacyReplica(confirmed: [page: string, id: string, revision: number][], rows: Legacy[], detached: number[] = []) {
  const root = makeTestTempDir("nibloft-file-base-migration-");
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const old = await new ReplicaManager(nodeSql, files, build11).open(testIdentity);
  try {
    await old.write(function* (tx) {
      for (const [page, id, revision] of confirmed)
        yield* tx.run({ table: "file_ink_annotations" }, "INSERT INTO file_ink_annotations(page_id, id, revision, value) VALUES (?, ?, ?, ?)", [
          page,
          id,
          revision,
          value(2),
        ]);
      for (const row of rows)
        yield* tx.run(
          { table: "file_ink_commands" },
          "INSERT INTO file_ink_commands(sequence, id, page_id, annotation_id, type, value, state, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            row.sequence,
            `command-${row.sequence}`,
            row.page ?? "page",
            row.annotation,
            row.type,
            row.type === "delete" ? null : value(1),
            row.state ?? "queued",
            row.error ?? null,
            1_000 + row.sequence,
          ],
        );
      for (const sequence of detached)
        yield* tx.run({ table: "ink_recovery" }, "INSERT INTO ink_recovery(kind, sequence, page_id, proof) VALUES ('file', ?, 'page', NULL)", [sequence]);
    });
  } finally {
    await old.close();
  }
  return files;
}

async function update(files: ReturnType<typeof nodeFiles>, driver: SqlDriver = nodeSql) {
  const replica = await new ReplicaManager(driver, files).open(testIdentity);
  cleanup.push(() => replica.close());
  return replica;
}

const journal = (replica: Awaited<ReturnType<typeof update>>) =>
  replica.read('SELECT sequence, annotation_id AS annotation, type, state, error, base_rev AS baseRev, "after" FROM file_ink_commands ORDER BY sequence');

it("gives a queued change or delete the confirmed revision on this iPad, exact unless the old build pulled a newer one", async () => {
  // Both annotations were at revision 1 when the gesture was journalled. "exact" is still at revision 1 on this iPad.
  // For "window", the old build pulled the web's revision 2 while the erase stayed queued (a send that failed right
  // after a pull): nothing on the replica tells the two apart, so the erase is based on revision 2 and is sent against
  // it, as those builds sent it. That window of archive issue 382 is left as it is.
  const files = await legacyReplica(
    [
      ["page", "exact", 1],
      ["page", "window", 2],
    ],
    [
      { sequence: 1, annotation: "exact", type: "change" },
      { sequence: 2, annotation: "window", type: "delete" },
    ],
  );
  expect(await journal(await update(files))).toEqual([
    { sequence: 1, annotation: "exact", type: "change", state: "queued", error: null, baseRev: 1, after: null },
    { sequence: 2, annotation: "window", type: "delete", state: "queued", error: null, baseRev: 2, after: null },
  ]);
});

it("chains the queued commands of one annotation, so each is sent after the one before it is acknowledged", async () => {
  const files = await legacyReplica(
    [
      ["page", "drawn", 5],
      ["other", "drawn", 7],
    ],
    [
      // Drawn offline: a create, two erases and a delete, interleaved with a chain on a confirmed annotation.
      { sequence: 1, annotation: "new", type: "create" },
      { sequence: 2, annotation: "drawn", type: "change" },
      { sequence: 3, annotation: "new", type: "change" },
      { sequence: 4, annotation: "drawn", type: "change" },
      { sequence: 5, annotation: "new", type: "change" },
      { sequence: 6, annotation: "new", type: "delete" },
      { sequence: 7, annotation: "drawn", type: "delete" },
      // The same annotation ID in another page's journal is another annotation.
      { sequence: 8, page: "other", annotation: "drawn", type: "change" },
    ],
  );
  expect(await journal(await update(files))).toEqual([
    // A create is marked for the PDF engine, which links an undo to the erase it undoes on its first load.
    { sequence: 1, annotation: "new", type: "create", state: "queued", error: null, baseRev: 0, after: null },
    { sequence: 2, annotation: "drawn", type: "change", state: "queued", error: null, baseRev: 5, after: null },
    { sequence: 3, annotation: "new", type: "change", state: "queued", error: null, baseRev: null, after: 1 },
    { sequence: 4, annotation: "drawn", type: "change", state: "queued", error: null, baseRev: null, after: 2 },
    { sequence: 5, annotation: "new", type: "change", state: "queued", error: null, baseRev: null, after: 3 },
    { sequence: 6, annotation: "new", type: "delete", state: "queued", error: null, baseRev: null, after: 5 },
    { sequence: 7, annotation: "drawn", type: "delete", state: "queued", error: null, baseRev: null, after: 4 },
    { sequence: 8, annotation: "drawn", type: "change", state: "queued", error: null, baseRev: 7, after: null },
  ]);
});

it("keeps failed and detached commands as they are, marks the first change after a refused edit for the engine, and moves a delete after a refused edit, or a change with no confirmed annotation, to recovery", async () => {
  const files = await legacyReplica(
    [
      ["page", "refused", 3],
      ["page", "removed", 4],
    ],
    [
      // Refused by the server under the old build. The later erase was made on top of it, or on the drawing the old build
      // pulled since: the engine tells which on its first load (file-base.real-server.test.mjs). What follows it waits for it.
      { sequence: 1, annotation: "refused", type: "change", state: "failed", error: "stale_base" },
      { sequence: 2, annotation: "refused", type: "change" },
      // No confirmed row and no queued create: nothing says what this was made against.
      { sequence: 3, annotation: "unknown", type: "change" },
      { sequence: 4, annotation: "unknown", type: "delete" },
      // Detached from its page (kept for recovery in ink_recovery): never sent, left untouched.
      { sequence: 5, annotation: "refused", type: "change" },
      { sequence: 6, annotation: "refused", type: "change" },
      // A delete after a refused edit: sent against revision 4, it would delete over the change it was refused for.
      { sequence: 7, annotation: "removed", type: "change", state: "failed", error: "stale_base" },
      { sequence: 8, annotation: "removed", type: "delete" },
    ],
    [5],
  );
  expect(await journal(await update(files))).toEqual([
    { sequence: 1, annotation: "refused", type: "change", state: "failed", error: "stale_base", baseRev: null, after: null },
    { sequence: 2, annotation: "refused", type: "change", state: "queued", error: null, baseRev: 0, after: null },
    { sequence: 3, annotation: "unknown", type: "change", state: "failed", error: "no_base", baseRev: null, after: null },
    { sequence: 4, annotation: "unknown", type: "delete", state: "failed", error: "dependency_failed", baseRev: null, after: 3 },
    { sequence: 5, annotation: "refused", type: "change", state: "queued", error: null, baseRev: null, after: null },
    { sequence: 6, annotation: "refused", type: "change", state: "queued", error: null, baseRev: null, after: 2 },
    { sequence: 7, annotation: "removed", type: "change", state: "failed", error: "stale_base", baseRev: null, after: null },
    { sequence: 8, annotation: "removed", type: "delete", state: "failed", error: "dependency_failed", baseRev: null, after: null },
  ]);
});

it("drops a first delete of an annotation this iPad no longer has, and keeps one that follows a queued create", async () => {
  // "gone": the web deleted it and the old build pulled that, or this delete was applied with its reply lost before a
  // pull. Either way the annotation is deleted: sent, the delete could only be refused, and reported as not kept.
  const files = await legacyReplica(
    [["page", "kept", 2]],
    [
      { sequence: 1, annotation: "gone", type: "delete" },
      { sequence: 2, annotation: "kept", type: "delete" },
      { sequence: 3, annotation: "drawn", type: "create" },
      { sequence: 4, annotation: "drawn", type: "delete" },
    ],
  );
  expect(await journal(await update(files))).toEqual([
    { sequence: 2, annotation: "kept", type: "delete", state: "queued", error: null, baseRev: 2, after: null },
    { sequence: 3, annotation: "drawn", type: "create", state: "queued", error: null, baseRev: 0, after: null },
    { sequence: 4, annotation: "drawn", type: "delete", state: "queued", error: null, baseRev: null, after: 3 },
  ]);
});

it("migrates 10,000 queued commands in a fraction of a second, as part of opening the replica at launch", async () => {
  // A build 11 queue of mixed commands on one page: 2,500 drawn offline, and a change, an erase and a delete on each of
  // 2,500 confirmed annotations. Statements that compare every command with every other take seconds here.
  const confirmed: [string, string, number][] = [];
  const rows: Legacy[] = [];
  for (let i = 0; i < 2_500; i++) {
    confirmed.push(["page", `confirmed-${i}`, 1]);
    rows.push({ sequence: rows.length + 1, annotation: `drawn-${i}`, type: "create" });
  }
  for (const type of ["change", "change", "delete"] as const)
    for (let i = 0; i < 2_500; i++) rows.push({ sequence: rows.length + 1, annotation: `confirmed-${i}`, type });
  const files = await legacyReplica(confirmed, rows);
  // The time of the migration's own statements: committing the open's transaction is disk time, the same for any update.
  let elapsed = 0;
  const statements = new Set(fileInkBaseMigration.statements);
  const timed: SqlDriver = {
    ...nodeSql,
    async open(directory) {
      const db = await nodeSql.open(directory);
      return {
        ...db,
        async run(statement, args) {
          const start = performance.now();
          try {
            return await db.run(statement, args);
          } finally {
            if (statements.has(statement)) elapsed += performance.now() - start;
          }
        },
      };
    },
  };
  const replica = await update(files, timed);
  expect(await replica.read(`SELECT count(*) AS n, count("after") AS chained, count(base_rev) AS based FROM file_ink_commands WHERE state = 'queued'`)).toEqual(
    [{ n: 10_000, chained: 5_000, based: 5_000 }],
  );
  expect(elapsed).toBeLessThan(1_000);
}, 60_000);

for (const crash of [false, true])
  it(`runs again from the start after ${crash ? "the app is killed" : "a failure"} in the middle of the migration`, async () => {
    const rows: Legacy[] = [
      { sequence: 1, annotation: "drawn", type: "change" },
      { sequence: 2, annotation: "drawn", type: "delete" },
      { sequence: 3, annotation: "unknown", type: "change" },
    ];
    const files = await legacyReplica([["page", "drawn", 4]], rows);
    // The first attempt stops at the statement that chains the commands of each annotation, after the columns and an
    // index were added. Killed, the connection closes with the transaction open instead of rolling it back.
    const target = fileInkBaseMigration.statements[3]!;
    let armed = true;
    const interrupted: SqlDriver = {
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        return {
          ...db,
          async run(statement, args) {
            if (armed && statement === target) {
              armed = false;
              throw new Error("Injected interruption");
            }
            return db.run(statement, args);
          },
          async inTransaction() {
            return crash ? false : db.inTransaction();
          },
        };
      },
    };
    await expect(new ReplicaManager(interrupted, files).open(testIdentity)).rejects.toThrow();
    expect(armed).toBe(false);
    const replica = await update(files);
    // Every migration ran to the end, this one among them, whichever migrations come after it.
    expect(await replica.read("SELECT version, id FROM replica_migrations ORDER BY version DESC LIMIT 1")).toEqual([
      { version: replicaMigrations.length, id: replicaMigrations.at(-1)?.id },
    ]);
    expect(await replica.read("SELECT version FROM replica_migrations WHERE id = ?", [fileInkBaseMigration.id])).toEqual([
      { version: replicaMigrations.indexOf(fileInkBaseMigration) + 1 },
    ]);
    expect(await journal(replica)).toEqual([
      { sequence: 1, annotation: "drawn", type: "change", state: "queued", error: null, baseRev: 4, after: null },
      { sequence: 2, annotation: "drawn", type: "delete", state: "queued", error: null, baseRev: null, after: 1 },
      { sequence: 3, annotation: "unknown", type: "change", state: "failed", error: "no_base", baseRev: null, after: null },
    ]);
  });

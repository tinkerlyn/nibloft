import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { cleanOrphanFiles, holdBackupFiles, insertAttachment } from "../src/attachments.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { fileStore, keepFiles } from "../src/files.js";
import { expireCoverDrafts } from "../src/mobile/assets/covers.js";

let app: FastifyInstance;
let dataDir: string;
const owner = "owner";
const now = 2;

async function start() {
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  return buildApp({ db: openDb(join(dataDir, "db.sqlite")), config });
}

beforeEach(async () => {
  dataDir = makeTestTempDir("nibloft-cover-cleanup-");
  app = await start();
  app.db.$client.exec(`
    INSERT INTO workspaces(id, name, kind) VALUES ('covers', 'Covers', 'shared');
    INSERT INTO pages(id, workspace_id, title) VALUES ('${owner}', 'covers', 'Attachment owner');
  `);
});

async function close() {
  await app.close();
  app.db.$client.close();
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (app?.db.$client.open) await close();
  removeTestTempDirSync(dataDir);
});

async function draft(expires = 1, filename = "image") {
  const id = randomUUID();
  await fileStore(dataDir).putBuffer(id, Buffer.from("draft"));
  insertAttachment(app.db, { id, pageId: owner, filename, mimeType: "image/png", size: 5 });
  app.db.$client.prepare("INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at) VALUES (?, 'session', ?)").run(id, expires);
  return id;
}

function exists(id: string) {
  return !!app.db.$client.prepare("SELECT 1 FROM attachments WHERE id = ?").get(id);
}

function pending(id: string) {
  return !!app.db.$client.prepare("SELECT 1 FROM mobile_cover_drafts WHERE attachment_id = ?").get(id);
}

const size = (id: string) => fileStore(dataDir).size(id);
const doc = (url: string) => JSON.stringify({ type: "doc", content: [{ type: "image", attrs: { src: url } }] });
const references = ["cover", "document body", "database cell", "history version"] as const;
type Reference = (typeof references)[number];

function addReference(db: Database.Database, kind: Reference, id: string) {
  const url = `/api/attachments/${id}`;
  switch (kind) {
    case "cover":
      // An INSERT still leaves a draft to check. A cover UPDATE already claims it via a trigger.
      db.prepare("INSERT INTO pages(id, workspace_id, title, cover) VALUES ('z-cover', 'covers', 'Holder', ?)").run(url);
      break;
    case "document body":
      db.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(doc(url), owner);
      break;
    case "database cell":
      db.prepare("INSERT INTO pages(id, workspace_id, title, kind, props) VALUES ('z-row', 'covers', 'Holder', 'row', ?)").run(
        JSON.stringify({ files: [{ url, name: "cover.png", size: 5, mimeType: "image/png" }] }),
      );
      break;
    case "history version":
      db.prepare("INSERT INTO page_snapshots(id, page_id, title, content, authors, created_at) VALUES ('z-history', ?, 'Holder', ?, '[]', 1)").run(
        owner,
        doc(url),
      );
      break;
  }
}

it("sweeps orphaned blobs without scanning page bodies or history", async () => {
  const store = fileStore(dataDir);
  const id = randomUUID();
  await store.putBuffer(id, Buffer.from("orphan"));
  const prepare = vi.spyOn(app.db.$client, "prepare");
  expect(await cleanOrphanFiles(app.db, dataDir)).toBe(1);
  expect(await size(id)).toBeNull();
  expect(prepare.mock.calls.map(([query]) => query).some((query) => /\b(content_json|page_snapshots)\b/.test(query))).toBe(false);
});

it("yields between bounded reads and removes only the expired draft's blob", async () => {
  const id = await draft();
  const live = await draft(now + 1);
  const unrelated = randomUUID();
  const store = fileStore(dataDir);
  await store.putBuffer(unrelated, Buffer.from("orphan"));
  const sqlite = app.db.$client;
  sqlite.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 250)
    INSERT INTO pages(id, workspace_id, title) SELECT printf('p%03d', i), 'covers', 'Document' FROM n;
  `);
  const reads: number[] = [];
  let turn = 0;
  let done = false;
  const prepare = sqlite.prepare.bind(sqlite);
  vi.spyOn(sqlite, "prepare").mockImplementation((query) => {
    const statement = prepare(query);
    if (/^SELECT p\.rowid, .* FROM main\.pages AS p/.test(query)) {
      const iterate = statement.iterate.bind(statement);
      vi.spyOn(statement, "iterate").mockImplementation((...params) => {
        expect(sqlite.inTransaction).toBe(false);
        reads.push(turn);
        return iterate(...params);
      });
    }
    return statement;
  });
  const heartbeat = (async () => {
    while (!done) {
      await nextTurn();
      turn++;
    }
  })();
  const list = vi.spyOn(store, "list");

  try {
    await expireCoverDrafts(app, now);
  } finally {
    done = true;
    await heartbeat;
  }
  expect(reads.length).toBeGreaterThanOrEqual(4);
  expect(new Set(reads).size).toBe(reads.length);
  expect(list).not.toHaveBeenCalled();
  expect(pending(id)).toBe(false);
  expect(await size(id)).toBeNull();
  expect(pending(live)).toBe(true);
  expect(await size(live)).toBe(5);
  expect(await size(unrelated)).toBe(6);
});

it.each(references)("keeps an expired draft already referenced by a %s", async (kind) => {
  const id = await draft();
  const orphan = await draft();
  addReference(app.db.$client, kind, id);
  await expireCoverDrafts(app, now);
  expect(pending(id)).toBe(false);
  expect(exists(id)).toBe(true);
  expect(await size(id)).toBe(5);
  expect(exists(orphan)).toBe(false);
  expect(await size(orphan)).toBeNull();
});

describe.each(["server", "second"] as const)("%s SQLite connection", (connection) => {
  it.each(references)("keeps a %s reference written after the scan", async (kind) => {
    const id = await draft();
    const writer = connection === "server" ? app.db.$client : new Database(app.db.$client.name);
    const transaction = app.db.transaction.bind(app.db);
    const atWrite = vi.spyOn(app.db, "transaction").mockImplementationOnce((fn, options) => {
      addReference(writer, kind, id);
      return transaction(fn, options);
    });
    try {
      await expireCoverDrafts(app, now);
      expect(atWrite).toHaveBeenCalledOnce();
      expect(pending(id)).toBe(connection === "second");
      expect(exists(id)).toBe(true);
      expect(await size(id)).toBe(5);
    } finally {
      if (connection === "second") writer.close();
      atWrite.mockRestore();
    }

    await expireCoverDrafts(app, now);
    expect(pending(id)).toBe(false);
    expect(exists(id)).toBe(true);
    expect(await size(id)).toBe(5);
  });
});

it("retries after SQLite is locked and restores the normal busy timeout", async () => {
  const id = await draft();
  const sqlite = app.db.$client;
  const other = new Database(sqlite.name, { timeout: 0 });
  const transaction = app.db.transaction.bind(app.db);
  const atWrite = vi.spyOn(app.db, "transaction").mockImplementationOnce((fn, options) => {
    other.exec("BEGIN IMMEDIATE");
    expect(sqlite.pragma("busy_timeout", { simple: true })).toBe(0);
    return transaction(fn, options);
  });
  try {
    await expireCoverDrafts(app, now);
    expect(atWrite).toHaveBeenCalledOnce();
    expect(pending(id)).toBe(true);
    expect(await size(id)).toBe(5);
  } finally {
    other.close();
    atWrite.mockRestore();
  }
  expect(sqlite.pragma("busy_timeout", { simple: true })).toBe(5000);
  await expireCoverDrafts(app, now);
  expect(await size(id)).toBeNull();
});

it("holds the SQLite write lock while confirming that the scan is current", async () => {
  const id = await draft();
  const sqlite = app.db.$client;
  const other = new Database(sqlite.name, { timeout: 0 });
  const pragma = sqlite.pragma.bind(sqlite);
  const checked = vi.fn();
  vi.spyOn(sqlite, "pragma").mockImplementation((source, options) => {
    if (source === "data_version" && sqlite.inTransaction) {
      checked();
      expect(() => addReference(other, "document body", id)).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
    }
    return pragma(source, options);
  });
  try {
    await expireCoverDrafts(app, now);
    expect(checked).toHaveBeenCalledOnce();
    expect(await size(id)).toBeNull();
  } finally {
    other.close();
  }
});

it("retries the batch when VACUUM can change the scan's row positions", async () => {
  const id = await draft();
  const transaction = app.db.transaction.bind(app.db);
  vi.spyOn(app.db, "transaction").mockImplementationOnce((fn, options) => {
    app.db.$client.exec("VACUUM");
    return transaction(fn, options);
  });
  await expireCoverDrafts(app, now);
  expect(pending(id)).toBe(true);
  expect(await size(id)).toBe(5);

  await expireCoverDrafts(app, now);
  expect(await size(id)).toBeNull();
});

it("checks each draft's current deadline in the write transaction", async () => {
  const first = await draft();
  const second = await draft(now);
  // Exercise an expiry change inside the transaction, after the scan has been confirmed.
  app.db.$client.exec(`
    CREATE TEMP TRIGGER extend_draft AFTER DELETE ON main.attachments WHEN OLD.id = '${first}'
    BEGIN
      UPDATE mobile_cover_drafts SET expires_at = 100 WHERE attachment_id = '${second}';
    END;
  `);
  await expireCoverDrafts(app, now);
  expect(await size(first)).toBeNull();
  expect(pending(second)).toBe(true);
  expect(await size(second)).toBe(5);
});

it("leaves files in the backup until its hold is released", async () => {
  const id = await draft();
  const onError = vi.fn();
  const release = holdBackupFiles(app.db, dataDir, onError);
  try {
    await expireCoverDrafts(app, now);
    expect(exists(id)).toBe(false);
    expect(await size(id)).toBe(5);
  } finally {
    release();
  }
  await expect.poll(() => size(id)).toBeNull();
  expect(onError).not.toHaveBeenCalled();
});

it("leaves busy files for the regular orphan sweep", async () => {
  const id = await draft();
  const release = keepFiles([id]);
  try {
    await expireCoverDrafts(app, now);
    expect(exists(id)).toBe(false);
    expect(await size(id)).toBe(5);
  } finally {
    release();
  }
  await cleanOrphanFiles(app.db, dataDir);
  expect(await size(id)).toBeNull();
});

it("picks up drafts again after restarting partway through the scan", async () => {
  const id = await draft();
  const orphan = await draft();
  addReference(app.db.$client, "history version", id);
  const sqlite = app.db.$client;
  const prepare = sqlite.prepare.bind(sqlite);
  vi.spyOn(sqlite, "prepare").mockImplementation((query) => {
    if (/^SELECT p\.rowid, .* FROM main\.page_snapshots AS p/.test(query)) throw new Error("interrupted before reading history");
    return prepare(query);
  });

  await expect(expireCoverDrafts(app, now)).rejects.toThrow("interrupted before reading history");
  expect(pending(id)).toBe(true);
  expect(pending(orphan)).toBe(true);
  expect(await size(orphan)).toBe(5);

  await close();
  app = await start();
  await expireCoverDrafts(app, now);
  expect(pending(id)).toBe(false);
  expect(await size(id)).toBe(5);
  expect(pending(orphan)).toBe(false);
  expect(await size(orphan)).toBeNull();
});

it("recovers orphaned bytes after interruption following the commit", async () => {
  const id = await draft();
  const remove = vi.spyOn(fileStore(dataDir), "remove").mockRejectedValueOnce(new Error("interrupted before removing bytes"));
  await expect(expireCoverDrafts(app, now)).rejects.toThrow("interrupted before removing bytes");
  remove.mockRestore();
  expect(pending(id)).toBe(false);
  expect(exists(id)).toBe(false);
  expect(await size(id)).toBe(5);

  await close();
  app = await start();
  expect(await cleanOrphanFiles(app.db, dataDir)).toBe(1);
  expect(await size(id)).toBeNull();
});

it("shares an unfinished pass and expires further drafts only in a subsequent pass", async () => {
  const ids = await Promise.all(Array.from({ length: 101 }, (_, index) => draft(index === 0 ? 2 : 1)));
  const future = await draft(now + 1);
  const transaction = vi.spyOn(app.db, "transaction");
  const pass = expireCoverDrafts(app, now);
  expect(expireCoverDrafts(app, now + 60_000)).toBe(pass);
  await pass;
  const firstPassWrites = transaction.mock.calls.length;
  expect(firstPassWrites).toBe(25);
  expect(ids.filter(pending)).toEqual([ids[0]]);
  expect(ids.filter(exists)).toEqual([ids[0]]);
  expect(await size(ids[0]!)).toBe(5);

  await expireCoverDrafts(app, now);
  expect(transaction).toHaveBeenCalledTimes(firstPassWrites + 1);
  expect(ids.filter(pending)).toEqual([]);
  expect(await size(ids[0]!)).toBeNull();
  expect(pending(future)).toBe(true);
});

it("revalidates references between the write transactions of a pass", async () => {
  const first = await Promise.all(Array.from({ length: 4 }, () => draft()));
  const last = await draft(now);
  const transaction = app.db.transaction.bind(app.db);
  vi.spyOn(app.db, "transaction")
    .mockImplementationOnce(transaction)
    .mockImplementationOnce((fn, options) => {
      addReference(app.db.$client, "history version", last);
      return transaction(fn, options);
    });

  await expireCoverDrafts(app, now);
  expect(first.filter(exists)).toEqual([]);
  expect(await size(first[0]!)).toBeNull();
  expect(pending(last)).toBe(false);
  expect(await size(last)).toBe(5);
});

it("keeps the pass active until the file store finishes deleting", async () => {
  await draft();
  const store = fileStore(dataDir);
  const remove = store.remove.bind(store);
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let finishRemoval!: () => void;
  const paused = new Promise<void>((resolve) => {
    finishRemoval = resolve;
  });
  vi.spyOn(store, "remove").mockImplementation(async (id) => {
    markStarted();
    await paused;
    await remove(id);
  });
  const pass = expireCoverDrafts(app, now);
  try {
    await started;
    expect(expireCoverDrafts(app, now)).toBe(pass);
  } finally {
    finishRemoval();
    await pass;
  }
});

it("keeps every referenced draft in one pass", async () => {
  const pageDraft = await draft();
  const historyDraft = await draft();
  addReference(app.db.$client, "document body", pageDraft);
  addReference(app.db.$client, "history version", historyDraft);

  await expireCoverDrafts(app, now);

  for (const id of [pageDraft, historyDraft]) {
    expect(pending(id)).toBe(false);
    expect(exists(id)).toBe(true);
    expect(await size(id)).toBe(5);
  }
});

it.each([256, 257] as const)("rechecks a burst of %i changed rows at the row limit", async (count) => {
  const orphan = await draft();
  const referenced = await draft();
  const sqlite = app.db.$client;
  const transaction = app.db.transaction.bind(app.db);
  const writer = vi.spyOn(app.db, "transaction").mockImplementationOnce((fn, options) => {
    sqlite
      .prepare(
        `
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
      INSERT INTO pages(id, workspace_id, title, content_json)
      SELECT printf('p%03d', i), 'covers', 'Imported', CASE WHEN i = ? THEN ? END FROM n;
    `,
      )
      .run(count + (count === 257 ? 23 : 0), count, doc(`/api/attachments/${referenced}`));
    expect(sqlite.prepare("SELECT count(*) FROM temp.cover_expiry_changed").pluck().get()).toBe(count);
    return transaction(fn, options);
  });

  await expireCoverDrafts(app, now);
  expect(writer).toHaveBeenCalledOnce();
  const deferred = count === 257;
  expect(pending(orphan)).toBe(deferred);
  expect(pending(referenced)).toBe(deferred);
  expect(await size(orphan)).toBe(deferred ? 5 : null);
  expect(await size(referenced)).toBe(5);

  await expireCoverDrafts(app, now);
  expect(pending(orphan)).toBe(false);
  expect(pending(referenced)).toBe(false);
  expect(await size(orphan)).toBeNull();
  expect(await size(referenced)).toBe(5);
});

it("defers when a changed document exceeds 4 MiB and keeps its reference", async () => {
  const orphan = await draft();
  const referenced = await draft();
  const sqlite = app.db.$client;
  const transaction = app.db.transaction.bind(app.db);
  vi.spyOn(app.db, "transaction").mockImplementationOnce((fn, options) => {
    const url = `/api/attachments/${referenced}`;
    sqlite.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(doc(url).padEnd(4 * 1024 * 1024 + 1), owner);
    return transaction(fn, options);
  });

  await expireCoverDrafts(app, now);
  expect(pending(orphan)).toBe(true);
  expect(pending(referenced)).toBe(true);
  expect(await size(orphan)).toBe(5);
  expect(await size(referenced)).toBe(5);

  await expireCoverDrafts(app, now);
  expect(pending(orphan)).toBe(false);
  expect(pending(referenced)).toBe(false);
  expect(await size(orphan)).toBeNull();
  expect(await size(referenced)).toBe(5);
});

it.each(["ABORT", "ROLLBACK"] as const)("clears the other 39 drafts when one delete raises %s", async (action) => {
  const ids = await Promise.all(Array.from({ length: 40 }, (_, index) => draft(index < 20 ? 1 : now)));
  const bad = ids[20]!;
  const log = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
  app.db.$client.exec(`
    CREATE TEMP TRIGGER reject_draft BEFORE DELETE ON main.attachments WHEN OLD.id = '${bad}'
    BEGIN SELECT RAISE(${action}, 'forced failure'); END;
  `);

  await expireCoverDrafts(app, now);
  expect(ids.filter(pending)).toEqual([bad]);
  expect(ids.filter(exists)).toEqual([bad]);
  for (const id of ids) expect(await size(id)).toBe(id === bad ? 5 : null);
  expect(log).toHaveBeenCalledExactlyOnceWith({ code: "SQLITE_CONSTRAINT_TRIGGER" }, "Could not expire a cover draft");

  const retryAt = now + 60 * 60_000;
  const deadline = app.db.$client.prepare("SELECT expires_at FROM mobile_cover_drafts WHERE attachment_id = ?").pluck();
  expect(deadline.get(bad)).toBe(retryAt);
  await expireCoverDrafts(app, retryAt - 1);
  expect(log).toHaveBeenCalledTimes(1);

  await expireCoverDrafts(app, retryAt);
  expect(pending(bad)).toBe(true);
  expect(await size(bad)).toBe(5);
  expect(deadline.get(bad)).toBe(retryAt + 60 * 60_000);
  expect(log).toHaveBeenCalledTimes(2);
});

it("moves 100 failing drafts out of the window so the next pass clears newer drafts", async () => {
  const failing = await Promise.all(Array.from({ length: 100 }, () => draft(1, "blocked")));
  const newer = await Promise.all(Array.from({ length: 5 }, () => draft(now)));
  const log = vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
  app.db.$client.exec(`
    CREATE TEMP TRIGGER reject_draft BEFORE DELETE ON main.attachments WHEN OLD.filename = 'blocked'
    BEGIN SELECT RAISE(ABORT, 'forced failure'); END;
  `);

  await expireCoverDrafts(app, now);
  expect(log).toHaveBeenCalledTimes(100);
  expect(newer.filter(pending)).toEqual(newer);

  await expireCoverDrafts(app, now + 60_000);
  expect(log).toHaveBeenCalledTimes(100);
  expect(failing.filter(pending)).toEqual(failing);
  expect(failing.filter(exists)).toEqual(failing);
  expect(newer.filter(pending)).toEqual([]);
  expect(newer.filter(exists)).toEqual([]);
  for (const id of newer) expect(await size(id)).toBeNull();
});

it("keeps a later deadline set before rescheduling a failed draft", async () => {
  const id = await draft();
  const sqlite = app.db.$client;
  const later = now + 2 * 60 * 60_000;
  sqlite.exec(`
    CREATE TEMP TRIGGER reject_draft BEFORE DELETE ON main.attachments
    BEGIN SELECT RAISE(ABORT, 'forced failure'); END;
  `);
  const transaction = app.db.transaction.bind(app.db);
  vi.spyOn(app.db, "transaction")
    .mockImplementationOnce(transaction)
    .mockImplementationOnce((fn, options) => {
      sqlite.prepare("UPDATE mobile_cover_drafts SET expires_at = ? WHERE attachment_id = ?").run(later, id);
      return transaction(fn, options);
    });

  await expireCoverDrafts(app, now);
  expect(sqlite.prepare("SELECT expires_at FROM mobile_cover_drafts WHERE attachment_id = ?").pluck().get(id)).toBe(later);
  expect(await size(id)).toBe(5);
});

it("reports a non-busy write error and reclaims files from already committed batches", async () => {
  const first = await Promise.all(Array.from({ length: 4 }, () => draft()));
  const last = await draft(now);
  const sqlite = app.db.$client;
  const transaction = app.db.transaction.bind(app.db);
  const failure = new Database.SqliteError("forced write error", "SQLITE_IOERR");
  vi.spyOn(app.db, "transaction")
    .mockImplementationOnce(transaction)
    .mockImplementationOnce(() => {
      throw failure;
    });

  await expect(expireCoverDrafts(app, now)).rejects.toBe(failure);
  expect(first.filter(exists)).toEqual([]);
  expect(await size(first[0]!)).toBeNull();
  expect(pending(last)).toBe(true);
  expect(await size(last)).toBe(5);
  expect(sqlite.prepare("SELECT name FROM sqlite_temp_schema WHERE name LIKE 'cover_expiry_%'").all()).toEqual([]);

  await expireCoverDrafts(app, now);
  expect(await size(last)).toBeNull();
});

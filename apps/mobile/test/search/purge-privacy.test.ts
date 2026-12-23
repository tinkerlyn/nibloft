// Access-loss and raw-file probes from the independent review of R05.
import { cp, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { CaptureQueue, pendingCaptureWork } from "../../src/capture/queue";
import { removePage } from "../../src/downloads/purge";
import { finishSearchPurges, resumeSearchIndex } from "../../src/search/indexing";
import { searchReplica } from "../../src/search/query";
import { oweLogScrub, purgeReplicaDerivedData, type Replica } from "../../src/storage";
import type { SqlDriver } from "../../src/storage/driver";
import { ReplicaManager } from "../../src/storage/manager";
import { applyChanges, markReset } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { body, catalog, generation, identity, now, page, saveBody, searchFixture } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function open(driver?: SqlDriver) {
  const f = await searchFixture(driver);
  cleanup.push(f.close);
  return f;
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

/** Files under root whose raw bytes contain the marker. */
async function filesWith(root: string, marker: string) {
  const hits: string[] = [];
  for (const file of await walk(root)) {
    if (!(await stat(file)).isFile()) continue;
    if ((await readFile(file)).includes(Buffer.from(marker))) hits.push(file.slice(root.length));
  }
  return hits;
}

/** Index tables holding the marker (FTS shadow tables checked by the word's bytes, after the removal worker ran). */
async function indexHolding(replica: Replica, marker: string) {
  await finishSearchPurges(replica);
  const hex = Buffer.from(marker).toString("hex").toUpperCase();
  const found: string[] = [];
  const tables: [string, string][] = [
    ["replica_search_entries.text", "SELECT 1 FROM replica_search_entries WHERE instr(text, ?) > 0"],
    ["replica_search_entries.original", "SELECT 1 FROM replica_search_entries WHERE instr(lower(original), ?) > 0"],
    ["search_pages", "SELECT 1 FROM search_pages WHERE instr(lower(title || ' ' || body), ?) > 0"],
    ["replica_search MATCH", "SELECT 1 FROM replica_search WHERE replica_search MATCH '\"' || ? || '\"'"],
  ];
  for (const [name, sql] of tables) if ((await replica.read(sql, [marker])).length) found.push(name);
  if ((await replica.read("SELECT 1 FROM replica_search_data WHERE instr(hex(block), ?) > 0", [hex])).length) found.push("replica_search_data");
  if ((await replica.read("SELECT 1 FROM replica_search_idx WHERE instr(hex(term), ?) > 0", [hex])).length) found.push("replica_search_idx");
  return found;
}

const titleWord = "jqwtitlex";
const bodyWord = "vxkbodyz";

async function seeded(driver?: SqlDriver) {
  const f = await open(driver);
  await catalog(f.replica, [
    { ...page("parent"), title: "Parent" },
    { ...page("child"), parentId: "parent", title: "Child " + titleWord },
    { ...page("other"), title: "Unrelated" },
  ]);
  await f.replica.write((tx) => saveBody(tx, "child", body("Body " + bodyWord)));
  expect((await searchReplica(f.replica, titleWord)).map(({ id }) => id)).toEqual(["child"]);
  expect((await searchReplica(f.replica, bodyWord)).map(({ id }) => id)).toEqual(["child"]);
  return f;
}

type Seed = Awaited<ReturnType<typeof seeded>>;
const scenarios: Record<string, (f: Seed) => Promise<{ titleGone: boolean; bodyGone: boolean }>> = {
  "page revoked (snapshot)": async (f) => {
    await catalog(f.replica, [
      { ...page("parent"), title: "Parent" },
      { ...page("other"), title: "Unrelated" },
    ]);
    return { titleGone: true, bodyGone: true };
  },
  "ancestor revoked (snapshot drops subtree)": async (f) => {
    await catalog(f.replica, [{ ...page("other"), title: "Unrelated" }]);
    return { titleGone: true, bodyGone: true };
  },
  "page removed by delta (trash/delete/move out)": async (f) => {
    // frames are read back in key order by readFrames; compute the mask over that order
    const stored = await f.replica.read<{ key: string }>("SELECT key FROM sync_frames ORDER BY key");
    const idx = stored.findIndex(({ key }) => key === "page:child");
    const bytes = new Uint8Array(Math.ceil(stored.length / 8));
    bytes[idx >> 3]! |= 1 << (idx % 8);
    const { base64url } = await import("../../src/sync/catalog");
    const { readFrames } = await import("../../src/sync/catalog");
    const current = await f.replica.readSnapshot(readFrames);
    expect(current.map((x) => (x.type === "sidebar" ? "sidebar" : x.type + ":" + (x as { id: string }).id))).toEqual(stored.map(({ key }) => key));
    await applyChanges(
      f.replica,
      "session",
      current,
      {
        changes: [{ type: "remove", mask: base64url(bytes) }],
        watermark: { incarnation: generation, seq: "2", frameCount: stored.length - 1, proof: "x".repeat(43) },
        cursor: null,
      } as never,
      now,
    );
    return { titleGone: true, bodyGone: true };
  },
  "download removed by person": async (f) => {
    await f.replica.write((tx) => removePage(tx, "child"));
    return { titleGone: false, bodyGone: true };
  },
  "body unavailable": async (f) => {
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET reason = 'body_unavailable' WHERE page_id = 'child'");
    });
    return { titleGone: false, bodyGone: true };
  },
  "generation reset": async (f) => {
    await f.replica.write((tx) => markReset(tx, "generation_changed"));
    expect(await searchReplica(f.replica, bodyWord)).toEqual([]);
    await catalog(f.replica, [{ ...page("other"), title: "Unrelated" }], "c".repeat(32));
    return { titleGone: true, bodyGone: true };
  },
  "recovery scrub (purgeReplicaDerivedData via prepareChoice)": async (f) => {
    f.manager.registerUnsentWork(pendingCaptureWork);
    await new CaptureQueue(f.replica).confirm({ text: "keep me" }, "c1");
    let intent: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(f.manager, identity, {
      load: async () => intent,
      save: async (v) => void (intent = v),
      remove: async () => void (intent = null),
    });
    await recovery.begin("sign_out", f.replica);
    expect(await searchReplica(f.replica, titleWord)).toEqual([]);
    expect(await recovery.finish()).toBe(false);
    return { titleGone: true, bodyGone: true };
  },
};

for (const [name, run] of Object.entries(scenarios)) {
  it(`leak: ${name}`, async () => {
    const f = await seeded();
    const { titleGone, bodyGone } = await run(f);
    // Losing access or the download marks the index for a scrub. Sign-out and recovery clear the whole index instead.
    if (bodyGone && !name.startsWith("recovery")) expect(await f.replica.read("SELECT pending FROM search_scrub"), name + " scrub marker").toEqual([{ pending: 1 }]);
    await finishSearchPurges(f.replica);
    const report: Record<string, unknown> = {};
    for (const [word, gone] of [
      [titleWord, titleGone],
      [bodyWord, bodyGone],
    ] as const) {
      const results = await searchReplica(f.replica, word);
      const tables = await indexHolding(f.replica, word);
      // As the files are: no checkpoint first, which would fold the log into the database without the scrub owed.
      const files = await filesWith(f.root, word);
      report[word] = { results: results.map(({ id }) => id), tables, files };
      if (gone) {
        expect(results, name + " results " + word).toEqual([]);
        expect(tables, name + " index " + word).toEqual([]);
      }
    }
    console.info("LEAK", name, JSON.stringify(report));
    // Before closing too: the scrub truncated the write-ahead log after the index was rewritten, so neither the log nor
    // the database file holds a removed word. An unavailable body keeps its downloaded bytes (download_pages.body, the
    // download layer's choice); only its index entries go.
    expect(await f.replica.read("SELECT 1 FROM replica_log_scrub"), name + " log scrub owed").toEqual([]);
    for (const [word, gone] of [
      [titleWord, titleGone],
      [bodyWord, bodyGone && name !== "body unavailable"],
    ] as const) {
      if (gone) expect(await filesWith(f.root, word), name + " files before closing " + word).toEqual([]);
    }
    // Once the log is folded into the database (on closing), no file holds the removed body's words.
    await f.reopen();
    if (bodyGone && name !== "body unavailable") expect(await filesWith(f.root, bodyWord), name + " files").toEqual([]);
  });
}

/** The replica's database file, for a connection of another process (a reader the replica does not control). */
async function databaseFile(root: string) {
  return (await walk(root)).find((file) => file.endsWith("/replica.sqlite"))!;
}

/** Revokes the page that holds both words. */
async function revoke(f: Seed) {
  await catalog(f.replica, [
    { ...page("parent"), title: "Parent" },
    { ...page("other"), title: "Unrelated" },
  ]);
}

it("leak: removing a download that has no search entries scrubs the log its deleted body left", async () => {
  const f = await open();
  await catalog(f.replica, [page("p")]);
  const word = "qzxdownloadonly";
  await f.replica.write((tx) =>
    tx.run(
      { table: "download_pages", key: "p" },
      "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES ('p', 'document', ?, 'v1', ?)",
      [generation, Buffer.from(`alpha ${word} omega`)],
    ),
  );
  expect(await filesWith(f.root, word)).not.toEqual([]);
  await f.replica.write((tx) => removePage(tx, "p"));
  // Nothing marked the index for a rewrite: the download's own write owed the scrub.
  expect(await f.replica.read("SELECT 1 FROM search_scrub")).toEqual([]);
  await f.replica.write(function* () {});
  expect(await filesWith(f.root, word)).toEqual([]);
});

it("leak: the account scrub's write owes a log scrub of its own, for a replica that holds titles and no Document", async () => {
  const f = await open();
  // Only the catalog and the index hold the word: no page purge in the write owes a log scrub for it.
  await catalog(f.replica, [{ ...page("p"), title: "Only " + titleWord }]);
  expect(await filesWith(f.root, titleWord)).not.toEqual([]);
  // As the recovery flow's write (prepareChoice), without the truncating checkpoint that flow runs after it, which a
  // reader makes fail: the owed scrub is what still truncates the log then.
  await f.replica.write(function* (tx) {
    yield* purgeReplicaDerivedData(tx);
    yield* tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames");
  });
  expect(await indexHolding(f.replica, titleWord)).toEqual([]);
  await f.replica.write(function* () {});
  expect(await filesWith(f.root, titleWord)).toEqual([]);
});

it("leak: a reader holding a snapshot keeps the log scrub owed, without failing the purge; the next scrub pays it", async () => {
  const f = await seeded();
  await finishSearchPurges(f.replica);
  const reader = new DatabaseSync(await databaseFile(f.root));
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM sync_frames").get();
    await revoke(f);
    await finishSearchPurges(f.replica);
    // The index is rewritten and nothing finds the words; the log could not be truncated past the reader: owed.
    expect(await searchReplica(f.replica, bodyWord)).toEqual([]);
    expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([{ owed: 1 }]);
    expect(await f.replica.read("SELECT 1 FROM search_scrub")).toEqual([]);
    expect(await filesWith(f.root, bodyWord)).toContain("/" + (await databaseFile(f.root)).slice(f.root.length + 1) + "-wal");
    // A scrub with the reader still there changes nothing and fails nothing.
    await finishSearchPurges(f.replica);
    expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([{ owed: 1 }]);
    reader.exec("COMMIT");
    await finishSearchPurges(f.replica);
    expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([]);
    expect(await filesWith(f.root, bodyWord)).toEqual([]);
    expect(await filesWith(f.root, titleWord)).toEqual([]);
  } finally {
    reader.close();
  }
});

it("leak: a log scrub the replica's own reader held off runs as soon as that read ends", async () => {
  const f = await seeded();
  await finishSearchPurges(f.replica);
  const wal = (await databaseFile(f.root)) + "-wal";
  const observer = new DatabaseSync(await databaseFile(f.root));
  let reading = true;
  try {
    // A snapshot that stays open while the test goes on: the signal makes it yield between statements.
    const read = f.replica.readSnapshot(
      function* (tx) {
        yield* tx.all("SELECT count(*) FROM sync_frames");
        while (reading) yield* tx.all("SELECT 1");
      },
      { signal: new AbortController().signal },
    );
    await revoke(f);
    // Behind the scrub that commit queued, which found the snapshot open.
    await f.replica.write(function* () {});
    expect(observer.prepare("SELECT count(*) AS n FROM replica_log_scrub").get()).toEqual({ n: 1 });
    expect((await readFile(wal)).includes(Buffer.from(bodyWord))).toBe(true);
    reading = false;
    await read;
    expect(observer.prepare("SELECT count(*) AS n FROM replica_log_scrub").get()).toEqual({ n: 0 });
    expect((await readFile(wal)).includes(Buffer.from(bodyWord))).toBe(false);
  } finally {
    reading = false;
    observer.close();
  }
});

it("leak: a log scrub that found the replica's own reader is retried even when that read ends during the scrub's last step", async () => {
  // An asynchronous native driver: the scrub's reset of the busy timeout, after the busy checkpoint, takes a round
  // trip, and the read ends during it.
  let armed = false;
  let reached!: () => void;
  const reset = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const driver: SqlDriver = {
    ...nodeSql,
    async open(directory) {
      const connection = await nodeSql.open(directory);
      return {
        ...connection,
        async exec(sql: string) {
          if (armed && sql === "PRAGMA busy_timeout = 2500") {
            armed = false;
            reached();
            await gate;
          }
          return connection.exec(sql);
        },
      };
    },
  };
  const f = await seeded(driver);
  await finishSearchPurges(f.replica);
  const wal = (await databaseFile(f.root)) + "-wal";
  const observer = new DatabaseSync(await databaseFile(f.root));
  let reading = true;
  try {
    const read = f.replica.readSnapshot(
      function* (tx) {
        yield* tx.all("SELECT count(*) FROM sync_frames");
        while (reading) yield* tx.all("SELECT 1");
      },
      { signal: new AbortController().signal },
    );
    armed = true;
    await revoke(f);
    // The checkpoint returned busy; the read ends before the scrub has finished.
    await reset;
    reading = false;
    await read;
    release();
    await f.replica.write(function* () {});
    expect(observer.prepare("SELECT count(*) AS n FROM replica_log_scrub").get()).toEqual({ n: 1 });
    // The next read of the replica's own retries it as it ends.
    await f.replica.read("SELECT 1");
    expect(observer.prepare("SELECT count(*) AS n FROM replica_log_scrub").get()).toEqual({ n: 0 });
    expect((await readFile(wal)).includes(Buffer.from(bodyWord))).toBe(false);
  } finally {
    reading = false;
    release();
    observer.close();
  }
});

it("leak: the next write that owes a log scrub retries one a reader kept owed", async () => {
  const f = await seeded();
  await finishSearchPurges(f.replica);
  const reader = new DatabaseSync(await databaseFile(f.root));
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM sync_frames").get();
    await revoke(f);
    await finishSearchPurges(f.replica);
    expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([{ owed: 1 }]);
    reader.exec("COMMIT");
    // The marker is set already, so this write changes no row; it still queues a scrub, which now truncates.
    await f.replica.write(oweLogScrub);
    await f.replica.write(function* () {});
    expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([]);
    expect(await filesWith(f.root, bodyWord)).toEqual([]);
  } finally {
    reader.close();
  }
});

it("leak: a log scrub owed for later queues no scrub of its own; the caller's scrub pays it", async () => {
  const f = await seeded();
  await finishSearchPurges(f.replica);
  await f.replica.write((tx) => oweLogScrub(tx, { later: true }));
  await f.replica.write(function* () {});
  await f.replica.read("SELECT 1");
  // Durable meanwhile, so a kill leaves it for opening to pay (as below).
  expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([{ owed: 1 }]);
  expect(await f.replica.scrubLog()).toBe(true);
  expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([]);
});

it("leak: closing pays a log scrub a reader kept owed, even with another connection still open", async () => {
  const f = await seeded();
  await finishSearchPurges(f.replica);
  const reader = new DatabaseSync(await databaseFile(f.root));
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM sync_frames").get();
    await revoke(f);
    await finishSearchPurges(f.replica);
    expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([{ owed: 1 }]);
    // The other connection ends its snapshot but stays open, so closing the replica is not the database's last close
    // (which would fold and remove the log by itself).
    reader.exec("COMMIT");
    await f.replica.close();
    expect(await filesWith(f.root, bodyWord)).toEqual([]);
    expect(await filesWith(f.root, titleWord)).toEqual([]);
    expect(reader.prepare("SELECT count(*) AS n FROM replica_log_scrub").get()).toEqual({ n: 0 });
  } finally {
    reader.close();
  }
  f.replica.close = async () => undefined;
});

it("leak: killed while the log scrub is owed, the next opening pays it before anything reads", async () => {
  const f = await seeded();
  await finishSearchPurges(f.replica);
  const reader = new DatabaseSync(await databaseFile(f.root));
  const image = join(f.root, "..", f.root.split("/").pop() + "-killed");
  cleanup.push(() => import("node:fs/promises").then(({ rm }) => rm(image, { recursive: true, force: true })));
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM sync_frames").get();
    await revoke(f);
    await finishSearchPurges(f.replica);
    expect(await f.replica.read("SELECT owed FROM replica_log_scrub")).toEqual([{ owed: 1 }]);
    // The files as a kill leaves them: the database file and its log, the log still holding the words.
    await cp(f.root, image, { recursive: true, filter: (source) => !source.endsWith("-shm") });
    expect((await filesWith(image, bodyWord)).some((file) => file.endsWith("-wal"))).toBe(true);
  } finally {
    reader.exec("COMMIT");
    reader.close();
  }
  const relaunched = await new ReplicaManager(nodeSql, nodeFiles(image)).open(identity);
  try {
    expect(await relaunched.read("SELECT owed FROM replica_log_scrub")).toEqual([]);
    expect(await filesWith(image, bodyWord)).toEqual([]);
    expect(await filesWith(image, titleWord)).toEqual([]);
    expect(await searchReplica(relaunched, bodyWord)).toEqual([]);
  } finally {
    await relaunched.close();
  }
});

it("leak: restore from backup hides results until a snapshot, which then purges", async () => {
  const f = await seeded();
  await f.replica.close();
  await (await import("node:fs/promises")).rm(join(f.root, "install-id"), { force: true });
  const replica = await new ReplicaManager(nodeSql, f.files).open(identity);
  cleanup.unshift(() => replica.close().catch(() => undefined));
  expect(replica.restoredFromBackup).toBe(true);
  expect(await searchReplica(replica, bodyWord)).toEqual([]);
  console.info("RESTORE before snapshot index", await indexHolding(replica, bodyWord));
});

it("leak: second account on the same device never sees account A", async () => {
  const f = await seeded();
  const b = await f.manager.open({ ...identity, accountId: "account-b" });
  cleanup.unshift(() => b.close().catch(() => undefined));
  expect(await searchReplica(b, titleWord)).toEqual([]);
  expect(await searchReplica(b, bodyWord)).toEqual([]);
  expect(await new CaptureQueue(b).list()).toEqual([]);
});

it("leak: account deletion removes every file holding indexed text", async () => {
  const f = await seeded();
  await f.replica.close();
  await f.manager.delete(identity, { discardUnsent: true });
  const files = await filesWith(f.root, bodyWord);
  const titles = await filesWith(f.root, titleWord);
  console.info("DELETE files", files, titles);
  expect([...files, ...titles]).toEqual([]);
  // fixture close would try to close the replica again
  f.replica.close = async () => undefined;
});

it("rename: old title stops matching and leaves the stored index text", async () => {
  const f = await seeded();
  await catalog(f.replica, [
    { ...page("parent"), title: "Parent" },
    { ...page("child"), parentId: "parent", title: "Renamed" },
    { ...page("other"), title: "Unrelated" },
  ]);
  expect(await searchReplica(f.replica, titleWord)).toEqual([]);
  // The page is still readable: its old title leaves the index's segments when FTS5 next merges them (no scrub).
  expect(await indexHolding(f.replica, titleWord)).not.toContain("search_pages");
  expect(await indexHolding(f.replica, titleWord)).not.toContain("replica_search MATCH");
  await f.replica.checkpoint();
  console.info("RENAME files", await filesWith(f.root, titleWord));
});

it("snippet never comes from a page the catalog does not list, nor a body of another kind", async () => {
  const f = await open();
  await catalog(f.replica, [
    { ...page("db"), kind: "database", title: "DB" },
    { ...page("row"), kind: "row", parentId: "db", title: "Row" },
    { ...page("nb"), pageType: "notebook", title: "Notebook" },
  ]);
  for (const id of ["row", "nb", "db"]) await f.replica.write((tx) => saveBody(tx, id, body("qzvrowbody " + id)));
  const hits = await searchReplica(f.replica, "qzvrowbody");
  console.info(
    "ROW/NOTEBOOK body hits",
    hits.map(({ id, match }) => id + ":" + match),
  );
  expect(hits.map(({ id }) => id).sort()).not.toContain("nb");
  expect(hits.map(({ id }) => id).sort()).not.toContain("db");
});

it("a new version of a readable Document with one block fewer does not mark the index for a scrub", async () => {
  const f = await open();
  await catalog(f.replica, [page("p")]);
  await f.replica.write((tx) => saveBody(tx, "p", body("first block", "second block " + bodyWord, "third block")));
  await finishSearchPurges(f.replica);
  await f.replica.write((tx) => saveBody(tx, "p", body("first block edited", "third block")));
  expect(await f.replica.read("SELECT pending FROM search_scrub")).toEqual([]);
  expect(await f.replica.read("SELECT body FROM search_pages WHERE page_id = 'p'")).toEqual([{ body: "first block edited\nthird block" }]);
  expect(await searchReplica(f.replica, bodyWord)).toEqual([]);
  expect((await searchReplica(f.replica, "edited")).map(({ id }) => id)).toEqual(["p"]);
  // Every block replaced: the page still has text, so its body is rewritten, not cleared.
  await f.replica.write((tx) => saveBody(tx, "p", body("all new text")));
  expect(await f.replica.read("SELECT pending FROM search_scrub")).toEqual([]);
  // An emptied Document has no passages left: that clears the body, as a removal does.
  await f.replica.write((tx) => saveBody(tx, "p", body("")));
  expect(await f.replica.read("SELECT pending FROM search_scrub")).toEqual([{ pending: 1 }]);
});

/** A Document whose first block links to a page under a saved title, and whose second block is plain text. */
function linkAndText(target: string, saved: string, other: string) {
  const doc = new Y.Doc();
  const linked = new Y.XmlElement("paragraph");
  const plain = new Y.XmlElement("paragraph");
  const link = new Y.XmlElement("pageLink");
  doc.getXmlFragment("default").insert(0, [linked, plain]);
  linked.setAttribute("blockId", "linked");
  linked.insert(0, [new Y.XmlText("Read "), link]);
  link.setAttribute("pageId", target);
  link.setAttribute("title", saved);
  plain.setAttribute("blockId", "plain");
  plain.insert(0, [new Y.XmlText(other)]);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return bytes;
}

it("leak: losing access to a linked page hides its saved title in a linking page that keeps other blocks", async () => {
  const f = await open();
  const parent = page("p");
  const child = { ...page("q"), title: "Linked target", parentId: "p" };
  await catalog(f.replica, [parent, child]);
  await f.replica.write((tx) => saveBody(tx, "p", linkAndText("q", "Saved zqsavedword", "plain other words")));
  await resumeSearchIndex(f.replica, () => true);
  expect((await searchReplica(f.replica, "zqsavedword")).map(({ id }) => id)).toEqual(["p"]);
  await finishSearchPurges(f.replica);
  await catalog(f.replica, [parent]);
  // In the same commit: no result, no indexed body holding the saved title, and the index marked for a scrub.
  expect(await searchReplica(f.replica, "zqsavedword")).toEqual([]);
  expect(await f.replica.read("SELECT body FROM search_pages WHERE page_id = 'p'")).toEqual([{ body: "" }]);
  expect(await f.replica.read("SELECT pending FROM search_scrub")).toEqual([{ pending: 1 }]);
  await resumeSearchIndex(f.replica, () => true);
  expect(await searchReplica(f.replica, "zqsavedword")).toEqual([]);
  expect((await searchReplica(f.replica, "plain other")).map(({ id }) => id)).toEqual(["p"]);
  // The page's own download keeps the link (its Document's bytes); the index holds the saved title nowhere.
  expect(await indexHolding(f.replica, "zqsavedword")).toEqual([]);
});

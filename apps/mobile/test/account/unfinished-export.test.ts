import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { queueFileChange } from "../../src/database/files/page/changes";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import { pendingCaptureWork } from "../../src/capture/queue";
import { accountKey } from "../../src/connection/types";
import { pendingFileCellWork } from "../../src/database/files/uploads";
import { pendingFileWork } from "../../src/file/queue";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import type { Replica } from "../../src/storage";
import { body } from "./attachment-fixture";
import { account, ipad, lockTeamEdit, lockedWork, stillLocked, stored, type App, type Ipad } from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const key = accountKey(account);
const journal = (device: Ipad) => JSON.parse(device.journals.get(key) ?? "null") as RecoveryIntent | null;
/** As src/account/preferences/runtime.ts registers it. */
const pendingPreferences = {
  owner: "A03",
  query: "SELECT 1 FROM preference_commands LIMIT 1",
  salvage: [{ table: "preference_commands", columns: ["command"] }],
};

function launch(device: Ipad) {
  const app = device.launch();
  for (const work of [pendingFileWork, pendingFileCellWork, pendingCaptureWork, pendingSurfaceInk, pendingFileInk, pendingPreferences]) {
    app.manager.registerUnsentWork(work);
  }
  return app;
}
async function start() {
  const device = await ipad();
  const app = launch(device);
  return { device, app, replica: await app.open(account) };
}

/** Raw bytes that must never leave the iPad this way. */
const secret = "unfinished private bytes";
async function stage(replica: Replica, authored: boolean) {
  const id = await replica.createStaging({ authored });
  await replica.appendStaging(id, new TextEncoder().encode(secret));
  return id;
}
const queue = (replica: Replica, id: string, command: unknown, effect = "{}", state = "queued", reason: string | null = null) =>
  replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox (id, command, effect, generation, session, state, reason) VALUES (?, ?, ?, 'generation', 'session', ?, ?)",
      [id, typeof command === "string" ? command : JSON.stringify(command), effect, state, reason],
    );
  });
const rename = (title: string) => ({ id: title, type: "page.rename", dependsOn: [], payload: { id: "own-page", title } });
const capture = (replica: Replica, id: string, text: string) =>
  replica.write(function* (tx) {
    yield* tx.run(
      { table: "capture_queue" },
      "INSERT INTO capture_queue (id, client_id, destination_kind, text, local_time) VALUES (?, ?, 'inbox', ?, '2026-12-22T10:00')",
      [id, id, text],
    );
  });
const changeSetting = (replica: Replica) =>
  replica.write(function* (tx) {
    yield* tx.run(
      { table: "preference_commands" },
      "INSERT INTO preference_commands (id, field, lineage, incarnation, command) VALUES ('setting', 'locale', 'session', 'generation', '{}')",
    );
  });

async function exportWork(app: App, flow: "recovery" | "deletion", answer = async (): Promise<boolean | "incomplete"> => true) {
  const recovery = app.recovery(account);
  const result = vi.fn();
  const share = vi.fn(async (_content: string, _files?: readonly { path: string }[]) => answer());
  if (flow === "recovery" && !(await recovery.getIntent())) {
    await recovery.begin("sign_out", await app.open(account));
    expect(await recovery.finish()).toBe(false);
  }
  const shared = flow === "deletion" ? await recovery.exportBeforeDeletion(share, String, result) : await recovery.export(share, String, result);
  const content = share.mock.calls[0]?.[0];
  return { shared, results: result.mock.calls.flat(), share, content, exported: content === undefined ? undefined : body(content) };
}
const flows = ["recovery", "deletion"] as const;

it.each([
  ["renamed", { newName: "b.txt" }],
  ["deleted", { used: false }],
])("counts a file that is still to be %s as unsent work when signing out", async (_, change) => {
  const { device, app, replica } = await start();
  await replica.write(function* (tx) {
    const target = { selection: "{}", databaseId: "database", rowId: "row", rowTitle: "Row" };
    yield* queueFileChange(tx, target, { id: "a", filename: "a.txt" }, change, "change");
  });
  const recovery = app.recovery(account);
  await recovery.begin("sign_out", replica);
  // Nothing is erased before the person was asked.
  expect(await recovery.finish()).toBe(false);
  expect(journal(device)).toMatchObject({ phase: "choice" });
  expect(await device.files.exists(await device.directory(account))).toBe(true);
});

describe.each(flows)("authored files that were never finished, in the %s export", (flow) => {
  it("makes it incomplete, keeps the usable work and gives nothing of the file away", async () => {
    const { device, app, replica } = await start();
    await queue(replica, "edit", rename("Usable"));
    const id = await stage(replica, true);
    const { shared, results, content, exported, share } = await exportWork(app, flow);
    expect(results).toEqual(["incomplete"]);
    expect(shared).toBe(false);
    expect(exported).toMatchObject({ commands: [{ command: rename("Usable") }], unreadable: ["unfinished-files"] });
    expect(share.mock.calls[0]![1]).toEqual([]);
    expect(content).not.toContain(id);
    expect(content).not.toContain(secret);
    expect(await replica.countAuthoredStaging()).toBe(1);
    if (flow === "recovery") expect(journal(device)).toMatchObject({ phase: "choice" });
  });

  it("shares no empty file when nothing else is left, and doesn't call that a success", async () => {
    const { device, app, replica } = await start();
    await stage(replica, true);
    const { shared, results, share } = await exportWork(app, flow);
    expect(share).not.toHaveBeenCalled();
    expect(shared).toBe(false);
    expect(results).toEqual(["withheld"]);
    expect(await replica.countAuthoredStaging()).toBe(1);
    if (flow === "deletion") return;
    // Only the person's own, confirmed answer removes it.
    const recovery = app.recovery(account);
    await expect(recovery.discard()).rejects.toThrow("Confirm discarding");
    await recovery.confirmation(true);
    expect(await recovery.discard()).toBe(true);
    expect(await device.files.exists(await device.directory(account))).toBe(false);
  });

  it("doesn't count a download that was under way", async () => {
    const { app, replica } = await start();
    await queue(replica, "edit", rename("Usable"));
    await stage(replica, false);
    const { shared, results, exported } = await exportWork(app, flow);
    expect(results).toEqual(["exported"]);
    expect(shared).toBe(true);
    expect(exported!.unreadable).toBeUndefined();
  });

  it("notices one that appears while the share sheet is open", async () => {
    const { device, app, replica } = await start();
    await queue(replica, "edit", rename("Usable"));
    const { shared, results } = await exportWork(app, flow, async () => {
      await stage(replica, true);
      return true;
    });
    expect(results).toEqual(["incomplete"]);
    expect(shared).toBe(false);
    expect(await device.files.exists(await device.directory(account))).toBe(true);
  });

  it("claims nothing when the share sheet is closed, and removes nothing", async () => {
    const { app, replica } = await start();
    await queue(replica, "edit", rename("Usable"));
    await stage(replica, true);
    const { shared, results } = await exportWork(app, flow, async () => false);
    expect(shared).toBe(false);
    expect(results).toEqual([]);
    expect(await replica.countAuthoredStaging()).toBe(1);
    expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id: "edit" }]);
  });
});

describe("other unsent work the export doesn't carry", () => {
  it.each(flows)("makes the %s export incomplete for a changed setting", async (flow) => {
    const { app, replica } = await start();
    await queue(replica, "edit", rename("Usable"));
    await changeSetting(replica);
    const { shared, results, exported } = await exportWork(app, flow);
    expect(results).toEqual(["incomplete"]);
    expect(shared).toBe(false);
    expect(exported!.unreadable).toEqual(["other-work"]);
    expect(await replica.read("SELECT id FROM preference_commands")).toEqual([{ id: "setting" }]);
  });

  it.each(flows)("shares no empty file in the %s flow when only that is left", async (flow) => {
    const { app, replica } = await start();
    await changeSetting(replica);
    const { results, share } = await exportWork(app, flow);
    expect(share).not.toHaveBeenCalled();
    expect(results).toEqual(["withheld"]);
  });

  it.each(flows)("says in the %s flow that a kept upload no record names is missing", async (flow) => {
    const { app, replica } = await start();
    await queue(replica, "edit", rename("Usable"));
    const bytes = new TextEncoder().encode(secret);
    const hash = createHash("sha256").update(bytes).digest("hex");
    await replica.publishBlob(await stage(replica, true), { hash, size: bytes.length, owner: "test", pendingUploadId: "upload" });
    const { results, content, exported } = await exportWork(app, flow);
    expect(results).toEqual(["incomplete"]);
    expect(exported!.unreadable).toEqual(["attachments"]);
    expect(content).not.toContain(hash);
  });

  it.each(["comment.edit", "view.update", "savedSearch.update", "property.update"])(
    "exports a refused %s, which storage still counts as unsent",
    async (type) => {
      const { device, app, replica } = await start();
      const command = { id: "edit", type, dependsOn: [], payload: { id: "own-page", databaseId: "own-page", pageId: "own-page" } };
      await queue(replica, "edit", command, '{"personal":{"pageId":"own-page"}}', "not_sent", "conflicted");
      const before = await app.recovery(account).deletionCounts();
      const { results, exported } = await exportWork(app, "recovery");
      expect(results).toEqual(["exported"]);
      // The complete export removes the account's data, so the file has the only copy.
      expect(await device.files.exists(await device.directory(account))).toBe(false);
      expect(exported!.commands).toMatchObject([{ command: { type } }]);
      expect(before).toMatchObject({ notSent: 1 });
    },
  );
});

describe("locked work beside an unfinished file", () => {
  it.each(flows)("stays locked and unnamed in the %s export", async (flow) => {
    const { app } = await start();
    await lockTeamEdit(app, account);
    const replica = await app.open(account);
    await queue(replica, "edit", rename("Usable"));
    await stage(replica, true);
    const { results, content, exported } = await exportWork(app, flow);
    expect(results).toEqual(["incomplete"]);
    expect(exported!.unreadable).toEqual(["unfinished-files"]);
    expect(content).not.toContain("team");
    expect(content).not.toContain(secret);
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    await expect(app.manager.delete(stored(account), { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
  });

  it("offers no export of a locked choice for its sake", async () => {
    const { app } = await start();
    await lockTeamEdit(app, account);
    const replica = await app.open(account);
    await stage(replica, true);
    const recovery = app.recovery(account);
    await recovery.begin("sign_out", replica);
    expect(await recovery.finish()).toBe(false);
    expect(await recovery.hasExportableWork()).toBe(false);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
  });
});

describe("a copy that was set aside", () => {
  /** `damage` changes the database without the checks that the app's own writes pass. */
  async function setAside(seed: (replica: Replica) => Promise<unknown>, damage?: string) {
    const { device, app, replica } = await start();
    await seed(replica);
    await app.quit();
    const active = await device.directory(account);
    if (damage) {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(active, "replica.sqlite"));
      // The app's own indexes read the JSON, and would refuse the damage.
      const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'sync_outbox' AND sql IS NOT NULL").all();
      for (const { name } of indexes) db.exec(`DROP INDEX "${name}"`);
      db.exec("PRAGMA ignore_check_constraints = ON; " + damage);
      db.close();
    }
    const quarantine = active.replace("/accounts/", "/quarantine/");
    await device.files.mkdir(dirname(quarantine), false);
    await device.files.move(active, quarantine);
    return { device, quarantine, app: launch(device) };
  }
  type Aside = Awaited<ReturnType<typeof setAside>>;
  async function exportAside(f: Aside, flow: (typeof flows)[number], answer?: () => Promise<boolean>) {
    if (flow === "recovery") f.device.journals.set(key, JSON.stringify({ reason: "sign_out", phase: "choice" }));
    const before = await readdir(f.quarantine, { recursive: true });
    const outcome = await exportWork(f.app, flow, answer);
    expect(await readdir(f.quarantine, { recursive: true })).toEqual(before);
    return outcome;
  }
  /** Storage could not read one row of the table. */
  function loseRow(f: Aside, table: string, counts: { unreadable: number; exact: boolean } = { unreadable: 1, exact: false }) {
    const salvage = f.app.manager.salvageQuarantined.bind(f.app.manager);
    vi.spyOn(f.app.manager, "salvageQuarantined").mockImplementation(async (identity) => {
      const recovered = await salvage(identity);
      for (const work of Object.values(recovered.featureWork)) if (work[table]) work[table] = { ...work[table], ...counts };
      return recovered;
    });
  }

  it.each(flows)("says in the %s export that its unfinished files are missing", async (flow) => {
    const f = await setAside(async (replica) => {
      await queue(replica, "edit", rename("Usable"));
      await stage(replica, true);
      await stage(replica, false);
    });
    const { shared, results, content, exported } = await exportAside(f, flow);
    expect(results).toEqual(["incomplete"]);
    expect(shared).toBe(false);
    expect(exported).toMatchObject({ commands: [{ command: rename("Usable") }], unreadable: ["unfinished-files"] });
    expect(content).not.toContain(secret);
  });

  it.each(flows)("shares no empty file in the %s flow when it has only unfinished files", async (flow) => {
    const f = await setAside((replica) => stage(replica, true));
    const { results, share } = await exportAside(f, flow);
    expect(share).not.toHaveBeenCalled();
    expect(results).toEqual(["withheld"]);
  });

  it.each(flows)("doesn't count its downloads in the %s export", async (flow) => {
    const f = await setAside(async (replica) => {
      await queue(replica, "edit", rename("Usable"));
      await stage(replica, false);
    });
    const { shared, results } = await exportAside(f, flow);
    expect(shared).toBe(true);
    expect(results).toEqual(["exported"]);
  });

  // SQLite itself fails on the first one, so storage only counts it. The others are read as rows.
  const conflicted = "UPDATE sync_outbox SET command = '{broken', state = 'not_sent', reason = 'conflicted' WHERE id = 'damaged'";
  const commands: [string, string][] = [
    ["can't be read from the database", conflicted],
    ["is not valid JSON", "UPDATE sync_outbox SET command = '{broken' WHERE id = 'damaged'"],
    ["is no command", "UPDATE sync_outbox SET command = 'null' WHERE id = 'damaged'"],
  ];
  it.each(flows.flatMap((flow) => commands.map(([name, damage]) => [flow, name, damage] as const)))(
    "keeps the readable commands in the %s export and counts one that %s",
    async (flow, _name, damage) => {
      const f = await setAside(async (replica) => {
        await queue(replica, "edit", rename("Usable"));
        await queue(replica, "damaged", rename("Lost"));
      }, damage);
      const { shared, results, exported } = await exportAside(f, flow);
      expect(results).toEqual(["incomplete"]);
      expect(shared).toBe(false);
      expect(exported).toMatchObject({ commands: [{ command: rename("Usable") }], unreadable: ["sync_outbox"] });
    },
  );

  it("keeps a command whose local note is damaged, and says that something is missing", async () => {
    const f = await setAside((replica) => queue(replica, "edit", rename("Usable")), "UPDATE sync_outbox SET effect = '[broken'");
    const { results, exported } = await exportAside(f, "deletion");
    expect(results).toEqual(["incomplete"]);
    expect(exported).toMatchObject({ commands: [{ command: rename("Usable"), effect: {} }], unreadable: ["sync_outbox"] });
  });

  it.each(flows)("counts a captured note that can't be read in the %s export", async (flow) => {
    const f = await setAside((replica) => capture(replica, "note", "Readable note"));
    loseRow(f, "capture_queue");
    const { shared, results, exported } = await exportAside(f, flow);
    expect(results).toEqual(["incomplete"]);
    expect(shared).toBe(false);
    expect(exported).toMatchObject({ captures: [{ input: { text: "Readable note" } }], unreadable: ["capture_queue"] });
  });

  it.each(["sync_outbox", "capture_queue", "page_cover_drafts", "database_file_uploads", "database_file_changes"])(
    "never calls an export complete when storage can't tell how much of %s is missing",
    async (table) => {
      const f = await setAside((replica) => capture(replica, "note", "Readable note"));
      loseRow(f, table, { unreadable: 0, exact: false });
      const { results, exported } = await exportAside(f, "deletion");
      expect(results).toEqual(["incomplete"]);
      expect(exported!.unreadable).toEqual([table]);
    },
  );

  it.each(flows)("names the files that were to be renamed or deleted in the %s export", async (flow) => {
    const f = await setAside((replica) =>
      replica.write(function* (tx) {
        const target = { selection: "{}", databaseId: "database", rowId: "row", rowTitle: "Row" };
        yield* queueFileChange(tx, target, { id: "a", filename: "a.txt" }, { newName: "b.txt" }, "first");
        yield* queueFileChange(tx, target, { id: "c", filename: "c.txt" }, { used: false }, "second");
      }),
    );
    const { exported } = await exportAside(f, flow);
    expect(exported).toMatchObject({
      fileChanges: [
        { rowTitle: "Row", fileId: "a", filename: "a.txt", newName: "b.txt" },
        { rowTitle: "Row", fileId: "c", filename: "c.txt", delete: true },
      ],
    });
  });

  it("keeps the text of a captured note whose other fields are damaged", async () => {
    const f = await setAside(async (replica) => {
      await capture(replica, "note", "Readable note");
      await capture(replica, "damaged", "Rescued text");
    }, "UPDATE capture_queue SET state = 'nonsense', destination_kind = 'nowhere' WHERE id = 'damaged'");
    const { results, exported } = await exportAside(f, "deletion");
    expect(results).toEqual(["incomplete"]);
    expect(exported).toMatchObject({
      captures: [{ input: { text: "Readable note" } }, { input: { text: "Rescued text" } }],
      unreadable: ["capture_queue"],
    });
  });

  it.each(flows)("shares no empty file in the %s flow when nothing in it can be read", async (flow) => {
    const f = await setAside((replica) => queue(replica, "damaged", rename("Lost")), "UPDATE sync_outbox SET command = '{broken'");
    const { results, share } = await exportAside(f, flow);
    expect(share).not.toHaveBeenCalled();
    expect(results).toEqual(["withheld"]);
  });

  it("says that a changed setting is missing", async () => {
    const f = await setAside(async (replica) => {
      await queue(replica, "edit", rename("Usable"));
      await changeSetting(replica);
    });
    const { results, exported } = await exportAside(f, "deletion");
    expect(results).toEqual(["incomplete"]);
    expect(exported!.unreadable).toEqual(["other-work"]);
  });

  it("claims nothing when the share sheet is closed", async () => {
    const f = await setAside(async (replica) => {
      await queue(replica, "edit", rename("Usable"));
      await stage(replica, true);
    });
    const { shared, results } = await exportAside(f, "recovery", async () => false);
    expect(shared).toBe(false);
    expect(results).toEqual([]);
    expect(journal(f.device)).toMatchObject({ phase: "choice" });
  });

  it("names neither its commands nor its notes once access has ended", async () => {
    const f = await setAside(async (replica) => {
      await queue(replica, "edit", rename("Private title"));
      await capture(replica, "note", "Private note");
      await stage(replica, true);
    });
    f.device.journals.set(key, JSON.stringify({ reason: "session_revoked", phase: "choice", locked: true }));
    const { shared, results, share } = await exportWork(f.app, "recovery");
    expect(share).not.toHaveBeenCalled();
    expect(shared).toBe(false);
    expect(results).toEqual(["withheld"]);
    expect(await f.app.recovery(account).hasExportableWork()).toBe(false);
    await expect(f.app.recovery(account).discard()).rejects.toThrow("Confirm discarding");
    expect(await f.device.files.exists(f.quarantine)).toBe(true);
  });
});

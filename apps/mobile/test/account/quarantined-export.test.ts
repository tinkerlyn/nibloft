import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi, type TestAPI } from "vitest";
import { queueFileChange } from "../../src/database/files/page/changes";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import { accountKey, type AccountRecoveryReason } from "../../src/connection/types";
import { pendingFileCellWork } from "../../src/database/files/uploads";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import type { Replica } from "../../src/storage";
import { account, ipad, lockTeamEdit, lockedBytes, lockedWork, neighbour, stillLocked, stored, type App, type Ipad } from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const key = accountKey(account);
const journal = (device: Ipad) => JSON.parse(device.journals.get(key) ?? "null") as RecoveryIntent | null;

function launch(device: Ipad) {
  const app = device.launch();
  for (const work of [pendingSurfaceInk, pendingFileInk, pendingFileCellWork]) app.manager.registerUnsentWork(work);
  return app;
}

const drawOn = (replica: Replica, page: string) =>
  replica.write(function* (tx) {
    yield* tx.run({ table: "surface_ink_ops" }, "INSERT INTO surface_ink_ops VALUES (7, 'op', ?, ?, NULL, 'queued', NULL, 4)", [
      page,
      '[{"op":"delete","id":"stroke","baseRev":7}]',
    ]);
  });

type Seed = (app: App) => Promise<unknown>;

/** The account holds the work from `seed`, another account holds a locked edit, and the app was closed. */
async function closedWithWork(seed: Seed) {
  const device = await ipad();
  const before = launch(device);
  await seed(before);
  await lockTeamEdit(before, neighbour);
  await before.quit();
  return device;
}

/** The copy of the account's data was set aside, and an empty one was opened in its place. */
async function besideEmptyCopy(device: Ipad) {
  const active = await device.directory(account);
  const quarantine = active.replace("/accounts/", "/quarantine/");
  await device.files.mkdir(join(quarantine, ".."), false);
  await device.files.move(active, quarantine);
  await device.files.mkdir(active, false);
  const image = () => readFile(join(quarantine, "replica.sqlite"));
  const original = await image();
  const app = launch(device);
  const replica = await app.open(account);
  return {
    device,
    app,
    replica,
    active,
    async begin(reason: AccountRecoveryReason) {
      const recovery = app.recovery(account);
      await recovery.begin(reason, replica);
      expect(await recovery.finish()).toBe(false);
      expect(journal(device)).toMatchObject({ reason, phase: "choice", locked: true });
      return recovery;
    },
    /** Nothing was removed or changed, and nothing can be discarded. */
    async expectKept() {
      expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
      await expect(app.recovery(account).discard()).rejects.toThrow("Confirm discarding");
      expect(original.equals(await image())).toBe(true);
      expect(await lockedWork(app, neighbour)).toEqual(stillLocked);
    },
  };
}

interface SetAside {
  device: Ipad;
  f: Awaited<ReturnType<typeof besideEmptyCopy>>;
}
const it = test as TestAPI<SetAside>;

/** Each test gets its own iPad. Writing three replicas durably is slow on a busy disk, so it isn't part of the test's own time. */
function setAsideBeforeEach(seed: Seed) {
  beforeEach<SetAside>(async (context) => {
    context.device = await closedWithWork(seed);
  });
  beforeEach<SetAside>(async (context) => {
    context.f = await besideEmptyCopy(context.device);
  });
}

const lockedTeamText: Seed = (app) => lockTeamEdit(app, account);
const body = (content: string) => JSON.parse(content.slice(content.indexOf("{"))) as Record<string, unknown>;

describe("a set-aside copy beside an empty one", () => {
  describe("with a locked team edit set aside", () => {
    setAsideBeforeEach(lockedTeamText);

    it.for(["sign_out", "session_revoked", "account_deleted_recovered"] as const)("offers and shares no empty export (%s)", async (reason, { f }) => {
      const recovery = await f.begin(reason);
      const share = vi.fn(async () => true);
      expect(await recovery.hasExportableWork()).toBe(false);
      expect(await recovery.export(share, String)).toBe(false);
      expect(share).not.toHaveBeenCalled();
      await f.expectKept();
      await expect(f.app.manager.delete(stored(account), { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
      await f.expectKept();
    });

    it("shares no empty export before an account deletion, and still reports the other work", async ({ f }) => {
      const share = vi.fn(async () => true);
      expect(await f.app.recovery(account).exportBeforeDeletion(share, String)).toBe(false);
      expect(share).not.toHaveBeenCalled();
      expect(await f.app.recovery(account).deletionCounts()).toMatchObject({ otherWork: true });
    });
  });

  describe("with the account's own drawing set aside", () => {
    setAsideBeforeEach(async (app) => drawOn(await app.open(account), "own-board"));

    it("offers the set-aside work itself once it can be read", async ({ f }) => {
      const recovery = await f.begin("sign_out");
      expect(await recovery.hasExportableWork()).toBe(false);
      await f.expectKept();
      await f.app.quit();
      await f.device.files.remove(f.active);
      const next = launch(f.device).recovery(account);
      expect(await next.finish()).toBe(false);
      expect(await next.hasExportableWork()).toBe(true);
      const share = vi.fn(async (content: string) => {
        expect(body(content)).toMatchObject({ surfaceInkOps: [{ page_id: "own-board" }], unreadable: [] });
        return true;
      });
      const result = vi.fn();
      expect(await next.export(share, String, result)).toBe(true);
      expect(share).toHaveBeenCalledOnce();
      expect(result.mock.calls).toEqual([["exported"]]);
    });
  });

  describe.each(["locked", "damaged"] as const)("with the account's own drawing and %s work set aside", (work) => {
    const damaged = work === "damaged";
    setAsideBeforeEach(async (app) => {
      await drawOn(await app.open(account), "own-board");
      if (!damaged) return lockTeamEdit(app, account);
      await (
        await app.open(account)
      ).write(function* (tx) {
        yield* tx.run({ table: "surface_ink_ops" }, "INSERT INTO surface_ink_ops VALUES (8, 'damaged', 'own-board', '[broken', NULL, 'queued', NULL, 4)");
      });
    });

    it(`says that the set-aside copy's own ${work} work is missing from its export`, async ({ f }) => {
      await f.app.quit();
      await f.device.files.remove(f.active);
      const recovery = launch(f.device).recovery(account);
      const share = vi.fn(async (_content: string) => true);
      const result = vi.fn();
      await recovery.exportBeforeDeletion(share, String, result);
      expect(body(share.mock.calls[0]![0])).toMatchObject({ surfaceInkOps: [{ page_id: "own-board" }], unreadable: damaged ? ["surface_ink_ops"] : [] });
      expect(share.mock.calls[0]![0]).not.toContain("team-page");
      expect(result.mock.calls).toEqual([["incomplete"]]);
    });
  });
});

describe("a set-aside copy beside one with work of its own", () => {
  setAsideBeforeEach(lockedTeamText);

  async function expectShared(f: SetAside["f"], content: Record<string, unknown>) {
    const recovery = await f.begin("sign_out");
    expect(await recovery.hasExportableWork()).toBe(true);
    const share = vi.fn(async (text: string) => {
      expect(body(text)).toMatchObject({ documentUpdates: [], unreadable: ["quarantine"], ...content });
      expect(text).not.toContain("team-page");
      expect(text).not.toContain(Buffer.from(lockedBytes).toString("base64url"));
      return true;
    });
    // The set-aside copy isn't in the file, so the export never counts as complete.
    const result = vi.fn();
    expect(await recovery.export(async () => false, String, result)).toBe(false);
    expect(result).not.toHaveBeenCalled();
    expect(await recovery.export(share, String, result)).toBe(false);
    expect(share).toHaveBeenCalledOnce();
    expect(result.mock.calls).toEqual([["incomplete"]]);
    await f.expectKept();
  }

  it("exports that work and says that the set-aside copy is missing", async ({ f }) => {
    await drawOn(f.replica, "own-board");
    await expectShared(f, { surfaceInkOps: [{ page_id: "own-board" }] });
    expect(await f.replica.read("SELECT page_id FROM surface_ink_ops")).toEqual([{ page_id: "own-board" }]);
  });

  it("exports the files that were to be renamed or deleted", async ({ f }) => {
    await f.replica.write(function* (tx) {
      const target = { selection: "{}", databaseId: "database", rowId: "row", rowTitle: "Row" };
      yield* queueFileChange(tx, target, { id: "a", filename: "a.txt" }, { newName: "b.txt" }, "first");
      yield* queueFileChange(tx, target, { id: "c", filename: "c.txt" }, { used: true }, "second");
    });
    await expectShared(f, {
      fileChanges: [
        { databaseId: "database", rowId: "row", rowTitle: "Row", fileId: "a", filename: "a.txt", newName: "b.txt" },
        { databaseId: "database", rowId: "row", rowTitle: "Row", fileId: "c", filename: "c.txt", delete: true },
      ],
    });
  });

  it("exports a kept file whose refused cell edit is not exported itself", async ({ f }) => {
    const command = { id: "edit", type: "row.setCells", dependsOn: [], payload: { databaseId: "database", id: "row", values: {} } };
    await f.replica.write(function* (tx) {
      yield* tx.run(
        { table: "sync_outbox" },
        `INSERT INTO sync_outbox (id, command, effect, generation, session, state, reason) VALUES ('edit', ?, '{}', 'generation', 'session', 'not_sent', 'conflicted')`,
        [JSON.stringify(command)],
      );
      yield* tx.run(
        { table: "database_file_uploads" },
        `INSERT INTO database_file_uploads (id, selection, database_id, row_id, property_id, row_title, property_name, hash, size, filename, media_type, start_request, finalize_request, command_id)
         VALUES ('kept', '{}', 'database', 'row', 'files', 'Row', 'Files', ?, 3, 'notes.txt', 'text/plain', 'start', 'finalize', 'edit')`,
        ["c".repeat(64)],
      );
    });
    // Its bytes were never stored here, so the export says that the file is missing too.
    await expectShared(f, {
      commands: [],
      fileCells: [{ keptId: "kept", filename: "notes.txt", separateFile: null }],
      unreadable: ["quarantine", "attachments"],
    });
  });
});

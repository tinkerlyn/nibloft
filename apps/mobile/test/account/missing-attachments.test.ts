import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import { shareWork } from "../../src/account/recovery/native";
import { accountKey } from "../../src/connection/types";
import { pendingFileCellWork } from "../../src/database/files/uploads";
import { pendingFileWork } from "../../src/file/queue";
import type { ReplicaFiles } from "../../src/storage/driver";
import { account, ipad, lockTeamEdit, lockedWork, stillLocked, stored, type App, type Ipad } from "./deleted-account-fixture";
import { attach, attachmentKinds, body, loseFile, originalOf, separateFiles, type AttachmentKind } from "./attachment-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const native = vi.hoisted(() => ({ files: {} as ReplicaFiles, share: vi.fn() }));
vi.mock("react-native", () => ({ Share: { sharedAction: "shared", share: native.share } }));
vi.mock("../../src/storage/expo", () => ({
  expoReplicaFiles: new Proxy({}, { get: (_target, name) => native.files[name as keyof ReplicaFiles] }),
}));

/** What the person got from the share sheets, by file name. */
const received = new Map<string, string>();
const workFile = "Nibloft-unsent-work.txt";
const save = async ({ url }: { url: string }) => {
  const path = fileURLToPath(url);
  received.set(basename(path), await readFile(path, "utf8"));
  return { action: "shared" };
};
beforeEach(() => {
  received.clear();
  native.share.mockReset().mockImplementation(save);
});

async function start(fault: Partial<ReplicaFiles> = {}) {
  const device = await ipad();
  native.files = { ...device.files, ...fault };
  return { device, app: launch(device, fault) };
}
function launch(device: Ipad, fault: Partial<ReplicaFiles> = {}) {
  const app = device.launch(fault);
  for (const work of [pendingFileWork, pendingFileCellWork]) app.manager.registerUnsentWork(work);
  return app;
}
const openReplica = (app: App) => app.open(account);
const journal = (device: Ipad) => JSON.parse(device.journals.get(accountKey(account)) ?? "null") as RecoveryIntent | null;
const leftovers = async (device: Ipad) => readdir(join(dirname(dirname(await device.directory(account))), "recovery-exports")).catch(() => []);

/** Exports in one of the two flows, with the app's own share sheet. */
async function exportWork(app: App, flow: "recovery" | "deletion") {
  const recovery = app.recovery(account);
  const result = vi.fn();
  if (flow === "deletion") return { shared: await recovery.exportBeforeDeletion(shareWork, String, result), result };
  if (!(await recovery.getIntent())) {
    await recovery.begin("sign_out", await openReplica(app));
    expect(await recovery.finish()).toBe(false);
  }
  return { shared: await recovery.export(shareWork, String, result), result };
}
const flows = ["recovery", "deletion"] as const;
const cases = flows.flatMap((flow) => attachmentKinds.map((kind) => [flow, kind] as const));

describe("an unsent attachment whose file is missing", () => {
  it.each(cases)("makes the %s export incomplete for a %s, and keeps the other files", async (flow, kind) => {
    const { device, app } = await start();
    const replica = await openReplica(app);
    const kept = await attach(replica, "cell", "kept");
    const lost = await attach(replica, kind, "lost");
    await loseFile(device, lost);
    const { shared, result } = await exportWork(app, flow);
    expect(result.mock.calls).toEqual([["incomplete"]]);
    expect(shared).toBe(false);
    expect([...received.keys()]).toEqual([kept.name, workFile]);
    expect(received.get(kept.name)).toBe(kept.text);
    const content = received.get(workFile)!;
    expect(separateFiles(content, kind)).toContain(null);
    expect(separateFiles(content, "cell")).toContain(kept.name);
    expect(content).toContain(lost.hash);
    expect(content).not.toContain(lost.name);
    expect(body(content).unreadable).toEqual(["attachments"]);
    expect(await leftovers(device)).toEqual([]);
  });

  it.each(cases)("does the same in the %s flow when the file of a %s goes while the export runs", async (flow, kind) => {
    const { device, app } = await start();
    const replica = await openReplica(app);
    const kept = await attach(replica, "cell", "kept");
    const lost = await attach(replica, kind, "lost");
    const original = await originalOf(device, lost);
    native.files.copy = async (from, to, excluded) => {
      if (from === original) await device.files.remove(original);
      return device.files.copy(from, to, excluded);
    };
    const { shared, result } = await exportWork(app, flow);
    expect(result.mock.calls).toEqual([["incomplete"]]);
    expect(shared).toBe(false);
    expect([...received.keys()]).toEqual([kept.name, workFile]);
    expect(received.get(workFile)).not.toContain(lost.name);
    expect(separateFiles(received.get(workFile)!, kind)).toContain(null);
    expect(await leftovers(device)).toEqual([]);
  });

  it.each(["can't be opened", "is only partly copied", "was damaged"] as const)("never passes on a copy that %s", async (fault) => {
    const { device, app } = await start();
    const lost = await attach(await openReplica(app), "page", "lost");
    const original = await originalOf(device, lost);
    if (fault === "was damaged") await writeFile(original, "something else");
    else
      native.files.copy = async (from, to, excluded) => {
        if (from !== original) return device.files.copy(from, to, excluded);
        if (fault === "is only partly copied") await writeFile(to, "attach");
        throw new Error("EACCES");
      };
    const { result } = await exportWork(app, "deletion");
    expect(result.mock.calls).toEqual([["incomplete"]]);
    expect([...received.keys()]).toEqual([workFile]);
  });

  it("still exports the rest when storage can't look for one file", async () => {
    const broken = { path: "" };
    const device = await ipad();
    native.files = device.files;
    const app = launch(device, { exists: (path) => (path === broken.path ? Promise.reject(new Error("EACCES")) : device.files.exists(path)) });
    const replica = await openReplica(app);
    const kept = await attach(replica, "cover", "kept");
    broken.path = await originalOf(device, await attach(replica, "page", "lost"));
    const { result } = await exportWork(app, "deletion");
    expect(result.mock.calls).toEqual([["incomplete"]]);
    expect([...received.keys()]).toEqual([kept.name, workFile]);
  });

  it.each(["before", "during"] as const)("never removes the rest automatically when it went missing %s the export", async (when) => {
    const { device, app } = await start();
    const replica = await openReplica(app);
    const lost = await attach(replica, "cover", "lost");
    const original = await originalOf(device, lost);
    if (when === "before") await loseFile(device, lost);
    else
      native.files.copy = async () => {
        await device.files.remove(original);
        throw new Error("ENOENT");
      };
    await dropUploadHolds(device, app);
    const next = launch(device);
    const { shared, result } = await exportWork(next, "recovery");
    expect(await device.files.exists(await device.directory(account))).toBe(true);
    expect(journal(device)).toMatchObject({ phase: "choice" });
    expect(result.mock.calls).toEqual([["incomplete"]]);
    expect(shared).toBe(false);
    // Only the person's own answer discards it.
    const recovery = next.recovery(account);
    await expect(recovery.discard()).rejects.toThrow("Confirm discarding");
    await recovery.confirmation(true);
    expect(await recovery.discard()).toBe(true);
    expect(await device.files.exists(await device.directory(account))).toBe(false);
  });

  it("says nothing when a share sheet is closed, and shares nothing more", async () => {
    const { device, app } = await start();
    const replica = await openReplica(app);
    await attach(replica, "cell", "kept");
    await loseFile(device, await attach(replica, "page", "lost"));
    for (const closed of [1, 2]) {
      native.share.mockReset().mockImplementation(async (content) => (native.share.mock.calls.length === closed ? { action: "dismissed" } : save(content)));
      const { shared, result } = await exportWork(app, "deletion");
      expect(shared).toBe(false);
      expect(result).not.toHaveBeenCalled();
      expect(native.share).toHaveBeenCalledTimes(closed);
    }
    expect(await leftovers(device)).toEqual([]);
  });

  it("fails without a result when the work itself can't be written", async () => {
    const { device, app } = await start();
    await attach(await openReplica(app), "cell", "kept");
    native.files.writeText = () => Promise.reject(new Error("ENOSPC"));
    const result = vi.fn();
    await expect(app.recovery(account).exportBeforeDeletion(shareWork, String, result)).rejects.toThrow("ENOSPC");
    expect(result).not.toHaveBeenCalled();
    expect(native.share).not.toHaveBeenCalled();
    expect(await leftovers(device)).toEqual([]);
  });

  it("reports the export as complete once every file is there", async () => {
    const { app } = await start();
    const replica = await openReplica(app);
    const all = [];
    for (const kind of attachmentKinds) all.push(await attach(replica, kind));
    const { shared, result } = await exportWork(app, "deletion");
    expect(shared).toBe(true);
    expect(result.mock.calls).toEqual([["exported"]]);
    expect([...received.keys()].sort()).toEqual([...all.map(({ name }) => name), workFile].sort());
    expect(body(received.get(workFile)!).unreadable).toBeUndefined();
  });

  it("shares every file it names when two cells keep the same bytes under different names", async () => {
    const { app } = await start();
    const replica = await openReplica(app);
    const one = await attach(replica, "cell", "same", "one.txt");
    const other = await attach(replica, "cell", "same", "other.md");
    const { result } = await exportWork(app, "deletion");
    expect(result.mock.calls).toEqual([["exported"]]);
    expect(separateFiles(received.get(workFile)!, "cell")).toEqual([one.name, other.name]);
    expect([...received.keys()]).toEqual([one.name, other.name, workFile]);
  });
});

/** Removes the upload holds, so that nothing but the export's own answer keeps the account's data. */
async function dropUploadHolds(device: Ipad, app: App) {
  await app.quit();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(await device.directory(account), "replica.sqlite"));
  db.exec("DELETE FROM replica_blob_holds");
  db.close();
}

describe("locked work beside a missing file", () => {
  it("names neither the locked work nor its file", async () => {
    const { device, app } = await start();
    await lockTeamEdit(app, account);
    const replica = await openReplica(app);
    const held = await attach(replica, "page", "held");
    await replica.write(function* (tx) {
      yield* tx.run({ table: "file_page_outbox" }, "UPDATE file_page_outbox SET failure = ?", [JSON.stringify({ message: "typedCreate.noAccess" })]);
    });
    const lost = await attach(replica, "cell", "lost");
    await loseFile(device, held);
    await loseFile(device, lost);
    const { result } = await exportWork(app, "deletion");
    expect(result.mock.calls).toEqual([["incomplete"]]);
    const content = received.get(workFile)!;
    expect([...received.keys()]).toEqual([workFile]);
    expect(content).not.toContain(held.hash);
    expect(content).not.toContain("Chapter");
    expect(content).not.toContain("team-page");
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    await expect(app.manager.delete(stored(account), { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
  });
});

describe("a copy that was set aside", () => {
  async function setAside(kind: AttachmentKind) {
    const { device, app } = await start();
    const replica = await openReplica(app);
    const kept = await attach(replica, "cell", "kept");
    const lost = await attach(replica, kind, "lost");
    await app.quit();
    const active = await device.directory(account);
    const quarantine = active.replace("/accounts/", "/quarantine/");
    await device.files.mkdir(dirname(quarantine), false);
    await device.files.move(active, quarantine);
    return { device, kept, lost, quarantine, original: join(quarantine, "originals", lost.hash), app: launch(device) };
  }

  it.each(["page_cover_drafts", "database_file_uploads"])("says that a damaged record of %s is missing from its export", async (table) => {
    const f = await setAside("cover");
    const salvage = f.app.manager.salvageQuarantined.bind(f.app.manager);
    vi.spyOn(f.app.manager, "salvageQuarantined").mockImplementation(async (identity) => {
      const recovered = await salvage(identity);
      for (const work of Object.values(recovered.featureWork)) if (work[table]) work[table] = { ...work[table], unreadable: 1, exact: false };
      return recovered;
    });
    const { shared, result } = await exportWork(f.app, "deletion");
    expect(shared).toBe(false);
    expect(result.mock.calls).toEqual([["incomplete"]]);
    expect(body(received.get(workFile)!).unreadable).toEqual([table]);
  });

  const moments = cases.flatMap(([flow, kind]) => (["was already missing", "goes while it runs"] as const).map((when) => [flow, kind, when] as const));
  it.each(moments)("makes its %s export incomplete when the file of a %s %s", async (flow, kind, when) => {
    const f = await setAside(kind);
    if (when === "was already missing") await f.device.files.remove(f.original);
    else
      native.files.copy = async (from, to, excluded) => {
        if (from === f.original) await f.device.files.remove(from);
        return f.device.files.copy(from, to, excluded);
      };
    if (flow === "recovery") f.device.journals.set(accountKey(account), JSON.stringify({ reason: "sign_out", phase: "choice" }));
    const { shared, result } = await exportWork(f.app, flow);
    expect(result.mock.calls).toEqual([["incomplete"]]);
    expect(shared).toBe(false);
    expect([...received.keys()]).toEqual([f.kept.name, workFile]);
    expect(received.get(workFile)).not.toContain(f.lost.name);
    expect(body(received.get(workFile)!).unreadable).toContain("attachments");
    expect(await f.device.files.exists(f.quarantine)).toBe(true);
  });
});

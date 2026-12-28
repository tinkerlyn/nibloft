import { describe, expect, it, vi } from "vitest";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import { accountKey } from "../../src/connection/types";
import { acknowledgeDocumentUpdate } from "../../src/storage";
import { ReplicaError } from "../../src/storage/errors";
import {
  account,
  cleanup,
  deletedWithLockedEdit,
  expectUnconfirmed,
  injected,
  ipad,
  lockedWork,
  lockTeamEdit,
  neighbour,
  session,
  stillLocked,
  type App,
  type Ipad,
} from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const key = accountKey(account);
const journal = (device: Ipad) => JSON.parse(device.journals.get(key) ?? "null") as RecoveryIntent | null;
const store = (device: Ipad, intent: RecoveryIntent) => device.journals.set(key, JSON.stringify(intent));
const write = async (app: App, table: string, sql: string) =>
  (await app.open(account)).write(function* (tx) {
    yield* tx.run({ table }, sql);
  });
/** What a sync does once the server confirmed the access again. */
const unlock = (app: App) => write(app, "document_edit_holds", "DELETE FROM document_edit_holds");
const lock = (app: App, generation = "a".repeat(32)) =>
  write(app, "document_edit_holds", `INSERT INTO document_edit_holds (page_id, generation) VALUES ('team-page', '${generation}')`);
const sent = async (app: App) => (await app.open(account)).write((tx) => acknowledgeDocumentUpdate(tx, "team-page", "locked"));

/** The account signed out, and locked team text is what recovery waits on. */
async function signedOut() {
  const device = await ipad();
  const app = device.launch();
  await lockTeamEdit(app, account);
  await lockTeamEdit(app, neighbour);
  await app.client.signOut(account);
  expect(await app.recovery(account).finish()).toBe(false);
  expect(journal(device)).toMatchObject({ reason: "sign_out", phase: "choice", locked: true });
  return { device, app };
}

/** The choice as an earlier release, or an interrupted launch, could leave it. */
function unmark(device: Ipad, phase: "choice" | "confirm" = "choice") {
  const { locked: _locked, ...intent } = journal(device)!;
  store(device, { ...intent, phase });
}

/** The locks can't be read: storage is busy, or the open database is damaged and could not be set aside. */
const failures = [
  ["storage is busy", new ReplicaError("busy", "Injected contention")],
  ["the damaged database could not be set aside", new ReplicaError("corrupt", "Injected damage")],
] as const;
function failOpen(app: App, error: Error) {
  const open = vi.spyOn(app.manager, "open").mockRejectedValue(error);
  cleanup.push(() => open.mockRestore());
  return open;
}

describe("the locked mark of an offered choice", () => {
  it.each(["choice", "confirm"] as const)("is set when recovery comes back to a %s without it, before anything is tapped", async (phase) => {
    const { device, app } = await signedOut();
    unmark(device, phase);
    await app.quit();
    const next = device.launch();
    expect(await next.recovery(account).finish()).toBe(false);
    expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
    await expect(next.recovery(account).discard()).rejects.toThrow("Confirm discarding");
    expect(await next.recovery(account).hasExportableWork()).toBe(false);
    expect(await lockedWork(next, account)).toEqual(stillLocked);
  });

  it("is set when work locks between the check and the removal", async () => {
    const { device, app } = await signedOut();
    await unlock(app);
    store(device, { reason: "sign_out", phase: "discard", scrubbed: true, personalScrubbed: true, inkScrubbed: true, documentScrubbed: true });
    const remove = app.manager.delete.bind(app.manager);
    vi.spyOn(app.manager, "delete").mockImplementationOnce(async (...args) => {
      await lock(app);
      return remove(...args);
    });
    expect(await app.recovery(account).finish()).toBe(false);
    expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it("counts a lock from any generation of the account's data", async () => {
    const { device, app } = await signedOut();
    await unlock(app);
    await lock(app, "b".repeat(32));
    unmark(device);
    expect(await app.recovery(account).reconcile()).toMatchObject({ phase: "choice", locked: true });
  });

  it("goes once the lock is gone, and the unlocked work gets the usual choice", async () => {
    const { device, app } = await signedOut();
    await unlock(app);
    expect(await app.recovery(account).finish()).toBe(false);
    expect(journal(device)).toMatchObject({ phase: "choice" });
    expect(journal(device)?.locked).toBeUndefined();
    expect((await lockedWork(app, account)).bytes).toEqual(stillLocked.bytes);
    // A new sign-in that is already there is not signed out for it.
    expect(await app.recovery(account).credentialToRetire("online")).toBe(false);
    // Another account's lock is its own.
    expect(await lockedWork(app, neighbour)).toEqual(stillLocked);
  });

  it("ends recovery when the unlocked work was already sent", async () => {
    const { device, app } = await signedOut();
    await unlock(app);
    await sent(app);
    expect(await app.recovery(account).finish()).toBe(true);
    expect(journal(device)).toBeNull();
    expect(await lockedWork(app, neighbour)).toEqual(stillLocked);
  });

  it("is not carried into the discard confirmation, and does not leave it open", async () => {
    const { device, app } = await signedOut();
    await unlock(app);
    await app.recovery(account).confirmation(true);
    expect(journal(device)).toMatchObject({ phase: "confirm" });
    expect(journal(device)?.locked).toBeUndefined();
    await lock(app);
    expect(await app.recovery(account).discard()).toBe(false);
    expect(journal(device)).toMatchObject({ phase: "choice", locked: true });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });
});

describe.each(failures)("when %s", (_name, error) => {
  it("keeps the locked mark and does not call the work unlocked", async () => {
    const { device, app } = await signedOut();
    const before = journal(device);
    const open = failOpen(app, error);
    await expect(app.recovery(account).reconcile()).rejects.toBe(error);
    expect(await app.recovery(account).finish()).toBe(false);
    await expect(app.recovery(account).hasExportableWork()).rejects.toThrow();
    expect(journal(device)).toEqual(before);
    open.mockRestore();
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it("removes and discards nothing", async () => {
    const { device, app } = await signedOut();
    const remove = vi.spyOn(app.manager, "delete");
    const open = failOpen(app, error);
    store(device, { reason: "sign_out", phase: "purge" });
    await expect(app.recovery(account).finish()).rejects.toBe(error);
    store(device, { reason: "sign_out", phase: "confirm" });
    await expect(app.recovery(account).discard()).rejects.toBe(error);
    expect(journal(device)).toMatchObject({ phase: "confirm" });
    expect(remove).not.toHaveBeenCalled();
    open.mockRestore();
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });
});

it("reads the locks again when the account's recovery changed meanwhile", async () => {
  const { device, app } = await signedOut();
  await unlock(app);
  const recovery = app.recovery(account);
  // The account ends again, and its team text locks, after the first answer was read.
  const quarantine = vi.spyOn(app.manager, "hasQuarantine").mockImplementationOnce(async () => {
    await lock(app);
    store(device, { ...journal(device)!, reason: "session_revoked" });
    return false;
  });
  cleanup.push(() => quarantine.mockRestore());
  expect(await recovery.reconcile()).toMatchObject({ reason: "session_revoked", phase: "choice", locked: true });
  expect(await lockedWork(app, account)).toEqual(stillLocked);
});

it("remembers the ended session when the account's data was not open as it signed out, so a new one can open it", async () => {
  const device = await ipad();
  const app = device.launch();
  await lockTeamEdit(app, account);
  await app.recovery(account).begin("sign_out");
  expect(await app.recovery(account).finish()).toBe(false);
  expect(journal(device)).toMatchObject({ phase: "choice", locked: true, scrubbed: true, expiredSession: session });
});

describe("an open erase confirmation", () => {
  it("does not outlive the lock it was about", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const recovery = app.recovery(account);
    expect(await recovery.reviewErase()).toBe(true);
    await unlock(app);
    expect(await recovery.finish()).toBe(false);
    expect(journal(device)?.locked).toBeUndefined();
    await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    expect((await lockedWork(app, account)).bytes).toEqual(stillLocked.bytes);
  });

  it("does not carry over to a later recovery of the same account", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const recovery = app.recovery(account);
    expect(await recovery.reviewErase()).toBe(true);
    device.journals.delete(key);
    await recovery.begin("account_deleted", await app.open(account));
    expect(await recovery.finish()).toBe(false);
    await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it("is not opened when the locks can't be read", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const before = journal(device);
    const open = failOpen(app, new ReplicaError("busy", "Injected contention"));
    await expect(app.recovery(account).reviewErase()).rejects.toThrow("Injected contention");
    await expect(app.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
    open.mockRestore();
    expect(journal(device)).toEqual(before);
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });
});

it("never offers to erase revoked team work without the deletion, also after the marks were reconciled", async () => {
  const { device, app } = await signedOut();
  unmark(device);
  await app.recovery(account).reconcile();
  await expectUnconfirmed(device, app);
});

it("retries a removal that failed after the work unlocked", async () => {
  const { device, app } = await signedOut();
  await unlock(app);
  await sent(app);
  const remove = vi.spyOn(app.manager, "delete").mockImplementationOnce(injected);
  await expect(app.recovery(account).finish()).rejects.toThrow("Injected storage failure");
  expect(journal(device)).toMatchObject({ phase: "purge", credentialRetired: true });
  expect(await app.recovery(account).finish()).toBe(true);
  expect(remove).toHaveBeenCalledTimes(2);
});

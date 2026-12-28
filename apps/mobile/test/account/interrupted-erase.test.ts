import { describe, expect, it, vi } from "vitest";
import { deletionPath } from "../../src/account/deletion/flow";
import { accountKey } from "../../src/connection/types";
import { recoveryUpdate } from "../../src/document/edit/access";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { appendDocumentUpdate } from "../../src/storage";
import { replaceCatalog } from "../../src/sync/catalog";
import {
  account,
  email,
  session,
  sidebar,
  ownPage,
  watermark,
  signedIn,
  revokedSession,
  injected,
  ipad,
  type Ipad,
  type App,
  stored,
  lockTeamEdit,
  lockedWork,
  stillLocked,
  deletedWithLockedEdit,
  expectErased,
  settle,
  deletedElsewhere,
  expectUnconfirmed,
} from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Whether the text is still stored, as it was typed or as recovery keeps it once the account's access ended. */
async function ownWork(app: App) {
  const replica = await app.open(account);
  const rows = await replica.read<{ bytes: Uint8Array }>(
    `SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local'
     UNION ALL SELECT bytes FROM sync_detached_updates WHERE page_id = ?`,
    [ownPage.id, ownPage.id],
  );
  return rows.some(({ bytes }) => Buffer.from(bytes).includes("Own typing"));
}

/** The server confirmed the deletion, and the only unsent work left is the person's own, which isn't locked. */
async function deletedWithOwnWork() {
  const device = await ipad();
  const app = device.launch();
  const frames: MobileCatalogEntry[] = [ownPage, sidebar];
  const replica = await app.open(account);
  await replaceCatalog(replica, session, watermark(frames, "1"), frames, 1_000);
  await replica.write((tx) => appendDocumentUpdate(tx, { pageId: ownPage.id, operationId: "own", bytes: recoveryUpdate("Own typing"), origin: "local" }));
  device.editEntry({ status: "signed_out", deletionIntent: "confirmed" });
  device.keychain.delete(accountKey(account));
  return { device, app };
}

describe("an interrupted erase", () => {
  /** Fails at one storage step: writing the durable marker, or removing the files after it. */
  function broken(device: Ipad, at: "before the marker" | "after the marker") {
    const files = device.files;
    if (at === "before the marker")
      return { mkdir: (path: string, excluded: boolean) => (path.includes("/tombstones/") ? injected() : files.mkdir(path, excluded)) };
    return { remove: async (path: string) => (path === (await device.directory(account)) ? injected() : files.remove(path)) };
  }

  it.each(["before the marker", "after the marker"] as const)("finishes on the next launch when it stopped %s", async (at) => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    const failing = device.launch(broken(device, at));
    expect(await failing.deletion.resume(account)).toBe("recovery");
    expect(await failing.recovery(account).reviewErase()).toBe(true);
    await expect(failing.recovery(account).eraseLocked()).rejects.toMatchObject({ code: "file-io" });
    expect(await failing.recovery(account).getIntent()).toMatchObject({ phase: "erase", eraseConsent: stored(account) });
    expect(await device.tombstones()).toHaveLength(at === "after the marker" ? 1 : 0);
    if (at === "before the marker") expect(await lockedWork(failing, account)).toEqual(stillLocked);
    await failing.quit();

    const next = device.launch();
    expect(await next.deletion.resume(account)).toBe("deleted");
    await expectErased(device, next);
    expect(device.entry(account)).toBeUndefined();
  });

  it("can be tried again or called off while the edit is still there", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    let failing = true;
    const files = device.files;
    const next = device.launch({
      mkdir: (path, excluded) => (failing && path.includes("/tombstones/") ? injected() : files.mkdir(path, excluded)),
    });
    const recovery = next.recovery(account);
    expect(await recovery.reviewErase()).toBe(true);
    await expect(recovery.eraseLocked()).rejects.toMatchObject({ code: "file-io" });
    await recovery.cancelErase();
    failing = false;
    expect(await next.deletion.resume(account)).toBe("recovery");
    expect(await lockedWork(next, account)).toEqual(stillLocked);

    failing = true;
    expect(await recovery.reviewErase()).toBe(true);
    await expect(recovery.eraseLocked()).rejects.toMatchObject({ code: "file-io" });
    failing = false;
    expect(await recovery.eraseLocked()).toBe(true);
    await expectErased(device, next);
  });

  it("finishes when it is called off after the removal was committed", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    const fault = broken(device, "after the marker") as { remove: (path: string) => Promise<void> };
    let failing = true;
    const next = device.launch({ remove: (path) => (failing ? fault.remove(path) : device.files.remove(path)) });
    const recovery = next.recovery(account);
    expect(await recovery.reviewErase()).toBe(true);
    await expect(recovery.eraseLocked()).rejects.toMatchObject({ code: "file-io" });
    await expect(recovery.cancelErase()).rejects.toMatchObject({ code: "file-io" });
    expect((await recovery.getIntent())?.eraseConsent).toBeUndefined();
    failing = false;
    // Reading the data finishes the removal, so there is nothing left to confirm.
    expect(await recovery.reviewErase()).toBe(false);
    await expectErased(device, next);
  });

  it("offers the usual choice for unsent work that is no longer locked", async () => {
    const { device, app } = await deletedWithOwnWork();
    device.journals.set(accountKey(account), JSON.stringify({ reason: "account_deleted", phase: "choice", locked: true }));
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
    expect(await app.recovery(account).reviewErase()).toBe(false);
    const intent = await app.recovery(account).getIntent();
    expect(intent).toMatchObject({ reason: "account_deleted", phase: "choice" });
    expect(intent?.locked).toBeUndefined();
    expect(await device.files.exists(await device.directory(account))).toBe(true);
  });

  it.each(["choice", "confirm"] as const)("keeps the unsent work when the app comes back while the person is at the %s", async (phase) => {
    const { device, app } = await deletedWithOwnWork();
    // The discard reviewed before the deletion counted once. Whatever the lock kept from it is a new question.
    device.journals.set(accountKey(account), JSON.stringify({ reason: "account_deleted", phase: "choice", locked: true }));
    device.editEntry({ deletionDiscardReviewed: true });
    await app.quit();
    const next = device.launch();
    expect(await next.recovery(account).reviewErase()).toBe(false);
    if (phase === "confirm") await next.recovery(account).confirmation(true);
    for (let foreground = 0; foreground < 2; foreground++) {
      expect(await next.deletion.resume(account)).toBe("recovery");
      expect(await next.recovery(account).getIntent()).toMatchObject({ reason: "account_deleted", phase });
      expect(await ownWork(next)).toBe(true);
    }
    await next.quit();

    const restarted = device.launch();
    expect(await restarted.deletion.resume(account)).toBe("recovery");
    expect(await restarted.recovery(account).getIntent()).toMatchObject({ reason: "account_deleted", phase });
    expect(await ownWork(restarted)).toBe(true);
    // Only the person's own answer discards it.
    if (phase === "choice") await restarted.recovery(account).confirmation(true);
    expect(await restarted.recovery(account).discard()).toBe(true);
    expect(await device.files.exists(await device.directory(account))).toBe(false);
    expect(device.entry(account)).toBeUndefined();
  });
});

/** The erase removes the data, then the deleted account, and the journal last. */
describe("an erase that stops after the data is gone", () => {
  const starts: [string, () => Promise<{ device: Ipad; app: App }>, (app: App) => Promise<unknown>][] = [
    ["deleted on this iPad", deletedWithLockedEdit, (app) => app.deletion.resume(account)],
    ["deleted elsewhere", () => deletedElsewhere(), settle],
  ];
  const consent = { phase: "erase", eraseConsent: stored(account) };

  async function erase(app: App) {
    expect(await app.recovery(account).reviewErase()).toBe(true);
    await expect(app.recovery(account).eraseLocked()).rejects.toThrow();
  }

  it.each(starts)("removes the account on the next launch when the catalog failed once, for one %s", async (_name, start, resume) => {
    const { device, app } = await start();
    const deletions = device.requests.filter(({ path }) => path === deletionPath).length;
    device.broken.catalog = true;
    await erase(app);
    expect(await device.files.exists(await device.directory(account))).toBe(false);
    expect(await app.recovery(account).getIntent()).toMatchObject({ ...consent, erased: true });
    expect(device.entry(account)).toBeDefined();
    await app.quit();

    device.broken.catalog = false;
    const next = device.launch();
    const removals = vi.spyOn(next.manager, "delete");
    await resume(next);
    expect(removals).not.toHaveBeenCalled();
    expect(device.entry(account)).toBeUndefined();
    await expectErased(device, next);
    expect(device.requests.filter(({ path }) => path === deletionPath)).toHaveLength(deletions);
    await next.quit();
    await device.launch().client.initialize();
    expect(device.entry(account)).toBeUndefined();
  });

  it.each(starts)("finishes when the journal could not say that the data is gone, for one %s", async (_name, start, resume) => {
    const { device, app } = await start();
    await app.quit();
    const failing = device.launch({}, "saving that the data is gone");
    await resume(failing);
    await erase(failing);
    expect(await device.files.exists(await device.directory(account))).toBe(false);
    expect((await failing.recovery(account).getIntent())?.erased).toBeUndefined();
    await failing.quit();

    const next = device.launch();
    await resume(next);
    expect(device.entry(account)).toBeUndefined();
    await expectErased(device, next);
  });

  it("can't be called off, and finishes instead", async () => {
    const { device, app } = await deletedElsewhere();
    device.broken.catalog = true;
    await erase(app);
    device.broken.catalog = false;
    await app.recovery(account).cancelErase();
    expect(device.entry(account)).toBeUndefined();
    await expectErased(device, app);
  });

  it("removes the account when a confirmed discard stopped there", async () => {
    const { device, app } = await deletedWithOwnWork();
    device.editEntry({ status: "needs_sign_in", deletionIntent: undefined, deletedElsewhere: true });
    device.journals.set(accountKey(account), JSON.stringify({ reason: "sign_out", phase: "purge" }));
    await app.quit();
    const failing = device.launch();
    expect(await settle(failing)).toBe(false);
    expect(await ownWork(failing)).toBe(true);
    await failing.recovery(account).confirmation(true);
    device.broken.catalog = true;
    await expect(failing.recovery(account).discard()).rejects.toThrow();
    expect(await failing.recovery(account).getIntent()).toMatchObject({ ...consent, erased: true });
    await failing.quit();

    device.broken.catalog = false;
    const next = device.launch();
    expect(await settle(next)).toBe(true);
    expect(device.entry(account)).toBeUndefined();
    expect(device.journals.has(accountKey(account))).toBe(false);
  });

  it("never touches the work of the same account when it is back and signed in again", async () => {
    const { device, app } = await deletedElsewhere();
    await app.quit();
    const failing = device.launch({}, "removing the journal");
    await settle(failing);
    await erase(failing);
    expect(device.entry(account)).toBeUndefined();
    expect(await failing.recovery(account).getIntent()).toMatchObject({ ...consent, erased: true });
    await failing.quit();

    const next = device.launch();
    device.server.session = signedIn;
    await next.client.initialize();
    const { profile } = next.client.getSnapshot().profiles[0]!;
    await next.client.passwordSignIn(profile, { email, password: "a password", appVersion: "1.0.0" });
    await lockTeamEdit(next, account);
    // The session ends before the leftover was finished. That is a new recovery, and the old consent says nothing about it.
    device.server.session = revokedSession;
    await expect(next.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
    expect(await settle(next)).toBe(false);
    const intent = await next.recovery(account).getIntent();
    expect(intent).toMatchObject({ reason: "session_revoked", phase: "choice", locked: true });
    expect(intent?.eraseConsent).toBeUndefined();
    await expectUnconfirmed(device, next);
  });
});

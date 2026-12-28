import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import { accountKey } from "../../src/connection/types";
import {
  issuer,
  account,
  neighbour,
  json,
  teamPage,
  ownPage,
  deletedSession,
  unanswered,
  ipad,
  type Ipad,
  type App,
  stored,
  lockTeamEdit,
  lockedWork,
  stillLocked,
  deletedWithLockedEdit,
  expectErased,
} from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe("the server's recorded confirmation that an account was deleted", () => {
  it("comes from the reply to the deletion, belongs to one account and survives a restart", async () => {
    const { device, app } = await deletedWithLockedEdit();
    expect(device.entry(account)).toMatchObject({ status: "signed_out", deletionIntent: "confirmed", deletionDiscardReviewed: true });
    await app.quit();
    for (const client of [app.client, device.launch().client]) {
      expect(await client.confirmsAccountDeletion(account)).toBe(true);
      expect(await client.confirmsAccountDeletion(neighbour)).toBe(false);
      expect(await client.confirmsAccountDeletion({ ...account, instanceId: "2".repeat(32) })).toBe(false);
      expect(await client.confirmsAccountDeletion({ ...account, issuer: "https://clone.example.test" })).toBe(false);
    }
  });

  it("also comes from a later check that finds the deleted account", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    device.server.delete = unanswered;
    const reply = device.server.session;
    let asked = 0;
    device.server.session = (request) => (++asked === 1 ? reply(request) : unanswered(request));
    expect(await app.deleteAccount()).toBe("pending");
    expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
    device.server.session = deletedSession;
    expect(await app.deletion.resume(account)).toBe("recovery");
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
    expect(await app.recovery(account).getIntent()).toMatchObject({ reason: "account_deleted_recovered", phase: "choice", locked: true });
    expect(await app.recovery(account).reviewErase()).toBe(true);
    expect(await app.recovery(account).eraseLocked()).toBe(true);
    expect(await device.files.exists(await device.directory(account))).toBe(false);
  });

  it.each<[string, (device: Ipad, app: App) => Promise<unknown>]>([
    [
      "a deletion without an answer",
      async (device, app) => {
        device.server.delete = unanswered;
        const reply = device.server.session;
        let asked = 0;
        device.server.session = (request) => (++asked === 1 ? reply(request) : unanswered(request));
        expect(await app.deleteAccount()).toBe("pending");
        expect(device.entry(account)?.deletionIntent).toBe("pending");
      },
    ],
    [
      "a deletion the server refused",
      async (device, app) => {
        device.server.delete = () => json(409, { error: "sole_owner", message: "Team", spaces: [] });
        await expect(app.deleteAccount()).rejects.toMatchObject({ code: "api_error" });
      },
    ],
    [
      "a session that ended for an unknown reason during a deletion",
      async (device, app) => {
        const reply = device.server.session;
        let asked = 0;
        device.server.delete = unanswered;
        device.server.session = (request) => (++asked === 1 ? reply(request) : json(401, { error: "session_revoked" }));
        expect(await app.deleteAccount()).toBe("unconfirmed");
      },
    ],
    [
      "a deletion answered with a plain 401",
      async (device, app) => {
        device.server.delete = () => json(401, { error: "session_expired" });
        await expect(app.deleteAccount()).rejects.toMatchObject({ code: "session_expired" });
      },
    ],
    ["a sign-out", (_device, app) => app.client.signOut(account)],
    ["lost access in a signed-in account", async () => {}],
  ])("is absent after %s, and nothing can be erased", async (_name, end) => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    await end(device, app);
    const recovery = app.recovery(account);
    await recovery.finish();
    expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
    expect(await recovery.reviewErase()).toBe(false);
    await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    const eraseLocked = () => app.client.confirmsAccountDeletion(account);
    await expect(app.manager.delete(stored(account), { eraseLocked })).rejects.toMatchObject({ code: "pending-work" });
    await expect(app.manager.delete(stored(account), { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it("does not count while the account still has a credential or isn't signed out yet", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    device.keychain.set(accountKey(account), { accessToken: "a", refreshToken: "r", tokenUrl: issuer + "/api/oauth/token" });
    expect(await device.launch().client.confirmsAccountDeletion(account)).toBe(false);
    device.keychain.delete(accountKey(account));
    device.editEntry({ status: "active" });
    expect(await device.launch().client.confirmsAccountDeletion(account)).toBe(false);
    device.editEntry({ status: "signed_out", deletionIntent: "pending" });
    expect(await device.launch().client.confirmsAccountDeletion(account)).toBe(false);
  });
});

describe("erasing locked work after a confirmed deletion", () => {
  it("removes only the deleted account's data, after a separate confirmation", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const recovery = app.recovery(account);
    // Confirming the account's deletion did not cover the locked edit.
    expect(await recovery.getIntent()).toMatchObject({ reason: "account_deleted", phase: "choice", locked: true });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    expect(await lockedWork(app, account)).toEqual(stillLocked);

    expect(await recovery.reviewErase()).toBe(true);
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    expect(await recovery.eraseLocked()).toBe(true);
    await expectErased(device, app);
    expect(device.entry(account)).toBeUndefined();
  });

  it("never exports the locked edit, and exporting the rest leaves it locked", async () => {
    const { app } = await deletedWithLockedEdit(true);
    const recovery = app.recovery(account);
    const share = vi.fn(async (_content: string) => true);
    expect(await recovery.export(share, String)).toBe(true);
    expect(share).toHaveBeenCalledOnce();
    expect(share.mock.calls[0]?.[0]).toContain(ownPage.id);
    expect(share.mock.calls[0]?.[0]).not.toContain(teamPage.id);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it.each(["cancel", "decide later", "neither"] as const)("stays locked through resumes and restarts after the answer was %s", async (answer) => {
    const { device, app } = await deletedWithLockedEdit();
    expect(await app.recovery(account).reviewErase()).toBe(true);
    if (answer === "cancel") {
      await app.recovery(account).cancelErase();
      await expect(app.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
    }
    if (answer === "decide later") await app.recovery(account).decideLater();
    expect(await app.deletion.resume(account)).toBe("recovery");
    await app.quit();

    for (let restart = 0; restart < 2; restart++) {
      const next = device.launch();
      expect(await next.deletion.resume(account)).toBe("recovery");
      const intent = await next.recovery(account).getIntent();
      expect(intent).toMatchObject({ reason: "account_deleted", phase: "choice", locked: true });
      expect(intent?.deferred).toBe(answer === "decide later" ? true : undefined);
      expect(intent?.eraseConsent).toBeUndefined();
      // The confirmation that was open before the restart no longer counts.
      await expect(next.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
      expect(await lockedWork(next, account)).toEqual(stillLocked);
      await next.quit();
    }
  });

  it.each<[string, Partial<RecoveryIntent>]>([
    ["the reviewed discard", { phase: "discard" }],
    ["a purge", { phase: "purge" }],
    ["an erase the person agreed to", { phase: "erase", eraseConsent: stored(account), locked: true }],
  ])("keeps the edit when the journal holds %s but the connection has no confirmation", async (_name, intent) => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    device.journals.set(accountKey(account), JSON.stringify({ reason: "account_deleted", ...intent }));
    expect(await app.recovery(account).finish()).toBe(false);
    const saved = await app.recovery(account).getIntent();
    expect(saved).toMatchObject({ reason: "account_deleted", phase: "choice", locked: true });
    expect(saved?.eraseConsent).toBeUndefined();
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it.each<[string, RecoveryIntent["eraseConsent"]]>([
    ["another account", stored(neighbour)],
    ["another server", { ...stored(account), instanceId: "2".repeat(32) }],
    ["nobody", undefined],
  ])("refuses a stored consent for %s", async (_name, eraseConsent) => {
    const { device, app } = await deletedWithLockedEdit();
    device.journals.set(accountKey(account), JSON.stringify({ reason: "account_deleted", phase: "erase", locked: true, eraseConsent }));
    expect(await app.deletion.resume(account)).toBe("recovery");
    expect(await app.recovery(account).getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    expect(await lockedWork(app, neighbour)).toEqual(stillLocked);
  });

  it.each([1, 2, 3])("goes back to the choice when the confirmation is gone at check %i", async (gone) => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    const next = device.launch();
    let checks = 0;
    // The checks are: opening the confirmation, the person's answer, and storage as the removal commits.
    const recovery = next.recovery(account, async () => ++checks < gone);
    const reviewed = await recovery.reviewErase();
    expect(reviewed).toBe(gone > 1);
    if (gone < 3) await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    else expect(await recovery.eraseLocked()).toBe(false);
    expect(checks).toBe(gone);
    const intent = await recovery.getIntent();
    expect(intent).toMatchObject({ phase: "choice", locked: true });
    expect(intent?.eraseConsent).toBeUndefined();
    await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    expect(await lockedWork(next, account)).toEqual(stillLocked);
  });

  it("offers the erase for a choice saved before the lock was known", async () => {
    const { device, app } = await deletedWithLockedEdit();
    const { locked: _locked, ...older } = (await app.recovery(account).getIntent())!;
    device.journals.set(accountKey(account), JSON.stringify(older));
    await app.recovery(account).confirmation(true);
    expect(await app.recovery(account).getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });
});

describe("storage", () => {
  it("asks for the confirmation last, and keeps everything when it is refused or can't be read", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    const refused = vi.fn(async () => {
      expect(await device.tombstones()).toEqual([]);
      return false;
    });
    await expect(app.manager.delete(stored(account), { eraseLocked: refused, discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
    expect(refused).toHaveBeenCalledOnce();
    await expect(app.manager.delete(stored(account), { eraseLocked: () => Promise.reject(new Error("Keychain unavailable")) })).rejects.toThrow();
    expect(await device.tombstones()).toEqual([]);
    expect(await lockedWork(app, account)).toEqual(stillLocked);
  });

  it("removes a quarantined copy with locked work only with the confirmation", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    const active = await device.directory(account);
    const quarantined = active.replace("/accounts/", "/quarantine/");
    await device.files.mkdir(join(quarantined, ".."), false);
    await device.files.move(active, quarantined);

    const next = device.launch();
    expect(await next.deletion.resume(account)).toBe("recovery");
    await expect(next.manager.delete(stored(account), { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
    expect(await device.files.exists(quarantined)).toBe(true);
    expect(await next.recovery(account).reviewErase()).toBe(true);
    expect(await next.recovery(account).eraseLocked()).toBe(true);
    expect(await device.files.exists(quarantined)).toBe(false);
    await expectErased(device, next);
  });
});

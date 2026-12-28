import { describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { accountKey } from "../../src/connection/types";
import {
  account,
  neighbour,
  email,
  json,
  ownPage,
  teamPage,
  pagePath,
  type Answer,
  signedIn,
  deletedSession,
  revokedSession,
  expiredAccess,
  unanswered,
  injected,
  ipad,
  lockTeamEdit,
  lockedWork,
  stillLocked,
  expectErased,
  sources,
  settle,
  deletedElsewhere,
  expectUnconfirmed,
} from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** A deletion made on the web or another device. This iPad hears of it only when its own credential is refused. */
describe("an account deleted elsewhere", () => {
  it.each(sources)("keeps the edit locked and records the server's confirmation from %s for this account only", async (_name, hear) => {
    const { device, app } = await deletedElsewhere(hear);
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
    expect(device.entry(account)?.deletionIntent).toBeUndefined();
    expect(device.entry(neighbour)?.deletedElsewhere).toBeUndefined();
    expect(device.keychain.has(accountKey(account))).toBe(false);
    expect(device.server.delete).not.toHaveBeenCalled();
    await app.quit();
    for (let restart = 0; restart < 2; restart++) {
      const next = device.launch();
      expect(await settle(next)).toBe(false);
      expect(await next.recovery(account).getIntent()).toMatchObject({ reason: "session_revoked", phase: "choice", locked: true });
      expect(await next.client.confirmsAccountDeletion(account)).toBe(true);
      for (const other of [neighbour, { ...account, instanceId: "2".repeat(32) }, { ...account, issuer: "https://clone.example.test" }])
        expect(await next.client.confirmsAccountDeletion(other)).toBe(false);
      await expect(next.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
      expect(await lockedWork(next, account)).toEqual(stillLocked);
      expect(await lockedWork(next, neighbour)).toEqual(stillLocked);
      await next.quit();
    }
  });

  it("erases only that account's data, after a separate confirmation", async () => {
    const { device, app } = await deletedElsewhere();
    const recovery = app.recovery(account);
    expect(await recovery.reviewErase()).toBe(true);
    await recovery.cancelErase();
    await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    expect(await recovery.reviewErase()).toBe(true);
    expect(await lockedWork(app, account)).toEqual(stillLocked);
    expect(await recovery.eraseLocked()).toBe(true);
    await expectErased(device, app);
    expect(device.entry(account)).toBeUndefined();
    await app.client.finishAccountDeletion(neighbour);
    expect(device.entry(neighbour)).toMatchObject({ status: "active" });
  });

  it("never exports or discards locked edits, the person's own included", async () => {
    const { app } = await deletedElsewhere(undefined, true);
    const recovery = app.recovery(account);
    const share = vi.fn(async (_content: string) => true);
    await recovery.export(share, String);
    expect(share).not.toHaveBeenCalled();
    await recovery.confirmation(true);
    await expect(recovery.discard()).rejects.toThrow("Confirm discarding");
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect((await lockedWork(app, account)).holds).toEqual([ownPage.id, teamPage.id]);
  });

  it.each(["before the marker", "after the marker"] as const)("finishes an erase on the next launch when it stopped %s", async (at) => {
    const { device, app } = await deletedElsewhere();
    await app.quit();
    const files = device.files;
    const directory = await device.directory(account);
    const failing = device.launch(
      at === "before the marker"
        ? { mkdir: (path, excluded) => (path.includes("/tombstones/") ? injected() : files.mkdir(path, excluded)) }
        : { remove: (path) => (path === directory ? injected() : files.remove(path)) },
    );
    expect(await settle(failing)).toBe(false);
    expect(await failing.recovery(account).reviewErase()).toBe(true);
    await expect(failing.recovery(account).eraseLocked()).rejects.toMatchObject({ code: "file-io" });
    await failing.quit();

    const next = device.launch();
    expect(await settle(next)).toBe(true);
    await expectErased(device, next);
    expect(device.entry(account)).toBeUndefined();
  });

  it("keeps the confirmation when the app stops while the account is being ended", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    device.server.session = deletedSession;
    const ending = new Promise<void>((resolve) => {
      app.client.configureAccountRecovery(() => {
        resolve();
        return new Promise(() => {});
      });
    });
    void app.client.checkAccount(account).catch(() => undefined);
    await ending;
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true, recoveryPending: "session_revoked" });
    expect(device.keychain.has(accountKey(account))).toBe(true);
    await app.quit();

    const next = device.launch();
    expect(await settle(next)).toBe(false);
    expect(device.keychain.has(accountKey(account))).toBe(false);
    expect(await next.recovery(account).getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect(await next.client.confirmsAccountDeletion(account)).toBe(true);
    expect(await lockedWork(next, account)).toEqual(stillLocked);
  });

  it("drops the confirmation when the account signs in again", async () => {
    const { device, app } = await deletedElsewhere();
    expect(await app.recovery(account).reviewErase()).toBe(true);
    device.server.session = signedIn;
    const { profile } = app.client.getSnapshot().profiles[0]!;
    expect(await app.client.passwordSignIn(profile, { email, password: "a password", appVersion: "1.0.0", expectedAccount: account })).toMatchObject({
      kind: "signedIn",
      account,
    });
    expect(device.entry(account)).toMatchObject({ status: "active" });
    // The confirmation that was open no longer counts either.
    await expect(app.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
    await expectUnconfirmed(device, app);
    // Ending that session later says nothing about the account.
    device.server.session = revokedSession;
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
    await expectUnconfirmed(device, app);
  });

  it.each<[string, Partial<Record<"session" | "token" | "page", Answer>>]>([
    ["a revoked session without a reason", { session: revokedSession }],
    ["a revoked session with another reason", { session: () => json(401, { error: "session_revoked", reason: "account_disabled" }) }],
    ["an expired session that names the reason", { session: () => json(401, { error: "session_expired", reason: "account_deleted" }) }],
    ["the answer under another status", { session: () => json(403, { error: "session_revoked", reason: "account_deleted" }) }],
    ["the answer in a server error", { session: () => json(503, { error: "session_revoked", reason: "account_deleted" }) }],
    ["a missing account", { session: () => json(404, { error: "not_found", reason: "account_deleted" }) }],
    ["no answer", { session: unanswered }],
    ["a refused refresh without a reason", { session: expiredAccess, token: () => json(400, { error: "invalid_grant", error_reason: "session_revoked" }) }],
    [
      "an unknown refresh token",
      { session: expiredAccess, token: () => json(400, { error: "invalid_grant", error_reason: "unknown_refresh_token", reason: "account_deleted" }) },
    ],
    [
      "a reused refresh token",
      { session: expiredAccess, token: () => json(400, { error: "invalid_grant", error_reason: "refresh_reused", reason: "account_deleted" }) },
    ],
    ["the session answer from the token endpoint", { session: expiredAccess, token: deletedSession }],
    ["another request, while the session check names no reason", { page: deletedSession, session: revokedSession }],
    ["another request, while the session still works", { page: deletedSession, session: signedIn }],
    ["another request, while the session check gets no answer", { page: deletedSession, session: unanswered }],
  ])("is not confirmed by %s", async (_name, answers) => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    Object.assign(device.server, answers);
    await expect(answers.page ? app.client.forAccount(account).request(pagePath) : app.client.checkAccount(account)).rejects.toBeInstanceOf(ConnectionError);
    await expectUnconfirmed(device, app);
  });

  it("ignores an answer to a token that was replaced meanwhile", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    const key = accountKey(account);
    device.server.session = (request) => {
      device.keychain.set(key, { ...device.keychain.get(key)!, accessToken: "rotated-access", refreshToken: "rotated-refresh" });
      return deletedSession(request);
    };
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
    expect(device.entry(account)).toMatchObject({ status: "active" });
    expect(device.keychain.get(key)?.accessToken).toBe("rotated-access");
    await expectUnconfirmed(device, app);
  });

  it("ignores an answer that arrives after a sign-out", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    device.server.session = async (request) => {
      await app.client.signOut(account);
      return deletedSession(request);
    };
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "cancelled" });
    expect(device.entry(account)).toMatchObject({ status: "signed_out" });
    await expectUnconfirmed(device, app);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an active account", { status: "active", deletedElsewhere: true }],
    ["another value", { status: "needs_sign_in", deletedElsewhere: "true" }],
  ])("ignores a stored confirmation with %s", async (_name, change) => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    await app.quit();
    device.keychain.delete(accountKey(account));
    device.editEntry(change);
    const next = device.launch();
    await expectUnconfirmed(device, next);
  });
});

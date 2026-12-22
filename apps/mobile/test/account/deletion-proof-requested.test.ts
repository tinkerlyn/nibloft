import { describe, expect, it } from "vitest";
import type { Credentials } from "../../src/connection/credentials";
import { accountKey, type AccountIdentity } from "../../src/connection/types";
import {
  account,
  type Answer,
  type App,
  deletedSession,
  deletedWithLockedEdit,
  email,
  expectErased,
  injected,
  type Ipad,
  ipad,
  json,
  lockedWork,
  lockTeamEdit,
  neighbour,
  pagePath,
  revokedSession,
  signedIn,
  stillLocked,
  stored,
  unanswered,
} from "./deleted-account-fixture";

const key = accountKey(account);
const marker = (device: Ipad) => device.keychain.get(key)?.deletion;

async function signIn(app: App, expectedAccount: AccountIdentity = account) {
  await app.client.initialize();
  const { profile } = app.client.getSnapshot().profiles[0]!;
  return app.client.passwordSignIn(profile, { email, password: "a password", appVersion: "1.0.0", expectedAccount });
}

/** The old confirmation offers no erase. The cleanup it started is still journaled, and nothing can use the account. */
async function expectDisproved(device: Ipad, app: App) {
  await app.client.initialize();
  expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
  expect(await app.recovery(account).reviewErase()).toBe(false);
  await expect(app.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
  const eraseLocked = () => app.client.confirmsAccountDeletion(account);
  await expect(app.manager.delete(stored(account), { eraseLocked, discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
  expect(await lockedWork(app, account)).toEqual(stillLocked);
  expect(device.entry(account)).toMatchObject({ deletionIntent: "confirmed" });
  const sent = device.requests.length;
  await expect(app.client.checkAccount(account)).rejects.toBeInstanceOf(Error);
  expect(device.requests.slice(sent).filter(({ bearer }) => bearer)).toEqual([]);
}

/** Holds the session check of the next sign-in, with the answer the server gives now, until `release`. */
function holdSignIn(device: Ipad) {
  const others = device.server.session;
  let reached = () => {};
  let release = () => {};
  const asked = new Promise<void>((resolve) => (reached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  let answer: Answer = others;
  device.server.session = async (request) => {
    if (!request.headers?.authorization?.includes("new-access")) return answer(request);
    reached();
    await released;
    return signedIn(request);
  };
  return { asked, release, answerOthers: (next: Answer) => (answer = next) };
}

describe("a deletion requested here, once a sign-in finds the account on the server again", () => {
  it("no longer allows the erase, while the sign-in stays locked and the cleanup stays journaled", async () => {
    const { device, app } = await deletedWithLockedEdit();
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    expect(device.entry(account)).toMatchObject({ status: "signed_out", deletionIntent: "confirmed", deletionDiscardReviewed: true });
    expect(device.keychain.has(key)).toBe(false);
    await expectDisproved(device, app);
    expect(await app.deletion.resume(account)).toBe("recovery");
    await expectDisproved(device, app);
    await app.quit();
    for (let restart = 0; restart < 2; restart++) {
      const next = device.launch();
      await expectDisproved(device, next);
      expect(await next.deletion.resume(account)).toBe("recovery");
      await expect(signIn(next)).rejects.toMatchObject({ code: "locked" });
      await expectDisproved(device, next);
      await next.quit();
    }
    expect(device.keychain.has(key)).toBe(false);
    expect(device.entry(neighbour)).toMatchObject({ status: "active" });
  });

  it("closes an erase confirmation that is already open", async () => {
    const { device, app } = await deletedWithLockedEdit();
    expect(await app.recovery(account).reviewErase()).toBe(true);
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    await expect(app.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
    await expectDisproved(device, app);
  });

  it("also counts when another account was expected", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await expect(signIn(app, neighbour)).rejects.toMatchObject({ code: "identity_mismatch" });
    expect(device.keychain.has(key)).toBe(false);
    await expectDisproved(device, app);
  });

  it("withdraws the consent of an erase that had removed nothing yet", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    const { mkdir } = device.files;
    const failing = device.launch({ mkdir: (path, excluded) => (path.includes("/tombstones/") ? injected() : mkdir(path, excluded)) });
    expect(await failing.recovery(account).reviewErase()).toBe(true);
    await expect(failing.recovery(account).eraseLocked()).rejects.toMatchObject({ code: "file-io" });
    await expect(signIn(failing)).rejects.toMatchObject({ code: "locked" });
    await failing.quit();
    const next = device.launch();
    expect(await next.deletion.resume(account)).toBe("recovery");
    const intent = await next.recovery(account).getIntent();
    expect(intent).toMatchObject({ phase: "choice", locked: true });
    expect(intent?.eraseConsent).toBeUndefined();
    await expectDisproved(device, next);
  });

  it.each([
    ["the server refuses the new session", () => json(503, { error: "unavailable" })],
    ["the new session is revoked", revokedSession],
    ["the new session says the account is deleted", deletedSession],
  ])("still counts when %s", async (_name, answer) => {
    const { device, app } = await deletedWithLockedEdit();
    device.server.session = answer;
    await expect(signIn(app)).rejects.toBeInstanceOf(Error);
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
    expect(await app.recovery(account).reviewErase()).toBe(true);
  });
});

describe("when the disproof can't be saved everywhere", () => {
  it("keeps it in the Keychain while the catalog can't be written, also through the cleanup and a restart", async () => {
    const { device, app } = await deletedWithLockedEdit();
    device.broken.catalog = true;
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    expect(marker(device)).toBe("disproved");
    await expectDisproved(device, app);
    // The cleanup runs again at every launch and return to the app. It retires credentials, but not this record.
    expect(await app.deletion.resume(account)).toBe("recovery");
    expect(marker(device)).toBe("disproved");
    await app.quit();

    const second = device.launch();
    await expectDisproved(device, second);
    expect(await second.deletion.resume(account)).toBe("recovery");
    expect(marker(device)).toBe("disproved");
    await second.quit();

    device.broken.catalog = false;
    const third = device.launch();
    await third.client.initialize();
    expect(await third.client.settleAccountDeletion(account)).toBeUndefined();
    expect(device.keychain.has(key)).toBe(false);
    expect(device.catalogText()).not.toMatch(/access-|refresh-|new-/);
    await expectDisproved(device, third);
    await third.quit();
    await expectDisproved(device, device.launch());
  });

  it("moves it to the catalog in the same run, before the cleanup removes the credential", async () => {
    const { device, app } = await deletedWithLockedEdit();
    device.broken.catalog = true;
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    device.broken.catalog = false;
    expect(await app.deletion.resume(account)).toBe("recovery");
    expect(device.keychain.has(key)).toBe(false);
    await app.quit();
    await expectDisproved(device, device.launch());
  });

  it("needs only the catalog when the Keychain can't be written", async () => {
    const { device, app } = await deletedWithLockedEdit();
    Object.assign(device.broken, { keychain: true, retire: true });
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    await expectDisproved(device, app);
    await app.quit();
    await expectDisproved(device, device.launch());
  });

  it("holds for the rest of the run when neither can be written", async () => {
    const { device, app } = await deletedWithLockedEdit();
    Object.assign(device.broken, { catalog: true, keychain: true });
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    await expectDisproved(device, app);
    // The next catalog write that works takes it along.
    Object.assign(device.broken, { catalog: false, keychain: false });
    expect(await app.client.settleAccountDeletion(account)).toBeUndefined();
    await app.quit();
    await expectDisproved(device, device.launch());
  });

  it.each([false, true])("holds after a crash between the confirmation and the sign-out, with an unwritable catalog: %s", async (catalog) => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    await app.quit();
    device.editEntry({ status: "active", deletionIntent: "confirmed", deletionDiscardReviewed: true });
    const crashed = device.launch();
    await crashed.client.initialize();
    device.broken.catalog = catalog;
    await expect(signIn(crashed)).rejects.toMatchObject({ code: "locked" });
    await crashed.quit();
    device.broken.catalog = false;
    const next = device.launch();
    expect(await next.deletion.resume(account)).toBe("recovery");
    expect(device.entry(account)).toMatchObject({ status: "signed_out", deletionIntent: "confirmed" });
    await expectDisproved(device, next);
    expect(device.keychain.has(key)).toBe(false);
    await next.quit();
    await expectDisproved(device, device.launch());
  });
});

describe("the cleanup of a disproved deletion", () => {
  it.each([false, true])("finishes without locked work and lets the account sign in again, with an unwritable catalog first: %s", async (catalog) => {
    const device = await ipad();
    const app = device.launch();
    await app.open(account);
    await lockTeamEdit(app, neighbour);
    await app.quit();
    const directory = await device.directory(account);
    const failing = device.launch({ remove: (path) => (path === directory ? injected() : device.files.remove(path)) });
    await expect(failing.deleteAccount()).rejects.toMatchObject({ code: "file-io" });
    device.broken.catalog = catalog;
    await expect(signIn(failing)).rejects.toMatchObject({ code: "locked" });
    expect(marker(device)).toBe(catalog ? "disproved" : undefined);
    await failing.quit();

    const next = device.launch();
    if (catalog) {
      await expect(next.deletion.resume(account)).rejects.toThrow("Injected storage failure");
      device.broken.catalog = false;
    }
    expect(await next.deletion.resume(account)).toBe("deleted");
    await expectErased(device, next);
    expect(device.entry(account)).toBeUndefined();
    expect(device.keychain.has(key)).toBe(false);
    expect(await signIn(next)).toMatchObject({ kind: "signedIn" });
    await next.client.checkAccount(account);
  });

  it("finishes an erase that had already begun to remove the data", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await app.quit();
    const directory = await device.directory(account);
    const failing = device.launch({ remove: (path) => (path === directory ? injected() : device.files.remove(path)) });
    expect(await failing.recovery(account).reviewErase()).toBe(true);
    await expect(failing.recovery(account).eraseLocked()).rejects.toMatchObject({ code: "file-io" });
    expect(await device.tombstones()).toHaveLength(1);
    await expect(signIn(failing)).rejects.toMatchObject({ code: "locked" });
    await failing.quit();
    const next = device.launch();
    expect(await next.deletion.resume(account)).toBe("deleted");
    await expectErased(device, next);
    expect(await signIn(next)).toMatchObject({ kind: "signedIn" });
  });

  it("still refuses to finish over a credential that is not the disproof", async () => {
    const { device, app } = await deletedWithLockedEdit();
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    device.keychain.set(key, { accessToken: "a", refreshToken: "r", tokenUrl: account.issuer + "/api/oauth/token" } as Credentials);
    await expect(app.client.finishAccountDeletion(account)).rejects.toMatchObject({ code: "storage" });
    expect(device.entry(account)).toMatchObject({ deletionIntent: "confirmed" });
  });
});

describe("a sign-in the server answered before the deletion", () => {
  it("does not cancel a deletion requested here since", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    await app.client.initialize();
    const held = holdSignIn(device);
    const late = signIn(app).then(
      () => "signed in",
      (error: unknown) => error,
    );
    await held.asked;
    expect(await app.deleteAccount()).toBe("recovery");
    held.release();
    expect(await late).toMatchObject({ code: "locked" });
    expect(device.keychain.has(key)).toBe(false);
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
    expect(await app.recovery(account).reviewErase()).toBe(true);
    // One that asks after the deletion does.
    await expect(signIn(app)).rejects.toMatchObject({ code: "locked" });
    await expectDisproved(device, app);
  });

  it("does not cancel a deletion on another device that the server confirmed since", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    await app.client.initialize();
    const held = holdSignIn(device);
    const late = signIn(app).then(
      () => "signed in",
      (error: unknown) => error,
    );
    await held.asked;
    held.answerOthers(deletedSession);
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
    held.release();
    expect(await late).toMatchObject({ code: "session_revoked" });
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
    expect(device.keychain.has(key)).toBe(false);
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
    device.server.session = signedIn;
    expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
    expect(device.entry(account)?.deletedElsewhere).toBeUndefined();
  });

  it("still ends an older confirmation that was only saved again since", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    device.server.session = deletedSession;
    device.broken.catalog = true;
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
    device.broken.catalog = false;
    const held = holdSignIn(device);
    const signingIn = signIn(app);
    await held.asked;
    await app.client.settleAccountDeletion(account);
    expect(device.entry(account)).toMatchObject({ deletedElsewhere: true });
    held.release();
    expect(await signingIn).toMatchObject({ kind: "signedIn" });
    expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
  });

  it("is not refused by a report since that nothing has confirmed", async () => {
    const device = await ipad();
    const app = device.launch();
    await lockTeamEdit(app, account);
    await app.client.initialize();
    const held = holdSignIn(device);
    const signingIn = signIn(app);
    await held.asked;
    device.server.page = deletedSession;
    held.answerOthers(unanswered);
    await expect(app.client.forAccount(account).request(pagePath)).rejects.toMatchObject({ code: "session_revoked" });
    held.release();
    expect(await signingIn).toMatchObject({ kind: "signedIn" });
    expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
  });
});

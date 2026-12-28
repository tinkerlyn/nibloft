import { describe, expect, it, vi } from "vitest";
import type { Credentials } from "../../src/connection/credentials";
import { accountKey, type AccountIdentity } from "../../src/connection/types";
import {
  account,
  type App,
  deletedElsewhere,
  deletedSession,
  email,
  expectUnconfirmed,
  injected,
  type Ipad,
  ipad,
  json,
  lockedWork,
  lockTeamEdit,
  neighbour,
  revokedSession,
  settle,
  signedIn,
  stillLocked,
  stored,
} from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const key = accountKey(account);
const marker = (device: Ipad) => device.keychain.get(key)?.deletion;

async function signIn(app: App, expectedAccount: AccountIdentity | undefined = account, signal?: AbortSignal) {
  const { profile } = app.client.getSnapshot().profiles[0]!;
  return app.client.passwordSignIn(profile, { email, password: "a password", appVersion: "1.0.0", expectedAccount }, signal);
}

/** Runs once the sign-in reaches the Keychain, which is after its first catalog write. The write fails if this throws. */
function atCredentialWrite(device: Ipad, reached: () => void) {
  const set = device.keychain.set.bind(device.keychain);
  return vi.spyOn(device.keychain, "set").mockImplementation((entry, credentials) => {
    if (credentials.accessToken === "new-access" && !credentials.deletion) reached();
    return set(entry, credentials);
  });
}
const refuse = () => {
  throw new Error("Injected storage failure");
};

/** The proof is in the catalog, and the server has been restored from a backup that has the account. */
async function restoredServer() {
  const { device, app } = await deletedElsewhere();
  expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
  device.server.session = signedIn;
  return { device, app };
}

/** The proof is only in the Keychain, because the catalog could not be written when the server gave it. */
async function restoredServerWithMarker() {
  const device = await ipad();
  const app = device.launch();
  await lockTeamEdit(app, account);
  await lockTeamEdit(app, neighbour);
  device.server.session = deletedSession;
  device.broken.catalog = true;
  await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
  expect(device.entry(account)).toMatchObject({ status: "active" });
  expect(marker(device)).toBe("confirmed");
  device.broken.catalog = false;
  device.server.session = signedIn;
  return { device, app };
}

/** The proof is in both, because the credential could not be removed. */
async function restoredServerWithBoth() {
  const device = await ipad();
  const app = device.launch();
  await lockTeamEdit(app, account);
  await lockTeamEdit(app, neighbour);
  device.server.session = deletedSession;
  device.broken.retire = true;
  await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
  expect(device.entry(account)).toMatchObject({ deletedElsewhere: true });
  expect(marker(device)).toBe("confirmed");
  device.broken.retire = false;
  device.server.session = signedIn;
  return { device, app };
}
const proofs: [string, () => Promise<{ device: Ipad; app: App }>][] = [
  ["in the catalog", restoredServer],
  ["in the Keychain", restoredServerWithMarker],
  ["in both", restoredServerWithBoth],
];

/** The proof is gone from this run, and stays gone after restarts, whether or not storage works again. */
async function expectNoProof(device: Ipad, app: App) {
  const offered = async (current: App) => {
    await current.client.initialize();
    await current.client.settleAccountDeletion(account);
    expect(await current.client.confirmsAccountDeletion(account)).toBe(false);
    expect(await current.recovery(account).reviewErase()).toBe(false);
    expect(current.client.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === key)?.deletedElsewhere).toBeUndefined();
    expect(await lockedWork(current, account)).toEqual(stillLocked);
  };
  await offered(app);
  await app.quit();
  const second = device.launch();
  const started = await second.client.initialize().then(
    () => true,
    () => false,
  );
  // With an unfinished sign-in on a disk that is still full, the app does not start, and offers nothing.
  if (started) await offered(second);
  else await expect(second.client.confirmsAccountDeletion(account)).rejects.toThrow("Injected storage failure");
  await second.quit();
  Object.assign(device.broken, { catalog: false, keychain: false, retire: false });
  vi.restoreAllMocks();
  const third = device.launch();
  await offered(third);
  await expectUnconfirmed(device, third);
  expect(marker(device)).toBeUndefined();
  expect(device.entry(neighbour)).toMatchObject({ status: "active" });
  expect(device.keychain.has(accountKey(neighbour))).toBe(true);
  expect(await lockedWork(third, neighbour)).toEqual(stillLocked);
  return third;
}

describe.each(proofs)("a sign-in that finds the account again, with the old proof %s", (_name, prepare) => {
  it.each<[string, (device: Ipad, app: App) => Promise<unknown>]>([
    ["signs out", (_device, app) => app.client.signOut(account)],
    [
      "is revoked",
      async (device, app) => {
        device.server.session = revokedSession;
        await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
      },
    ],
  ])("voids it with the first save, when no later save works and the session %s", async (_end, end) => {
    const { device, app } = await prepare();
    atCredentialWrite(device, () => (device.broken.catalog = true));
    expect(await signIn(app)).toMatchObject({ kind: "signedIn" });
    await end(device, app);
    expect(device.keychain.has(key)).toBe(false);
    await expectNoProof(device, app);
  });

  it.each([
    ["the rollback is saved", {}],
    ["the rollback can't be saved, as after a crash", { catalog: true }],
    ["the Keychain can't remove anything either", { catalog: true, retire: true }],
  ])("voids it when the new credential can't be stored and %s", async (_fault, fault) => {
    const { device, app } = await prepare();
    atCredentialWrite(device, () => {
      Object.assign(device.broken, fault);
      refuse();
    });
    await expect(signIn(app)).rejects.toThrow("Injected storage failure");
    await expectNoProof(device, app);
  });

  it.each([false, true])("voids it when the first save fails, with a sign-out before the restart: %s", async (signOut) => {
    const { device, app } = await prepare();
    device.broken.catalog = true;
    await expect(signIn(app)).rejects.toThrow("Injected storage failure");
    if (signOut) await app.client.signOut(account);
    expect(marker(device)).toBe("disproved");
    const sent = device.requests.length;
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: signOut ? "signed_out" : "needs_sign_in" });
    expect(await app.client.settleAccountDeletion(account)).toBeGreaterThan(0);
    // Whatever the server says about the abandoned session now, it is not asked.
    device.server.session = deletedSession;
    const last = await expectNoProof(device, app);
    expect(device.requests.slice(sent).filter(({ path }) => path.endsWith("/sessions/current"))).toEqual([]);
    expect(device.keychain.has(key)).toBe(false);
    expect(device.catalogText()).not.toMatch(/access-|refresh-|new-/);
    device.server.session = signedIn;
    expect(await signIn(last)).toMatchObject({ kind: "signedIn" });
    await last.client.checkAccount(account);
  });

  it("records it in the same run once the catalog can be written again", async () => {
    const { device, app } = await prepare();
    device.broken.catalog = true;
    await expect(signIn(app)).rejects.toThrow("Injected storage failure");
    device.broken.catalog = false;
    device.advance(10 * 60_000);
    expect(await app.client.settleAccountDeletion(account)).toBeUndefined();
    expect(device.entry(account)?.deletedElsewhere).toBeUndefined();
    expect(device.keychain.has(key)).toBe(false);
    await expectNoProof(device, app);
  });

  it("voids it when the person cancels after the server answered", async () => {
    const { device, app } = await prepare();
    const cancel = new AbortController();
    let answered = false;
    device.server.session = (request) => {
      answered = true;
      return signedIn(request);
    };
    const get = device.keychain.get.bind(device.keychain);
    vi.spyOn(device.keychain, "get").mockImplementation((entry) => {
      if (answered && entry === key) cancel.abort();
      return get(entry);
    });
    await expect(signIn(app, account, cancel.signal)).rejects.toMatchObject({ code: "cancelled" });
    await expectNoProof(device, app);
  });

  it("voids it when another account was expected, and only for the account the server named", async () => {
    const { device, app } = await prepare();
    await expect(signIn(app, neighbour)).rejects.toMatchObject({ code: "identity_mismatch" });
    await expectNoProof(device, app);
  });

  it("takes a new proof after the sign-in, even if only the Keychain could keep it", async () => {
    const { device, app } = await prepare();
    atCredentialWrite(device, () => (device.broken.catalog = true));
    await signIn(app);
    device.server.session = deletedSession;
    await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "session_revoked" });
    expect(marker(device)).toBe("confirmed");
    await app.quit();
    device.broken.catalog = false;
    const next = device.launch();
    expect(await settle(next)).toBe(false);
    expect(await next.client.confirmsAccountDeletion(account)).toBe(true);
    await expect(next.recovery(account).eraseLocked()).rejects.toThrow("Review erasing");
    expect(await lockedWork(next, account)).toEqual(stillLocked);
  });
});

it("voids it even when the Keychain can't be read", async () => {
  const { device, app } = await restoredServer();
  const get = device.keychain.get.bind(device.keychain);
  vi.spyOn(device.keychain, "get").mockImplementation((entry) => (entry === key ? refuse() : get(entry)));
  await expect(signIn(app)).rejects.toThrow("Injected storage failure");
  vi.restoreAllMocks();
  await expectNoProof(device, app);
});

it("withdraws the consent of an erase that was interrupted before anything was removed", async () => {
  const { device, app } = await deletedElsewhere();
  await app.quit();
  const { mkdir } = device.files;
  const failing = device.launch({ mkdir: (path, excluded) => (path.includes("/tombstones/") ? injected() : mkdir(path, excluded)) });
  expect(await settle(failing)).toBe(false);
  expect(await failing.recovery(account).reviewErase()).toBe(true);
  await expect(failing.recovery(account).eraseLocked()).rejects.toMatchObject({ code: "file-io" });
  expect(await failing.recovery(account).getIntent()).toMatchObject({ phase: "erase", eraseConsent: stored(account) });
  device.server.session = signedIn;
  atCredentialWrite(device, () => (device.broken.catalog = true));
  await signIn(failing);
  await failing.client.signOut(account).catch(() => undefined);
  await failing.quit();
  device.broken.catalog = false;
  const next = device.launch();
  await expectUnconfirmed(device, next);
  expect(await next.recovery(account).getIntent()).toMatchObject({ phase: "choice", locked: true });
  expect((await next.recovery(account).getIntent())?.eraseConsent).toBeUndefined();
});

it("leaves another account's proof alone", async () => {
  const { device, app } = await restoredServer();
  device.server.session = deletedSession;
  await expect(app.client.checkAccount(neighbour)).rejects.toMatchObject({ code: "session_revoked" });
  expect(await app.client.confirmsAccountDeletion(neighbour)).toBe(true);
  device.server.session = signedIn;
  await signIn(app);
  await app.client.signOut(account);
  expect(device.entry(neighbour)).toMatchObject({ deletedElsewhere: true });
  await app.quit();
  const next = device.launch();
  expect(await next.client.confirmsAccountDeletion(neighbour)).toBe(true);
  expect(await next.client.confirmsAccountDeletion(account)).toBe(false);
});

it.each([
  ["the server refuses the new session", () => json(503, { error: "unavailable" })],
  ["the new session is revoked", revokedSession],
])("keeps the proof when %s, since that says nothing about the account", async (_name, answer) => {
  const { device, app } = await restoredServer();
  device.server.session = answer;
  await expect(signIn(app)).rejects.toBeInstanceOf(Error);
  expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
  expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
});

it("ignores a stored void on an active account", async () => {
  const device = await ipad();
  const app = device.launch();
  await lockTeamEdit(app, account);
  await app.quit();
  device.editEntry({ status: "active", deletionDisproved: true });
  device.keychain.set(key, { ...(device.keychain.get(key) as Credentials), deletion: "confirmed" });
  const next = device.launch();
  expect(await settle(next)).toBe(false);
  expect(await next.client.confirmsAccountDeletion(account)).toBe(true);
});

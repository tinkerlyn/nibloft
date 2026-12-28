import { beforeEach, describe, expect, test, vi, type TestAPI } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { accountKey, type AccountIdentity } from "../../src/connection/types";
import {
  account,
  type Answer,
  type App,
  deletedSession,
  email,
  expectErased,
  expectUnconfirmed,
  expiredAccess,
  type Ipad,
  ipad,
  json,
  lockedWork,
  lockTeamEdit,
  neighbour,
  pagePath,
  revokedSession,
  settle,
  signedIn,
  sources,
  stillLocked,
  unanswered,
} from "./deleted-account-fixture";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const key = accountKey(account);
const confirmed = sources.slice(0, 2);
const checkPath = "/api/mobile/v1/sessions/current";
const marker = (device: Ipad) => device.keychain.get(key)?.deletion;
const connected = (app: App, identity: AccountIdentity = account) =>
  app.client.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity));

interface SignedIn {
  device: Ipad;
  app: App;
}
const it = test as TestAPI<SignedIn>;

async function signedInWithLockedEdit(): Promise<SignedIn> {
  const device = await ipad();
  device.server.delete = vi.fn(device.server.delete);
  const app = device.launch();
  await lockTeamEdit(app, account);
  await lockTeamEdit(app, neighbour);
  return { device, app };
}

// Each test gets its own iPad. Writing two accounts durably is slow on a busy disk, so it isn't part of the test's own time.
beforeEach<SignedIn>(async (context) => {
  Object.assign(context, await signedInWithLockedEdit());
});

/** The account's access is over: it sends nothing, refreshes nothing and offers nothing to open. */
async function expectNoAccess(device: Ipad, app: App) {
  await app.client.initialize();
  expect(connected(app)).toMatchObject({ state: "needs_sign_in" });
  const sent = device.requests.length;
  await expect(app.client.forAccount(account).request(pagePath)).rejects.toMatchObject({ code: "needs_sign_in" });
  await expect(app.client.checkAccount(account)).rejects.toMatchObject({ code: "needs_sign_in" });
  expect(device.requests.slice(sent).filter(({ path, bearer }) => path !== checkPath && bearer?.includes(account.userId))).toEqual([]);
  expect(device.requests.slice(sent).filter(({ path }) => path === "/api/oauth/token")).toEqual([]);
}

/** The person can erase the locked work after the separate confirmation, and no deletion was sent from here. */
async function eraseAfterReview(device: Ipad, app: App) {
  const recovery = app.recovery(account);
  expect(await lockedWork(app, account)).toEqual(stillLocked);
  await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
  expect(await recovery.reviewErase()).toBe(true);
  expect(await recovery.eraseLocked()).toBe(true);
  await expectErased(device, app);
  expect(device.entry(account)).toBeUndefined();
  expect(device.keychain.has(key)).toBe(false);
  expect(device.server.delete).not.toHaveBeenCalled();
}

describe("a confirmed deletion that the catalog can't record", () => {
  it.for(confirmed)("survives failed saves and restarts after %s", async ([_name, hear], { device, app }) => {
    device.broken.catalog = true;
    await expect(hear(device, app)).rejects.toMatchObject({ code: "session_revoked", details: { endedBecause: "account_deleted" } });
    expect(device.entry(account)).toMatchObject({ status: "active" });
    expect(marker(device)).toBe("confirmed");
    await expectNoAccess(device, app);
    await app.quit();

    // The catalog on disk still lists the account as signed in, and it still can't be written.
    const second = device.launch();
    await expectNoAccess(device, second);
    await expect(settle(second)).rejects.toThrow("Injected storage failure");
    await expectNoAccess(device, second);
    expect(marker(device)).toBe("confirmed");
    expect(await second.client.confirmsAccountDeletion(neighbour)).toBe(false);
    expect(connected(second, neighbour)?.state).not.toBe("needs_sign_in");
    await second.quit();

    device.broken.catalog = false;
    const third = device.launch();
    expect(await settle(third)).toBe(false);
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
    expect(device.keychain.has(key)).toBe(false);
    expect(connected(third)?.deletionUnsettled).toBeUndefined();
    await expectNoAccess(device, third);
    await eraseAfterReview(device, third);
  });

  it("refuses the credential while the account is still being ended", async ({ device, app }) => {
    let ended!: () => void;
    const ending = new Promise<void>((reached) =>
      app.client.configureAccountRecovery(() => {
        reached();
        return new Promise((resolve) => (ended = resolve));
      }),
    );
    const heard = confirmed[0]![1](device, app).catch((error: unknown) => error);
    await ending;
    device.server.page = () => json(200, {});
    const sent = device.requests.length;
    await expect(app.client.forAccount(account).request(pagePath)).rejects.toMatchObject({ code: "needs_sign_in" });
    expect(device.requests.slice(sent)).toEqual([]);
    ended();
    expect(await heard).toMatchObject({ code: "session_revoked" });
  });

  it("is recorded by a later try in the same run, without asking the server again", async ({ device, app }) => {
    device.broken.catalog = true;
    await expect(confirmed[0]![1](device, app)).rejects.toBeInstanceOf(ConnectionError);
    expect(connected(app)?.deletionUnsettled).toBe(true);
    const sent = device.requests.length;
    expect(await app.client.settleAccountDeletion(account)).toBeGreaterThan(0);
    expect(marker(device)).toBe("confirmed");
    device.broken.catalog = false;
    expect(await app.client.settleAccountDeletion(account)).toBeUndefined();
    expect(device.requests.slice(sent)).toEqual([]);
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
    expect(device.keychain.has(key)).toBe(false);
  });

  it("keeps the proof in the Keychain only, and removes the credential after an interruption in between", async ({ device, app }) => {
    device.broken.retire = true;
    await expect(confirmed[0]![1](device, app)).rejects.toBeInstanceOf(ConnectionError);
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
    expect(device.catalogText()).not.toMatch(/access-|refresh-/);
    await app.quit();
    device.broken.retire = false;
    const next = device.launch();
    expect(await settle(next)).toBe(false);
    expect(device.keychain.has(key)).toBe(false);
    await eraseAfterReview(device, next);
  });

  it("is kept when the person signs out before it could be recorded", async ({ device, app }) => {
    device.broken.catalog = true;
    await expect(confirmed[0]![1](device, app)).rejects.toBeInstanceOf(ConnectionError);
    await app.client.signOut(account);
    expect(marker(device)).toBe("confirmed");
    await app.quit();
    device.broken.catalog = false;
    const next = device.launch();
    expect(await settle(next)).toBe(false);
    await eraseAfterReview(device, next);
  });

  it("is lost, with the access and nothing erased, when the Keychain can't be written either", async ({ device, app }) => {
    device.broken.catalog = true;
    device.broken.keychain = true;
    await expect(confirmed[0]![1](device, app)).rejects.toBeInstanceOf(ConnectionError);
    expect(device.keychain.has(key)).toBe(false);
    await expectNoAccess(device, app);
    await app.quit();
    Object.assign(device.broken, { catalog: false, keychain: false });
    const next = device.launch();
    await expectNoAccess(device, next);
    await expectUnconfirmed(device, next);
  });
});

describe("another route's report of a deletion", () => {
  const inconclusive: [string, Answer][] = [
    ["a timeout", unanswered],
    ["a rate limit", () => ({ ...json(429, { error: "rate_limited" }), headers: { "retry-after": "120" } })],
    ["a server error", () => json(500, { error: "server_error" })],
    ["an unavailable server", () => json(503, { error: "unavailable" })],
    ["an answer that says nothing about the session", () => json(404, { error: "not_found", reason: "account_deleted" })],
    ["an answer about someone else", () => json(200, { user: { id: neighbour.userId, name: "Other", email }, session: { id: "device" } })],
    ["an answer that isn't the server's", () => ({ status: 200, headers: {}, body: "<html>Sign in to the network</html>" })],
  ];

  /** The report arrives, and the session check that follows is held until `answer` is called. */
  async function reported({ device, app }: SignedIn) {
    let answer!: (answer: Answer) => void;
    const held = new Promise<Answer>((resolve) => (answer = resolve));
    const check = vi.fn<Answer>(async (request) => (await held)(request));
    device.server.page = deletedSession;
    device.server.session = check;
    await expect(app.client.forAccount(account).request(pagePath)).rejects.toMatchObject({ code: "session_revoked" });
    return { device, app, answer, check };
  }

  it("ends the access before the check answers, and confirms nothing yet", async (context) => {
    const { device, app, answer, check } = await reported(context);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    expect(marker(device)).toBe("reported");
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in" });
    expect(device.entry(account)?.deletedElsewhere).toBeUndefined();
    await expectNoAccess(device, app);
    expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
    expect(await app.recovery(account).reviewErase()).toBe(false);
    answer(deletedSession);
    expect(await app.client.settleAccountDeletion(account)).toBeUndefined();
    expect(await settle(app)).toBe(false);
    await eraseAfterReview(device, app);
  });

  describe.each([false, true])("with a restart in between: %s", (restart) => {
    it.for(inconclusive)("stays open after %s, and is confirmed by a later check", async ([_name, reply], context) => {
      const { device, app, answer } = await reported(context);
      answer(reply);
      expect(await app.client.settleAccountDeletion(account)).toBeGreaterThan(0);
      expect(marker(device)).toBe("reported");
      await expectUnconfirmed(device, app);
      let current = app;
      if (restart) {
        await app.quit();
        device.server.session = reply;
        current = device.launch();
        await expectNoAccess(device, current);
        await expectUnconfirmed(device, current);
        expect(marker(device)).toBe("reported");
      }
      device.server.session = deletedSession;
      device.advance(10 * 60_000);
      expect(await settle(current)).toBe(false);
      expect(device.entry(account)).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
      expect(device.keychain.has(key)).toBe(false);
      await eraseAfterReview(device, current);
    });
  });

  it("waits as long as the server asks before it checks again", async (context) => {
    const { device, app, answer } = await reported(context);
    answer(inconclusive[1]![1]);
    expect(await app.client.settleAccountDeletion(account)).toBeGreaterThanOrEqual(120_000);
    device.server.session = deletedSession;
    const sent = device.requests.length;
    device.advance(119_000);
    expect(await app.client.settleAccountDeletion(account)).toBe(1_000);
    expect(device.requests.slice(sent)).toEqual([]);
    device.advance(1_000);
    expect(await app.client.settleAccountDeletion(account)).toBeUndefined();
    expect(await app.client.confirmsAccountDeletion(account)).toBe(true);
  });

  it("ends the access of a restarted app whose catalog still lists the account as signed in", async ({ device, app }) => {
    device.server.page = deletedSession;
    device.server.session = unanswered;
    device.broken.catalog = true;
    await expect(app.client.forAccount(account).request(pagePath)).rejects.toBeInstanceOf(ConnectionError);
    await app.client.settleAccountDeletion(account);
    expect(device.entry(account)).toMatchObject({ status: "active" });
    expect(marker(device)).toBe("reported");
    await app.quit();
    device.broken.catalog = false;
    const next = device.launch();
    await expectNoAccess(device, next);
    await expectUnconfirmed(device, next);
    expect(device.entry(account)).toMatchObject({ status: "needs_sign_in" });
  });

  it.for<[string, Answer]>([
    ["the session still works", signedIn],
    ["the session was only revoked", revokedSession],
    ["the session expired", () => json(401, { error: "session_expired" })],
    ["the access token expired", expiredAccess],
  ])("is dropped with the credential, which is never refreshed, when %s", async ([_name, reply], context) => {
    const { device, app, answer } = await reported(context);
    answer(reply);
    expect(await app.client.settleAccountDeletion(account)).toBeUndefined();
    expect(device.keychain.has(key)).toBe(false);
    expect(connected(app)?.deletionUnsettled).toBeUndefined();
    expect(device.requests.filter(({ path }) => path === "/api/oauth/token")).toEqual([]);
    await expectNoAccess(device, app);
    await expectUnconfirmed(device, app);
  });

  it("can't undo a new sign-in, or end it, with a late answer to the old session", async (context) => {
    const { device, app, answer, check } = await reported(context);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    device.server.session = signedIn;
    const { profile } = app.client.getSnapshot().profiles[0]!;
    expect(await app.client.passwordSignIn(profile, { email, password: "a password", appVersion: "1.0.0", expectedAccount: account })).toMatchObject({
      kind: "signedIn",
    });
    const late = app.client.settleAccountDeletion(account);
    answer(deletedSession);
    expect(await late).toBeUndefined();
    expect(device.entry(account)).toMatchObject({ status: "active" });
    expect(device.entry(account)?.deletedElsewhere).toBeUndefined();
    expect(device.keychain.get(key)).toMatchObject({ accessToken: "new-access" });
    expect(marker(device)).toBeUndefined();
    expect(check.mock.calls.map(([request]) => request.headers.authorization)).toEqual(["Bearer access-" + account.userId]);
    await app.client.checkAccount(account);
  });

  it("is given up by a sign-out, and a late answer changes nothing", async (context) => {
    const { device, app, answer, check } = await reported(context);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    await app.client.signOut(account);
    expect(device.keychain.has(key)).toBe(false);
    const late = app.client.settleAccountDeletion(account);
    answer(deletedSession);
    expect(await late).toBeUndefined();
    expect(device.entry(account)).toMatchObject({ status: "signed_out" });
    await expectUnconfirmed(device, app);
  });
});

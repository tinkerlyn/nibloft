import { removeTestTempDir } from "../../../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { FakeAuthenticator } from "../../../../../server/test/fixtures/fake-authenticator.ts";
import { startFakeOidc } from "../../../../../server/test/oidc-fake.ts";
import { AccountDeletion, deletionPath, matchesEmail } from "../flow";
import { withStepUp } from "../../../security/stepUp";
import { AccountRecovery } from "../../recovery/flow";
import { decodeCatalog } from "../../../connection/catalog";
import { ConnectionClient } from "../../../connection/client";
import { apiError, ConnectionError } from "../../../connection/errors";
import { accountKey } from "../../../connection/types";
import { recoveryUpdate } from "../../../document/edit/access";
import { appendDocumentUpdate } from "../../../storage";
import { putSearchPage } from "../../../../test/storage/search-pages";
import { accountLayout } from "../../../storage/layout";
import { ReplicaManager } from "../../../storage/manager";
import { pendingSyncWork } from "../../../sync/outbox";
import { currentSession } from "../../../../test/connection/real-server.mjs";
import { catalog, page, space } from "../../../../test/downloads/fixtures";
import { nodeFiles, nodeSql } from "../../../../test/storage/node-driver";
import { deletionServer } from "./server-fixture.mjs";

const redirect = "https://nibloft.com/ipad/callback";
const stepBrowserPath = deletionPath + "/step-up/browser";
const crypto = {
  randomToken: () => randomBytes(32).toString("base64url"),
  pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
};

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function fixture() {
  const server = await deletionServer();
  cleanup.push(() => server.close());
  const root = await mkdtemp(join(tmpdir(), "nibloft-delete-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const manager = new ReplicaManager(nodeSql, files);
  manager.registerUnsentWork(pendingSyncWork);
  const catalogFile = join(root, "connection.json");
  const credentials = new Map();
  const events = [];
  const recoveryReasons = [];
  let transportFault;
  let afterCatalogSave;
  let retireFault;
  let now = Date.now();
  const loadCatalog = async () => {
    try {
      return JSON.parse(await readFile(catalogFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return { profiles: [], accounts: [] };
    }
  };

  function runtime() {
    const client = new ConnectionClient({
      vault: {
        loadCatalog: async () => decodeCatalog(JSON.stringify(await loadCatalog())),
        saveCatalog: async (value) => {
          await writeFile(catalogFile, JSON.stringify(value));
          if (value.accounts.some((entry) => entry.deletionIntent === "pending")) events.push("journal");
          afterCatalogSave?.(value);
        },
        read: async (key) => structuredClone(credentials.get(key) ?? null),
        write: async (key, value) => credentials.set(key, structuredClone(value)),
        remove: async (key) => {
          retireFault?.();
          credentials.delete(key);
        },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
      },
      transport: async (request) => {
        if (!request.url.startsWith(server.issuer + "/")) throw new Error("Off-fixture request");
        const send = () => server.transport(request);
        if (request.method === "DELETE" && request.url.endsWith(deletionPath)) {
          events.push("delete");
          if (transportFault) return transportFault(request, send);
        }
        if (transportFault && request.url.endsWith(currentSession)) return transportFault(request, send);
        return send();
      },
      crypto,
      clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "test" }),
    });
    client.configureAccountRecovery(async (identity, reason) => {
      recoveryReasons.push(reason);
      return recovery(identity).begin(reason);
    });
    const flow = new AccountDeletion(
      client,
      async (identity, reason) => {
        const flow = recovery(identity);
        await flow.begin(reason);
        const finished = await flow.finish();
        if (finished) events.push("purge");
        return finished;
      },
      () => now,
    );
    return { client, flow };
  }

  function storeIdentity(identity) {
    return { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
  }

  function recovery(identity) {
    const path = join(root, String(identity.userId) + ".recovery");
    return new AccountRecovery(manager, storeIdentity(identity), {
      load: async () => ((await files.exists(path)) ? JSON.parse(await files.readText(path)) : null),
      save: async (intent) => writeFile(path, JSON.stringify(intent)),
      remove: async () => files.remove(path),
    });
  }

  async function seed(identity, withUnsent = true) {
    const replica = await manager.open(storeIdentity(identity));
    cleanup.push(() => replica.close());
    const key = await files.sha256(accountKey(identity));
    const layout = accountLayout(join(root, "accounts", key));
    const downloaded = join(layout.caches, "sample-download");
    await files.writeText(downloaded, "downloaded bytes");
    await replica.write(function* (tx) {
      yield* putSearchPage(tx, "page", "Page", "offline searchable words");
      if (!withUnsent) return;
      yield* tx.run(
        { table: "sync_outbox" },
        "INSERT INTO sync_outbox(id, command, effect, generation, session, state) VALUES (?, ?, '{}', 'generation', 'session', 'queued')",
        [randomUUID(), JSON.stringify({ type: "queued sample" })],
      );
      yield* tx.run(
        { table: "sync_outbox" },
        "INSERT INTO sync_outbox(id, command, effect, generation, session, state, reason) VALUES (?, ?, '{}', 'generation', 'session', 'not_sent', 'permission')",
        [randomUUID(), JSON.stringify({ type: "held sample" })],
      );
    });
    return { directory: layout.directory, downloaded, replica };
  }

  async function browserSignIn(user, browser = new Map()) {
    const login = await server.send("/api/auth/login", { browser, body: { email: user.email, password: user.password } });
    expect(login.status, JSON.stringify(login.data)).toBe(200);
    return browser;
  }

  async function signIn(client, user, signInBrowser = browserSignIn) {
    const profile = await client.connectServer(server.issuer);
    const authorization = await client.beginAuthorization(profile, { redirectUri: redirect });
    const browser = user ? await signInBrowser(user) : new Map([server.cookie.split(/=(.*)/s)]);
    return await client.completeAuthorization(
      authorization.handle,
      await server.approve(authorization.authorizeUrl, Array.from(browser, ([key, value]) => key + "=" + value).join("; ")),
    );
  }

  function browserAuth(user, mode, request, signal, signInBrowser = browserSignIn) {
    const started = performance.now();
    let elapsed = () => performance.now();
    return withStepUp(
      {
        actionClass: "account-deletion",
        force: true,
        request,
        issuer: server.issuer,
        redirect,
        crypto,
        elapsed: () => elapsed(),
        withBrowser: (_signal, work) =>
          work({
            async open(url) {
              expect(new URL(url).pathname).toBe("/oauth/mobile-step-up");
              events.push("browser");
              const flow = new URL(url).searchParams.get("flow");
              const browser = new Map();
              const step = (action) => server.send(stepBrowserPath, { browser, body: { flow, action } });
              if (mode === "cancel") return (await step("cancel")).data.redirectUrl;
              expect((await step("sign-in")).status).toBe(200);
              await signInBrowser(user, browser, flow);
              const approval = await step("approve");
              if (mode === "wrong") {
                expect(approval.status).toBe(403);
                expect(approval.data.error).toBe("step_up_required");
                return null;
              }
              expect(approval.status, JSON.stringify(approval.data)).toBe(200);
              if (mode === "expired") elapsed = () => started + 300_001;
              return approval.data.redirectUrl;
            },
            beginExchange: async () => true,
          }),
      },
      signal,
      async () => {},
    );
  }

  const account = await server.user();
  const { client, flow } = runtime();
  const identity = await signIn(client, account);
  const signal = new AbortController().signal;
  const open = () => flow.open(identity, signal);
  const options = (overrides = {}) => ({
    typed: account.email,
    selected: () => identity,
    online: () => true,
    signal,
    authenticate: (request, requestSignal) => browserAuth(account, undefined, request, requestSignal),
    ...overrides,
  });

  async function assertPresent(local) {
    expect(await files.exists(local.downloaded)).toBe(true);
    expect(await local.replica.read("SELECT id FROM sync_outbox")).toHaveLength(2);
    expect(credentials.has(accountKey(identity))).toBe(true);
    expect(server.db.prepare("SELECT id FROM users WHERE id = ?").get(identity.userId)).toBeDefined();
    expect((await client.forAccount(identity).request(currentSession)).status).toBe(200);
  }

  async function assertDeleted(local) {
    expect(await files.exists(local.directory)).toBe(false);
    expect(await files.exists(local.downloaded)).toBe(false);
    expect(await recovery(identity).getIntent()).toBeNull();
    expect(credentials.has(accountKey(identity))).toBe(false);
    expect((await loadCatalog()).accounts.find(({ identity: entry }) => entry.userId === identity.userId)).toBeUndefined();
    expect(server.db.prepare("SELECT id FROM users WHERE id = ?").get(identity.userId)).toBeUndefined();
    expect(server.db.prepare("SELECT id FROM mobile_device_sessions WHERE user_id = ?").get(identity.userId)).toBeUndefined();
  }

  return {
    server,
    runtime,
    client,
    flow,
    identity,
    account,
    open,
    seed,
    signIn,
    options,
    events,
    recoveryReasons,
    recovery,
    loadCatalog,
    credentials,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    retireFault: (fault) => {
      retireFault = fault;
    },
    browserAuth,
    browserSignIn,
    assertPresent,
    assertDeleted,
    files,
    fault: (fn) => {
      transportFault = fn;
    },
    afterSave: (fn) => {
      afterCatalogSave = fn;
    },
  };
}

it("deletes only the confirmed account's replica, downloaded files, searchable data, outbox, sessions, journal and credential", async () => {
  const f = await fixture();
  const primary = await f.seed(f.identity);
  const otherIdentity = await f.signIn(f.client, await f.server.user("Second account"));
  const other = await f.seed(otherIdentity);
  expect(await primary.replica.read("SELECT count(*) AS count FROM replica_search")).toEqual([{ count: 1 }]);
  expect(await (await f.open()).submit(f.options({ typed: " " + f.account.email.toUpperCase() + " " }))).toBe("deleted");
  await f.assertDeleted(primary);
  expect(f.events).toEqual(["browser", "journal", "delete", "purge"]);
  expect(await f.files.exists(other.downloaded)).toBe(true);
  expect(await other.replica.read("SELECT count(*) AS count FROM replica_search")).toEqual([{ count: 1 }]);
  expect(await other.replica.read("SELECT id FROM sync_outbox")).toHaveLength(2);
  expect((await f.client.forAccount(otherIdentity).request(currentSession)).status).toBe(200);
}, 30_000);

it.each([false, true])(
  "keeps all data on a sole-owner refusal (legacy response: %s)",
  async (legacy) => {
    const f = await fixture();
    const local = await f.seed(f.identity);
    const space = f.server.block(f.account);
    if (legacy) {
      f.fault(async (request, send) => {
        const response = await send();
        if (request.method !== "DELETE") return response;
        const { spaces: _spaces, ...body } = JSON.parse(response.body);
        return { ...response, body: JSON.stringify(body) };
      });
    }
    await expect((await f.open()).submit(f.options())).rejects.toMatchObject({
      details: { serverCode: "sole_owner", deletionRefusal: { spaces: legacy ? [] : [space], message: expect.stringContaining(space.name) } },
    });
    await f.assertPresent(local);
    expect(await f.recovery(f.identity).getIntent()).toBeNull();
  },
  30_000,
);

it.each(["cancel", "expired", "wrong"])(
  "keeps both sides when browser authentication is %s",
  async (mode) => {
    const f = await fixture();
    const local = await f.seed(f.identity);
    const user = mode === "wrong" ? await f.server.user("Wrong browser account") : f.account;
    await expect(
      (await f.open()).submit(
        f.options({
          authenticate: (request, signal) => f.browserAuth(user, mode, request, signal),
        }),
      ),
    ).rejects.toMatchObject({ code: mode === "expired" ? "timeout" : "cancelled" });
    expect(f.events).toEqual(["browser"]);
    await f.assertPresent(local);
  },
  30_000,
);

it("checks typed email before opening the browser", async () => {
  const f = await fixture();
  await expect((await f.open()).submit(f.options({ typed: "different@example.test" }))).rejects.toMatchObject({ code: "invalid_request" });
  expect(f.events).toEqual([]);
}, 30_000);

it.each(["\n", "\u202e"])(
  "rejects a control or format character in the account email (%j)",
  async (character) => {
    const f = await fixture();
    f.fault(async (_request, send) => {
      const response = await send();
      const data = JSON.parse(response.body);
      data.user.email = "account" + character + "@example.test";
      return { ...response, body: JSON.stringify(data) };
    });
    await expect(f.open()).rejects.toMatchObject({ code: "malformed" });
    expect(f.events).toEqual([]);
  },
  30_000,
);

it("requires the selected identity to match after browser authentication", async () => {
  const f = await fixture();
  let selected = f.identity;
  const other = await f.signIn(f.client, await f.server.user("Second account"));
  await expect(
    (await f.open()).submit(
      f.options({
        selected: () => selected,
        authenticate: async (request, signal) => {
          await f.browserAuth(f.account, undefined, request, signal);
          selected = other;
        },
      }),
    ),
  ).rejects.toMatchObject({ code: "identity_mismatch" });
  expect(f.events).toEqual(["browser"]);
}, 30_000);

it("rejects a newer sign-in revision even when it belongs to the same account", async () => {
  const f = await fixture();
  await expect(
    (await f.open()).submit(
      f.options({
        authenticate: async (request, signal) => {
          await f.browserAuth(f.account, undefined, request, signal);
          expect(await f.signIn(f.client, f.account)).toEqual(f.identity);
        },
      }),
    ),
  ).rejects.toMatchObject({ code: "cancelled" });
  expect(f.events).toEqual(["browser"]);
}, 30_000);

it("disables offline deletion before authentication and rechecks online at dispatch", async () => {
  const f = await fixture();
  const review = await f.open();
  await expect(review.submit(f.options({ online: () => false }))).rejects.toMatchObject({ code: "offline" });
  expect(f.events).toEqual([]);
  let available = true;
  f.afterSave((catalog) => {
    if (catalog.accounts.some(({ deletionIntent }) => deletionIntent)) available = false;
  });
  await expect(review.submit(f.options({ online: () => available }))).rejects.toMatchObject({ code: "offline" });
  expect(f.events).toEqual(["browser", "journal"]);
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
}, 30_000);

it("clears the intent without dispatch when preparation overruns the send deadline", async () => {
  const f = await fixture();
  f.afterSave((catalog) => {
    if (catalog.accounts.some(({ deletionIntent }) => deletionIntent === "pending")) f.advance(8_001);
  });
  await expect((await f.open()).submit(f.options())).rejects.toMatchObject({ code: "timeout", details: { delivery: "unsent" } });
  expect(f.events).toEqual(["browser", "journal"]);
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
}, 30_000);

it("requires a fresh browser ceremony even when the session already has a deletion grant", async () => {
  const f = await fixture();
  const pinned = await f.client.pinAccountDeletion(f.identity);
  await f.browserAuth(f.account, undefined, pinned.request, new AbortController().signal);
  f.events.length = 0;
  await expect(
    (await f.open()).submit(
      f.options({
        authenticate: (request, signal) => f.browserAuth(f.account, "cancel", request, signal),
      }),
    ),
  ).rejects.toMatchObject({ code: "cancelled" });
  expect(f.events).toEqual(["browser"]);
}, 30_000);

it.each([false, true])(
  "writes a durable intent before dispatch and resolves a lost reply by probing (committed: %s)",
  async (committed) => {
    const f = await fixture();
    const local = await f.seed(f.identity, !committed);
    f.fault(async (request, send) => {
      if (request.method !== "DELETE") return send();
      expect((await f.loadCatalog()).accounts[0].deletionIntent).toBe("pending");
      if (committed) expect((await send()).status).toBe(200);
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    expect(await (await f.open()).submit(f.options())).toBe(committed ? "deleted" : "pending");
    if (!committed) {
      f.advance(24_000);
      expect(await f.flow.resume(f.identity)).toBe("kept");
    }
    if (committed) await f.assertDeleted(local);
    else await f.assertPresent(local);
  },
  30_000,
);

it.each([false, true])(
  "offers edits made during an unresolved deletion for export (restarted before confirmation: %s)",
  async (restart) => {
    const f = await fixture();
    const local = await f.seed(f.identity, false);
    const review = await f.open();
    f.fault(async (request, send) => {
      if (request.method !== "DELETE") throw new ConnectionError("offline");
      expect((await send()).status).toBe(200);
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    expect(await review.submit(f.options())).toBe("pending");
    await local.replica.write(function* (tx) {
      yield* tx.run(
        { table: "sync_outbox" },
        "INSERT INTO sync_outbox(id, command, effect, generation, session, state) VALUES (?, ?, '{}', 'generation', 'session', 'queued')",
        [randomUUID(), JSON.stringify({ type: "written while pending" })],
      );
    });
    f.fault(undefined);
    const active = restart ? f.runtime() : f;
    expect(await active.flow.resume(f.identity)).toBe("recovery");
    expect((await f.loadCatalog()).accounts[0]).toMatchObject({ status: "signed_out", deletionIntent: "confirmed" });
    expect((await f.loadCatalog()).accounts[0].deletionDiscardReviewed).toBeUndefined();
    expect(f.credentials.has(accountKey(f.identity))).toBe(false);
    expect(f.events).not.toContain("purge");
    // Ending the account must name the late confirmation, never the direct one that allows a discard.
    expect(f.recoveryReasons).toContain("account_deleted_recovered");
    expect(f.recoveryReasons).not.toContain("account_deleted");
    expect(await f.files.exists(local.directory)).toBe(true);

    // A restart after confirmation also preserves the choice.
    expect(await f.runtime().flow.resume(f.identity)).toBe("recovery");
    const recovery = f.recovery(f.identity);
    expect(await recovery.getIntent()).toMatchObject({ reason: "account_deleted_recovered", phase: "choice" });
    expect(
      await recovery.export(async (content) => {
        expect(content).toContain("written while pending");
        return true;
      }, String),
    ).toBe(true);
    await active.client.finishAccountDeletion(f.identity);
    expect(f.events.filter((event) => event === "delete")).toHaveLength(1);
    await f.assertDeleted(local);
  },
  30_000,
);

it("reads the stored intent even if a caller passes confirmed while deletion is pending", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  await startUnconfirmed(f);
  f.fault(undefined);
  expect(await f.flow.resume(f.identity, "confirmed")).toBe("pending");
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBe("pending");
  expect(f.events).not.toContain("purge");
  await f.assertPresent(local);
}, 30_000);

it("offers recovery for an older confirmed journal without a recorded DELETE reply", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  const review = await f.open();
  f.fault(async (request, send) => {
    if (request.method !== "DELETE") return send();
    expect((await send()).status).toBe(200);
    return { status: 401, headers: {}, body: JSON.stringify({ error: "session_revoked", reason: "account_deleted" }) };
  });
  expect(await review.submit(f.options())).toBe("recovery");
  await f.recovery(f.identity).begin("account_deleted");
  expect(await f.runtime().flow.resume(f.identity)).toBe("recovery");
  expect(await f.recovery(f.identity).getIntent()).toMatchObject({ reason: "account_deleted_recovered", phase: "choice" });
  expect(await f.files.exists(local.directory)).toBe(true);
}, 30_000);

it.each([false, true])(
  "resolves the persisted intent after process restart without resending DELETE (committed: %s)",
  async (committed) => {
    const f = await fixture();
    const local = await f.seed(f.identity, !committed);
    let interrupted;
    const reachedDispatch = new Promise((resolve) => {
      interrupted = resolve;
    });
    f.fault(async (request, send) => {
      if (request.method !== "DELETE") return send();
      if (committed) expect((await send()).status).toBe(200);
      interrupted();
      return new Promise(() => {});
    });
    void (await f.open()).submit(f.options());
    await reachedDispatch;
    const relaunched = f.runtime();
    await relaunched.client.initialize();
    const { deletionIntent } = relaunched.client.getSnapshot().accounts[0];
    expect(deletionIntent).toBe("pending");
    expect(await relaunched.flow.resume(f.identity)).toBe(committed ? "deleted" : "pending");
    if (!committed) {
      f.advance(24_000);
      expect(await relaunched.flow.resume(f.identity)).toBe("kept");
    }
    expect(f.events.filter((event) => event === "delete")).toHaveLength(1);
    if (committed) await f.assertDeleted(local);
    else await f.assertPresent(local);
  },
  30_000,
);

it("preserves the replica while the probe is unavailable and falls back to recovery for a legacy revocation", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  const review = await f.open();
  f.fault(async (request, send) => {
    if (request.method === "DELETE") {
      expect((await send()).status).toBe(200);
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    throw new ConnectionError("offline");
  });
  expect(await review.submit(f.options())).toBe("pending");
  expect(await f.files.exists(local.downloaded)).toBe(true);
  expect(f.events).not.toContain("purge");
  f.fault(async (_request, send) => {
    const response = await send();
    const { reason: _reason, ...body } = JSON.parse(response.body);
    return { ...response, body: JSON.stringify(body) };
  });
  expect(await f.flow.resume(f.identity)).toBe("unconfirmed");
  expect(await f.recovery(f.identity).finish()).toBe(false);
  expect((await f.recovery(f.identity).getIntent()).phase).toBe("choice");
  expect(await local.replica.read("SELECT id FROM sync_outbox")).toHaveLength(2);
  expect(f.events).not.toContain("purge");
}, 30_000);

it("counts and exports queued and not-sent work before deletion without purging", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  expect(await f.recovery(f.identity).deletionCounts()).toEqual({
    queued: 1,
    notSent: 1,
    documentUpdates: 0,
    pendingUploads: 0,
    stagedFiles: 0,
    otherWork: false,
  });
  expect(
    await f.recovery(f.identity).exportBeforeDeletion(
      async (contents) => {
        expect(contents).toContain("queued sample");
        expect(contents).toContain("held sample");
        return true;
      },
      (count) => `Edits: ${count}`,
    ),
  ).toBe(true);
  await f.assertPresent(local);
}, 30_000);

it.each([
  [429, "too_many_requests", "throttled"],
  [426, "upgrade_required", "upgrade_required"],
  [403, "step_up_required", "forbidden"],
  [500, "internal", "server_error"],
])(
  "surfaces status %s after checking the outcome and keeps the local work",
  async (status, error, code) => {
    const f = await fixture();
    const local = await f.seed(f.identity);
    f.fault((request, send) =>
      request.method === "DELETE" ? { status, body: JSON.stringify({ error }), headers: status === 429 ? { "retry-after": "120" } : {} } : send(),
    );
    const submitted = (await f.open()).submit(f.options());
    if (status === 500) {
      await expect(submitted).resolves.toBe("pending");
      f.advance(24_000);
      expect(await f.flow.resume(f.identity)).toBe("kept");
    } else {
      await expect(submitted).rejects.toMatchObject({
        code,
        ...(status === 429 && { details: { retryAfterMs: 120_000 } }),
      });
    }
    expect(await f.files.exists(local.downloaded)).toBe(true);
    expect(f.events).not.toContain("purge");
    expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
  },
  30_000,
);

it("authenticates a passkey-only account in the browser and deletes it", async () => {
  const f = await fixture();
  const user = await f.server.user("Passkey account");
  const browser = await f.browserSignIn(user);
  const authorization = await f.server.send("/api/auth/passkeys/options", { browser, body: { password: user.password } });
  expect(authorization.status).toBe(200);
  const authenticator = new FakeAuthenticator(f.server.issuer, new URL(f.server.issuer).hostname);
  expect((await f.server.send("/api/auth/passkeys", { browser, body: { response: authenticator.create(authorization.data.options) } })).status).toBe(200);
  f.server.db.prepare("UPDATE users SET password_hash = '' WHERE id = ?").run(user.id);
  const login = async (_user, jar = new Map()) => {
    const challenge = await f.server.send("/api/auth/login/passkey/options", { browser: jar });
    expect(challenge.status).toBe(200);
    const signedIn = await f.server.send("/api/auth/login/passkey", {
      browser: jar,
      body: { response: authenticator.get(challenge.data.options) },
    });
    expect(signedIn.status, JSON.stringify(signedIn.data)).toBe(200);
    return jar;
  };
  const identity = await f.signIn(f.client, user, login);
  const { signal } = new AbortController();
  const review = await f.flow.open(identity, signal);
  expect(
    await review.submit(
      f.options({
        typed: user.email,
        selected: () => identity,
        authenticate: (request, requestSignal) => f.browserAuth(user, undefined, request, requestSignal, login),
      }),
    ),
  ).toBe("deleted");
  expect(f.events).toEqual(["browser", "journal", "delete", "purge"]);
}, 30_000);

it("authenticates an SSO account through a fresh browser sign-in and deletes it", async () => {
  const f = await fixture();
  const idp = await startFakeOidc();
  cleanup.push(() => idp.close());
  const admin = new Map([f.server.cookie.split(/=(.*)/s)]);
  expect(
    (
      await f.server.send("/api/admin/sso", {
        method: "PUT",
        browser: admin,
        body: { label: "Test SSO", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
      })
    ).status,
  ).toBe(200);
  const user = await f.server.user("SSO account");
  expect(
    (await f.server.send(`/api/admin/users/${user.id}`, { method: "PATCH", browser: admin, body: { email: user.email } })).status,
  ).toBe(200);
  f.server.db.prepare("UPDATE users SET password_hash = '' WHERE id = ?").run(user.id);
  const subject = randomUUID();
  const login = async (_user, browser = new Map(), flow) => {
    const next = flow ? "/oauth/mobile-step-up?flow=" + flow + "&complete=1" : "/";
    const auth = await f.server.send("/api/auth/sso/start?next=" + encodeURIComponent(next), { method: "GET", browser });
    expect(auth.status).toBe(302);
    if (flow) expect(new URL(auth.headers.location).searchParams.get("max_age")).toBe("0");
    const query = idp.authorize(auth.headers.location, {
      sub: subject,
      email: user.email,
      email_verified: true,
      auth_time: Math.floor(Date.now() / 1000),
    });
    const callback = await f.server.send("/api/auth/sso/callback?" + query, { method: "GET", browser });
    expect(callback.headers.location).toBe(next);
    return browser;
  };
  const identity = await f.signIn(f.client, user, login);
  const review = await f.flow.open(identity, new AbortController().signal);
  expect(
    await review.submit(
      f.options({
        typed: user.email,
        selected: () => identity,
        authenticate: (request, signal) => f.browserAuth(user, undefined, request, signal, login),
      }),
    ),
  ).toBe("deleted");
  expect(f.events).toEqual(["browser", "journal", "delete", "purge"]);
}, 30_000);

it("offers recovery when another device deletes the account without an intent here", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  const browser = await f.browserSignIn(f.account);
  expect((await f.server.send("/api/auth/me", { method: "DELETE", browser, body: { password: f.account.password } })).status).toBe(200);
  await expect(f.client.forAccount(f.identity).request(currentSession)).rejects.toMatchObject({
    code: "session_revoked",
    details: { endedBecause: "account_deleted" },
  });
  expect(await f.recovery(f.identity).finish()).toBe(false);
  expect((await f.recovery(f.identity).getIntent()).phase).toBe("choice");
  expect(await local.replica.read("SELECT id FROM sync_outbox")).toHaveLength(2);
  expect(f.events).not.toContain("purge");
}, 30_000);

function loseDeletionAndProbe(f) {
  const accessToken = f.credentials.get(accountKey(f.identity)).accessToken;
  f.fault((request, send) =>
    request.method === "DELETE" || request.headers.authorization === "Bearer " + accessToken
      ? Promise.reject(new ConnectionError("timeout", { delivery: "unknown" }))
      : send(),
  );
}

async function startUnconfirmed(f) {
  const review = await f.open();
  loseDeletionAndProbe(f);
  expect(await review.submit(f.options())).toBe("pending");
}

it.each(["expired", "unknown refresh token", "revoked"])(
  "hands an unresolved deletion with a terminal %s session to export recovery",
  async (ending) => {
    const f = await fixture();
    const local = await f.seed(f.identity);
    await startUnconfirmed(f);
    f.fault(undefined);
    const db = f.server.db;
    if (ending === "expired") db.prepare("UPDATE mobile_device_sessions SET expires_at = 1 WHERE user_id = ?").run(f.identity.userId);
    else if (ending === "unknown refresh token") {
      db.prepare("DELETE FROM mobile_device_sessions WHERE user_id = ?").run(f.identity.userId);
    } else {
      db.prepare("UPDATE mobile_device_sessions SET revoked_at = ?, revoke_reason = 'user_revoked' WHERE user_id = ?").run(Date.now(), f.identity.userId);
    }
    expect(await f.flow.resume(f.identity)).toBe("unconfirmed");
    expect((await f.loadCatalog()).accounts[0]).toMatchObject({ status: "needs_sign_in" });
    expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
    expect(f.credentials.has(accountKey(f.identity))).toBe(false);
    expect(await f.recovery(f.identity).finish()).toBe(false);
    expect((await f.recovery(f.identity).getIntent()).phase).toBe("choice");
    expect(await local.replica.read("SELECT id FROM sync_outbox")).toHaveLength(2);
  },
  30_000,
);

it.each(["sign out", "sign in again"])(
  "still permits export and %s while no response arrives",
  async (action) => {
    const f = await fixture();
    const local = await f.seed(f.identity);
    await startUnconfirmed(f);
    expect(await f.flow.resume(f.identity)).toBe("pending");
    expect((await f.loadCatalog()).accounts[0].deletionIntent).toBe("pending");
    await f.recovery(f.identity).exportBeforeDeletion(async (content) => {
      expect(content).toContain("queued sample");
      return true;
    }, String);
    expect(await f.files.exists(local.downloaded)).toBe(true);
    if (action === "sign out") {
      await f.client.signOut(f.identity);
      expect(await f.recovery(f.identity).finish()).toBe(false);
      expect((await f.recovery(f.identity).getIntent()).phase).toBe("choice");
    } else {
      expect(await f.signIn(f.client, f.account)).toEqual(f.identity);
      expect(f.client.getSnapshot().accounts[0].state).toBe("online");
      expect(await f.recovery(f.identity).getIntent()).toBeNull();
    }
    expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
    expect(await local.replica.read("SELECT id FROM sync_outbox")).toHaveLength(2);
    expect(f.events).not.toContain("purge");
  },
  30_000,
);

it("ends this iPad during a pending deletion and offers the normal sign-out export", async () => {
  const f = await fixture();
  await f.seed(f.identity);
  await startUnconfirmed(f);
  f.fault(undefined);
  const { data } = await f.client.forAccount(f.identity).request(currentSession);
  await f.client.endCurrentSession(f.identity, data.session.id);
  expect((await f.loadCatalog()).accounts[0]).toMatchObject({ status: "signed_out" });
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
  expect(f.credentials.has(accountKey(f.identity))).toBe(false);
  expect(f.server.db.prepare("SELECT id FROM mobile_device_sessions WHERE id = ?").get(data.session.id)).toBeUndefined();
  expect(await f.recovery(f.identity).finish()).toBe(false);
  expect((await f.recovery(f.identity).getIntent()).phase).toBe("choice");
}, 30_000);

it("applies normal session-expiry recovery when DELETE itself is refused with 401", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  f.fault((request, send) => (request.method === "DELETE" ? { status: 401, headers: {}, body: JSON.stringify({ error: "session_expired" }) } : send()));
  await expect((await f.open()).submit(f.options())).rejects.toMatchObject({ code: "session_expired" });
  expect(f.client.getSnapshot().accounts[0]).toMatchObject({ state: "needs_sign_in" });
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
  expect(f.credentials.has(accountKey(f.identity))).toBe(false);
  expect(await f.recovery(f.identity).getIntent()).toMatchObject({ phase: "reauth", reason: "session_expired" });
  expect(await f.files.exists(local.downloaded)).toBe(true);
}, 30_000);

it("uses the revocation probe when DELETE replies with generic session_revoked", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity, false);
  f.fault(async (request, send) => {
    if (request.method !== "DELETE") return send();
    expect((await send()).status).toBe(200);
    return { status: 401, headers: {}, body: JSON.stringify({ error: "session_revoked" }) };
  });
  expect(await (await f.open()).submit(f.options())).toBe("deleted");
  await f.assertDeleted(local);
}, 30_000);

it("requires purgeLocalData in a successful response before purging", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  f.fault((request, send) => (request.method === "DELETE" ? { status: 200, headers: {}, body: JSON.stringify({ ok: true }) } : send()));
  expect(await (await f.open()).submit(f.options())).toBe("pending");
  f.advance(24_000);
  expect(await f.flow.resume(f.identity)).toBe("kept");
  await f.assertPresent(local);
  expect(f.events).not.toContain("purge");
}, 30_000);

it("waits past twice the request timeout before reporting kept and detects a late server commit", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity, false);
  let deliver;
  f.fault((request, send) => {
    if (request.method !== "DELETE") return send();
    deliver = send;
    throw new ConnectionError("timeout", { delivery: "unknown" });
  });
  expect(await (await f.open()).submit(f.options())).toBe("pending");
  expect((await f.loadCatalog()).accounts[0].deletionProbeAfter - f.now()).toBeGreaterThanOrEqual(16_000);
  const relaunched = f.runtime();
  f.advance(15_999);
  expect(await relaunched.flow.resume(f.identity)).toBe("pending");
  expect(f.server.db.prepare("SELECT id FROM users WHERE id = ?").get(f.identity.userId)).toBeDefined();
  expect((await deliver()).status).toBe(200);
  expect(await relaunched.flow.resume(f.identity)).toBe("deleted");
  expect(f.events.filter((event) => event === "delete")).toHaveLength(1);
  await f.assertDeleted(local);
}, 30_000);

it("keeps a server error visible when a post-deadline probe confirms the account still exists", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  f.fault((request, send) => {
    if (request.method !== "DELETE") return send();
    // Simulate the app sleeping between dispatch and processing the response.
    f.advance(24_001);
    return { status: 500, headers: {}, body: JSON.stringify({ error: "internal" }) };
  });
  await expect((await f.open()).submit(f.options())).rejects.toMatchObject({ code: "server_error" });
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
  await f.assertPresent(local);
}, 30_000);

it("waits for the in-flight submit instead of probing its intent concurrently", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  let release;
  let entered;
  const sent = new Promise((resolve) => {
    entered = resolve;
  });
  f.fault((request, send) => {
    if (request.method !== "DELETE") return send();
    return new Promise((resolve) => {
      release = () => resolve(send());
      entered();
    });
  });
  const result = (await f.open()).submit(f.options());
  await sent;
  f.advance(24_000);
  expect(await f.flow.resume(f.identity)).toBe("pending");
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBe("pending");
  release();
  expect(await result).toBe("deleted");
  await f.assertDeleted(local);
}, 30_000);

it("refuses to overwrite a previously journaled intent or confirm an absent intent", async () => {
  const f = await fixture();
  const pinned = await f.client.pinAccountDeletion(f.identity);
  await expect(pinned.end("confirmed")).rejects.toMatchObject({ code: "locked" });
  const due = f.now() + 24_000;
  await pinned.begin(due);
  await expect(pinned.begin(due + 500)).rejects.toMatchObject({ code: "locked" });
  expect((await f.loadCatalog()).accounts[0]).toMatchObject({ deletionIntent: "pending", deletionProbeAfter: due });
  expect(f.credentials.has(accountKey(f.identity))).toBe(true);
}, 30_000);

it("refuses to journal a deletion on a signed-out account", async () => {
  const f = await fixture();
  await f.client.signOut(f.identity);
  const pinned = await f.client.pinAccountDeletion(f.identity);
  await expect(pinned.begin(f.now())).rejects.toMatchObject({ code: "signed_out" });
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
}, 30_000);

it("locks a replacement sign-in while confirmed deletion is being recovered", async () => {
  const f = await fixture();
  const pinned = await f.client.pinAccountDeletion(f.identity);
  await pinned.begin(f.now());
  await pinned.end("confirmed");
  await expect(f.signIn(f.client, f.account)).rejects.toMatchObject({ code: "locked" });
  expect((await f.loadCatalog()).accounts[0]).toMatchObject({ status: "signed_out", deletionIntent: "confirmed" });
  expect(f.credentials.has(accountKey(f.identity))).toBe(false);
}, 30_000);

it("keeps a confirmed journal and Keychain entry across restart until credential retirement succeeds", async () => {
  const f = await fixture();
  const local = await f.seed(f.identity);
  f.retireFault(() => {
    throw new Error("credential removal interrupted");
  });
  await expect((await f.open()).submit(f.options())).rejects.toThrow("credential removal interrupted");
  expect((await f.loadCatalog()).accounts[0]).toMatchObject({ status: "signed_out", deletionIntent: "confirmed" });
  const relaunched = f.runtime();
  await relaunched.client.initialize();
  await relaunched.client.signOut(f.identity);
  expect(f.credentials.has(accountKey(f.identity))).toBe(true);
  await expect(relaunched.client.finishAccountDeletion(f.identity)).rejects.toMatchObject({ code: "storage" });
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBe("confirmed");
  f.retireFault(undefined);
  expect(await relaunched.flow.resume(f.identity)).toBe("deleted");
  expect(f.events.filter((event) => event === "delete")).toHaveLength(1);
  await f.assertDeleted(local);
}, 30_000);

it("does not replace a pending intent with a generic startup sign-in marker when its credential is missing", async () => {
  const f = await fixture();
  await f.seed(f.identity);
  await startUnconfirmed(f);
  f.credentials.delete(accountKey(f.identity));
  const relaunched = f.runtime();
  await relaunched.client.initialize();
  expect(relaunched.client.getSnapshot().accounts[0]).toMatchObject({ state: "offline", deletionIntent: "pending" });
  expect((await f.loadCatalog()).accounts[0]).toMatchObject({ status: "active", deletionIntent: "pending" });
  expect((await f.loadCatalog()).accounts[0].recoveryPending).toBeUndefined();
  expect(await relaunched.flow.resume(f.identity)).toBe("unconfirmed");
  expect((await f.loadCatalog()).accounts[0].deletionIntent).toBeUndefined();
  expect(await f.recovery(f.identity).finish()).toBe(false);
  expect((await f.recovery(f.identity).getIntent()).phase).toBe("choice");
}, 30_000);

it("matches trimmed ASCII case and rejects a Kelvin-sign lookalike", () => {
  expect(matchesEmail("  KIM@EXAMPLE.TEST\t", "kim@example.test")).toBe(true);
  expect(matchesEmail("Kim@example.test", "kim@example.test")).toBe(false);
  expect(matchesEmail("kim@exаmple.test", "kim@example.test")).toBe(false);
});

it("accepts deletion proof only in a 401 device problem or a 400 OAuth invalid_grant", () => {
  const device = { error: "session_revoked", reason: "account_deleted" };
  const oauth = { error: "invalid_grant", error_reason: "session_revoked", reason: "account_deleted" };
  expect(apiError(401, device).details.endedBecause).toBe("account_deleted");
  expect(apiError(400, oauth, undefined, true).details.endedBecause).toBe("account_deleted");
  expect(apiError(403, device).details.endedBecause).toBeUndefined();
  expect(apiError(401, oauth, undefined, true).details.endedBecause).toBeUndefined();
  expect(apiError(400, device, undefined, true).details.endedBecause).toBeUndefined();
});

it("only lists refusal spaces with a valid identifier", () => {
  const valid = { id: "shared-space-1", name: "Shared space" };
  const spaces = [valid, { id: "bad\nid", name: "Unexpected space" }, { id: null, name: "Missing ID" }];
  expect(apiError(409, { error: "sole_owner", spaces }).details.deletionRefusal?.spaces).toEqual([valid]);
});

it("restores only positive deletion probe deadlines from the catalog", async () => {
  const f = await fixture();
  const catalog = await f.loadCatalog();
  const entry = catalog.accounts[0];
  entry.deletionIntent = "pending";
  for (const deadline of [-1, 0, 1]) {
    entry.deletionProbeAfter = deadline;
    expect(decodeCatalog(JSON.stringify(catalog)).accounts[0].deletionProbeAfter).toBe(deadline > 0 ? deadline : undefined);
  }
}, 30_000);

it("counts the exported commands and documents together and names both kinds of unexported file work", async () => {
  const f = await fixture();
  const { replica } = await f.seed(f.identity);
  await catalog(replica, [space(), page("page")]);
  await replica.write(function* (tx) {
    yield* appendDocumentUpdate(tx, { pageId: "page", operationId: "local", bytes: recoveryUpdate("Typed offline"), origin: "local" });
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(id, command, effect, generation, session, state, reason) VALUES (?, ?, '{}', 'generation', 'session', 'not_sent', 'conflicted')",
      [randomUUID(), JSON.stringify({ type: "already settled conflict" })],
    );
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(id, command, effect, generation, session, state, reason) VALUES (?, ?, '{}', 'generation', 'session', 'sent', 'clock_skew')",
      [randomUUID(), JSON.stringify({ type: "clock skew sample" })],
    );
  });
  const upload = await replica.createStaging({ authored: true });
  const bytes = Uint8Array.of(7, 8, 9);
  await replica.appendStaging(upload, bytes);
  await replica.publishBlob(upload, {
    hash: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    owner: "page",
    pendingUploadId: "upload",
  });
  const stage = await replica.createStaging({ authored: true });
  await replica.appendStaging(stage, Uint8Array.of(3, 4));
  const recovery = f.recovery(f.identity);
  const result = vi.fn();
  expect(await recovery.deletionCounts()).toEqual({ queued: 1, notSent: 2, documentUpdates: 1, pendingUploads: 1, stagedFiles: 1, otherWork: false });
  expect(
    await recovery.exportBeforeDeletion(
      async (content) => {
        const [summary, json] = content.split("\n\n");
        expect(summary).toBe("Edits: 4");
        const { commands, documentUpdates, unreadable } = JSON.parse(json);
        // Neither the staged file nor the kept upload is in the export.
        expect(unreadable).toEqual(["unfinished-files", "attachments"]);
        expect(commands.map(({ command }) => command.type)).toEqual(["queued sample", "held sample", "clock skew sample"]);
        // The page's unsent draft row, as the text it typed.
        expect(documentUpdates.map(({ operationId }) => operationId)).toEqual(["unsent-text"]);
        return true;
      },
      (count) => `Edits: ${count}`,
      result,
    ),
  ).toBe(false);
  expect(result.mock.calls).toEqual([["incomplete"]]);
  expect(await replica.countAuthoredStaging()).toBe(1);
}, 30_000);

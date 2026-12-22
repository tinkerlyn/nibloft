import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { deletionServer } from "../../src/account/deletion/test/server-fixture.mjs";
import { decodeCatalog } from "../../src/connection/catalog";
import { accountKey } from "../../src/connection/types";
import { recoveryUpdate } from "../../src/document/edit/access";

/**
 * The app's own sync wiring against a local Nibloft server, for a deleted account. The server sends
 * the account's offline deadline with its policy, as a current server does. What survives a relaunch is the replica
 * directory, the recovery journal, the connection's catalog file and the Keychain.
 */
const state = vi.hoisted(() => ({ dir: undefined, journals: new Map(), client: undefined, manager: undefined }));

const current = (name) =>
  new Proxy(
    {},
    {
      get: (_, key) => {
        const value = state[name][key];
        return typeof value === "function" ? value.bind(state[name]) : value;
      },
    },
  );
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: { replicaList: async () => [], dismissDatabaseFile: async () => {} } }));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: async (_algorithm, bytes) => createHash("sha256").update(bytes).digest(),
  randomUUID: () => randomUUID(),
  getRandomValues: (bytes) => bytes.fill(7),
}));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("../../src/account/recovery/native", () => ({
  fileJournal: (key) => ({
    load: async () => structuredClone(state.journals.get(key) ?? null),
    save: async (intent) => void state.journals.set(key, structuredClone(intent)),
    remove: async () => void state.journals.delete(key),
  }),
}));
vi.mock("../../src/connection/runtime", () => ({
  connection: current("client"),
  downloadNetwork: () => ({ available: true }),
  onConnectionPathChanged: () => ({ remove() {} }),
  partitionId: async () => "account",
}));
vi.mock("../../src/storage/expo", () => ({
  replicaStorage: current("manager"),
  expoReplicaFiles: { root: async () => state.dir, remove: async () => undefined },
}));
vi.mock("../../src/import/native", () => ({ countUnfinishedImports: async () => 0, endImports: async () => {} }));
vi.mock("../../src/notifications/cleanup", () => ({ retireAccountNotifications: async () => {} }));

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** Starts the app's modules afresh, as a relaunch does. */
async function launch(deps) {
  vi.resetModules();
  const { ConnectionClient } = await import("../../src/connection/client");
  state.client = new ConnectionClient(deps);
  const { ReplicaManager } = await import("../../src/storage/manager");
  const { nodeFiles, nodeSql } = await import("../storage/node-driver");
  const files = nodeFiles(state.dir);
  state.manager = new ReplicaManager(nodeSql, files);
  const native = await import("../../src/sync/native");
  const { appendDocumentUpdate } = await import("../../src/storage");
  const { AccountDeletion } = await import("../../src/account/deletion/flow");
  await state.client.initialize();
  const app = { AccountDeletion, appendDocumentUpdate, client: state.client, manager: state.manager, files, native, stop: native.startAccountSync() };
  cleanup.push(() => app.stop());
  return app;
}

/** One iPad and one server. What `deps` keeps, and the replica directory, outlive a relaunch. */
async function ipad() {
  const server = await deletionServer();
  cleanup.push(() => server.close());
  state.dir = await mkdtemp(join(tmpdir(), "nibloft-deleted-account-"));
  cleanup.push(() => removeTestTempDir(state.dir));
  state.journals.clear();

  let catalog = JSON.stringify({ version: 1, profiles: [], accounts: [] });
  const disk = { full: false };
  const keychain = new Map();
  const deletions = [];
  const deps = {
    vault: {
      loadCatalog: async () => decodeCatalog(catalog),
      saveCatalog: async (value) => {
        if (disk.full) throw new Error("Injected catalog save failure");
        catalog = JSON.stringify({ version: 1, ...value });
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(keychain.get(key) ?? null),
      write: async (key, value) => void keychain.set(key, structuredClone(value)),
      remove: async (key) => void keychain.delete(key),
    },
    transport: (request) => {
      if (request.method === "DELETE") deletions.push(request.url);
      return server.transport(request);
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "deleted-account" }),
  };
  const browserSignIn = async (user, browser = new Map()) => {
    expect((await server.send("/api/auth/login", { browser, body: { email: user.email, password: user.password } })).status).toBe(200);
    return browser;
  };
  const createPage = async (browser, workspaceId, title) => {
    const created = await server.send("/api/pages", { browser, body: { workspaceId, title, parentId: null } });
    expect(created.status, JSON.stringify(created.data)).toBe(200);
    return created.data.page.id;
  };
  /** Signs the app in through the browser that `browser` is signed in with. */
  const signIn = async (app, browser) => {
    const profile = await app.client.connectServer(server.issuer);
    const authorization = await app.client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    const cookies = Array.from(browser, ([key, value]) => key + "=" + value).join("; ");
    return app.client.completeAuthorization(authorization.handle, await server.approve(authorization.authorizeUrl, cookies));
  };
  return { server, disk, keychain, deletions, deps, entry: () => decodeCatalog(catalog).accounts[0], browserSignIn, createPage, signIn };
}
const partitionOf = (identity) => ({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });

it("keeps everything locked and erases it only when asked, through a full disk and two relaunches", async () => {
  const { server, disk, keychain, deletions, deps, entry, browserSignIn, createPage, signIn } = await ipad();

  // Sign in, and sync a page of the person's own.
  const user = await server.user();
  const browser = await browserSignIn(user);
  const { workspaces } = (await server.send("/api/workspaces", { method: "GET", browser })).data;
  const pageId = await createPage(browser, workspaces[0].id, "Own page");

  const first = await launch(deps);
  const identity = await signIn(first, browser);
  const partition = partitionOf(identity);
  const engine = await first.native.openAccountSync(identity);
  await vi.waitFor(async () => expect(await engine.sync()).toEqual({ phase: "idle" }), { timeout: 10_000 });
  const replica = await first.manager.open(partition);
  // The server's deadline for the whole account is enrolled.
  await vi.waitFor(async () =>
    expect(await replica.read("SELECT scope FROM replica_cursors WHERE stream = 'file-offline-authorization'")).toContainEqual({
      scope: "file-offline-authorization:",
    }),
  );
  await replica.write((tx) => first.appendDocumentUpdate(tx, { pageId, operationId: "typed", bytes: recoveryUpdate("Private typing"), origin: "local" }));

  // The account is deleted in the browser while the iPad's disk is full. Whichever request hears of it first, the
  // app's own sync or this check, ends the access, and the session endpoint confirms it.
  disk.full = true;
  const deleted = await server.send("/api/auth/me", { method: "DELETE", browser, body: { password: user.password } });
  expect(deleted.status, JSON.stringify(deleted.data)).toBe(200);
  await first.client.checkAccount(identity).catch(() => undefined);
  await expect(first.client.checkAccount(identity)).rejects.toMatchObject({ code: "needs_sign_in" });
  await vi.waitFor(() => expect(keychain.get(accountKey(identity))).toMatchObject({ deletion: "confirmed" }), { timeout: 10_000 });
  expect(entry()).toMatchObject({ status: "active" });
  first.stop();
  await replica.close();
  first.files.invalidate();

  disk.full = false;
  const second = await launch(deps);
  expect(second.client.getSnapshot().accounts).toMatchObject([{ state: "needs_sign_in", deletedElsewhere: true }]);
  // Even the person's own typing is past the account's deadline, so there is nothing to export.
  await vi.waitFor(() => expect(second.native.getRecoverySnapshot()).toEqual([{ identity, phase: "choice", locked: true, nothingToExport: true }]), {
    timeout: 10_000,
  });
  await vi.waitFor(() => expect(keychain.size).toBe(0));
  expect(entry()).toMatchObject({ status: "needs_sign_in", deletedElsewhere: true });
  const share = vi.fn(async () => true);
  await second.native.recoveryAction(identity, (recovery) => recovery.export(share, String));
  await second.native.recoveryAction(identity, (recovery) => recovery.confirmation(true));
  expect(share).not.toHaveBeenCalled();
  const locked = await second.manager.open(partition);
  const stored = await locked.read("SELECT bytes FROM document_updates UNION ALL SELECT bytes FROM sync_detached_updates");
  expect(stored.some(({ bytes }) => Buffer.from(bytes).includes("Private typing"))).toBe(true);

  // The person erases it. The data goes, and removing the account from the full disk fails.
  await second.native.recoveryAction(identity, async (recovery) => expect(await recovery.reviewErase()).toBe(true));
  disk.full = true;
  await expect(second.native.recoveryAction(identity, (recovery) => recovery.eraseLocked())).rejects.toThrow();
  const directory = join(state.dir, "accounts", await second.files.sha256(accountKey(identity)));
  expect(await second.files.exists(directory)).toBe(false);
  expect(state.journals.get("account")).toMatchObject({ phase: "erase", erased: true, eraseConsent: partition });
  expect(entry()).toBeDefined();
  second.stop();
  second.files.invalidate();

  disk.full = false;
  const third = await launch(deps);
  await vi.waitFor(() => expect(entry()).toBeUndefined());
  await vi.waitFor(() => expect(state.journals.size).toBe(0));
  expect(third.client.getSnapshot().accounts).toEqual([]);
  expect(third.native.getRecoverySnapshot()).toEqual([]);
  expect(deletions).toEqual([]);
}, 60_000);

/** Puts back every row the server had at `backup` and has lost since, as a restored backup does. */
function restore(db, backup) {
  db.pragma("foreign_keys = OFF");
  db.prepare("ATTACH ? AS backup").run(backup);
  try {
    const virtual = db.prepare("SELECT name FROM backup.sqlite_schema WHERE sql LIKE 'CREATE VIRTUAL%'").pluck().all();
    const tables = db.prepare("SELECT name FROM backup.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").pluck().all();
    for (const table of tables) {
      if (!virtual.some((name) => table === name || table.startsWith(name + "_"))) db.exec(`INSERT OR IGNORE INTO main."${table}" SELECT * FROM backup."${table}"`);
    }
  } finally {
    db.exec("DETACH backup");
    db.pragma("foreign_keys = ON");
  }
}

it("signs in to an account deleted from this iPad once the server has it again, and unlocks its work only by a new grant", async () => {
  const { server, deps, entry, browserSignIn, createPage, signIn } = await ipad();
  const user = await server.user();
  const teamId = randomUUID();
  server.db.prepare("INSERT INTO workspaces (id, name, kind) VALUES (?, 'Team', 'shared')").run(teamId);
  const addMember = server.db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)");
  addMember.run(teamId, server.admin, "owner");
  addMember.run(teamId, user.id, "editor");
  const browser = await browserSignIn(user);
  const pageId = await createPage(browser, teamId, "Team page");

  const first = await launch(deps);
  const identity = await signIn(first, browser);
  const partition = partitionOf(identity);
  const engine = await first.native.openAccountSync(identity);
  await vi.waitFor(async () => expect(await engine.sync()).toEqual({ phase: "idle" }), { timeout: 10_000 });
  const replica = await first.manager.open(partition);
  const typed = recoveryUpdate("Team typing");
  await replica.write((tx) => first.appendDocumentUpdate(tx, { pageId, operationId: "typed", bytes: typed, origin: "local" }));
  const backup = join(state.dir, "server-backup.db");
  server.db.prepare("VACUUM INTO ?").run(backup);

  // The person deletes the account from the iPad. `deletion.test.mjs` covers the step-up this skips.
  const send = deps.transport;
  deps.transport = async (request) => {
    if (request.method !== "DELETE" || !request.url.endsWith("/api/mobile/v1/account")) return send(request);
    const deleted = await server.send("/api/auth/me", { method: "DELETE", browser, body: { password: user.password } });
    expect(deleted.status, JSON.stringify(deleted.data)).toBe(200);
    return { status: 200, headers: {}, body: JSON.stringify({ ok: true, purgeLocalData: true }) };
  };
  const signal = new AbortController().signal;
  const deletion = new first.AccountDeletion(first.client, first.native.finishDeletedAccount);
  const review = await deletion.open(identity, signal);
  const submitted = review.submit({ typed: user.email, selected: () => identity, online: () => true, authenticate: async () => {}, signal });
  expect(await submitted).toBe("recovery");
  expect(server.db.prepare("SELECT id FROM users WHERE id = ?").get(user.id)).toBeUndefined();
  expect(first.native.getRecoverySnapshot()).toMatchObject([{ identity, phase: "choice", locked: true }]);
  expect(await first.client.confirmsAccountDeletion(identity)).toBe(true);
  await first.native.recoveryAction(identity, (recovery) => recovery.decideLater());

  // The server is restored from its backup. The account is no longer in the team there.
  restore(server.db, backup);
  server.db.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(teamId, user.id);
  const held = async (app) => {
    const opened = await app.manager.open(partition);
    return {
      holds: (await opened.read("SELECT page_id FROM document_edit_holds")).map(({ page_id }) => page_id),
      bytes: (await opened.read("SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local'", [pageId])).map(({ bytes }) => bytes),
    };
  };
  const locked = { holds: [pageId], bytes: [typed] };
  expect(await held(first)).toEqual(locked);
  expect(await signIn(first, await browserSignIn(user))).toEqual(identity);
  expect(entry()).toMatchObject({ status: "active" });
  expect(entry().deletionIntent).toBeUndefined();

  // The app opens the account again by itself. A cleanup that comes late does nothing to it.
  await vi.waitFor(() => expect(state.journals.size).toBe(0), { timeout: 10_000 });
  await vi.waitFor(() => expect(first.native.getRecoverySnapshot()).toEqual([]));
  await expect(deletion.resume(identity)).rejects.toMatchObject({ code: "cancelled" });
  expect(await first.native.finishDeletedAccount(identity, "account_deleted")).toBe(false);
  const again = await first.native.openAccountSync(identity);
  await vi.waitFor(async () => expect(await again.sync()).toEqual({ phase: "idle" }), { timeout: 10_000 });
  expect((await again.readPageTree()).sidebar).toBeDefined();
  expect(await held(first)).toEqual(locked);
  const share = vi.fn(async () => true);
  expect(await first.native.exportDeletionWork(identity, share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
  first.stop();
  await (await first.manager.open(partition)).close();
  first.files.invalidate();

  const second = await launch(deps);
  const engineAgain = await second.native.openAccountSync(identity);
  await vi.waitFor(async () => expect(await engineAgain.sync()).toEqual({ phase: "idle" }), { timeout: 10_000 });
  expect(second.native.getRecoverySnapshot()).toEqual([]);
  expect(await held(second)).toEqual(locked);

  // The team takes the person back, and the server confirms the page to this session.
  addMember.run(teamId, user.id, "editor");
  await vi.waitFor(
    async () => {
      await engineAgain.sync();
      expect((await held(second)).holds).toEqual([]);
    },
    { timeout: 20_000, interval: 500 },
  );
}, 60_000);

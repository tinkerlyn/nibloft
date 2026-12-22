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
 * The app's own sync wiring against a local Nibloft server, for an account deleted in the browser. The server sends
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
  await state.client.initialize();
  const app = { appendDocumentUpdate, client: state.client, manager: state.manager, files, native, stop: native.startAccountSync() };
  cleanup.push(() => app.stop());
  return app;
}

it("keeps everything locked and erases it only when asked, through a full disk and two relaunches", async () => {
  const server = await deletionServer();
  cleanup.push(() => server.close());
  state.dir = await mkdtemp(join(tmpdir(), "nibloft-deleted-account-"));
  cleanup.push(() => removeTestTempDir(state.dir));

  let catalog = JSON.stringify({ version: 1, profiles: [], accounts: [] });
  let diskFull = false;
  const keychain = new Map();
  const deletions = [];
  const deps = {
    vault: {
      loadCatalog: async () => decodeCatalog(catalog),
      saveCatalog: async (value) => {
        if (diskFull) throw new Error("Injected catalog save failure");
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
  const entry = () => decodeCatalog(catalog).accounts[0];

  // Sign in, and sync a page of the person's own.
  const user = await server.user();
  const browser = new Map();
  expect((await server.send("/api/auth/login", { browser, body: { email: user.email, password: user.password } })).status).toBe(200);
  const { workspaces } = (await server.send("/api/workspaces", { method: "GET", browser })).data;
  const created = await server.send("/api/pages", { browser, body: { workspaceId: workspaces[0].id, title: "Own page", parentId: null } });
  expect(created.status, JSON.stringify(created.data)).toBe(200);
  const pageId = created.data.page.id;

  const first = await launch(deps);
  const profile = await first.client.connectServer(server.issuer);
  const authorization = await first.client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const cookies = Array.from(browser, ([key, value]) => key + "=" + value).join("; ");
  const identity = await first.client.completeAuthorization(authorization.handle, await server.approve(authorization.authorizeUrl, cookies));
  const partition = { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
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
  diskFull = true;
  const deleted = await server.send("/api/auth/me", { method: "DELETE", browser, body: { password: user.password } });
  expect(deleted.status, JSON.stringify(deleted.data)).toBe(200);
  await first.client.checkAccount(identity).catch(() => undefined);
  await expect(first.client.checkAccount(identity)).rejects.toMatchObject({ code: "needs_sign_in" });
  await vi.waitFor(() => expect(keychain.get(accountKey(identity))).toMatchObject({ deletion: "confirmed" }), { timeout: 10_000 });
  expect(entry()).toMatchObject({ status: "active" });
  first.stop();
  await replica.close();
  first.files.invalidate();

  diskFull = false;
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
  diskFull = true;
  await expect(second.native.recoveryAction(identity, (recovery) => recovery.eraseLocked())).rejects.toThrow();
  const directory = join(state.dir, "accounts", await second.files.sha256(accountKey(identity)));
  expect(await second.files.exists(directory)).toBe(false);
  expect(state.journals.get("account")).toMatchObject({ phase: "erase", erased: true, eraseConsent: partition });
  expect(entry()).toBeDefined();
  second.stop();
  second.files.invalidate();

  diskFull = false;
  const third = await launch(deps);
  await vi.waitFor(() => expect(entry()).toBeUndefined());
  await vi.waitFor(() => expect(state.journals.size).toBe(0));
  expect(third.client.getSnapshot().accounts).toEqual([]);
  expect(third.native.getRecoverySnapshot()).toEqual([]);
  expect(deletions).toEqual([]);
}, 60_000);

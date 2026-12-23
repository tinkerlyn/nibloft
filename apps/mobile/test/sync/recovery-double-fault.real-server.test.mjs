import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client } from "../../../server/test/helpers.ts";
import { accountKey } from "../../src/connection/types";
import { startConnectionServers } from "../connection/real-server.mjs";

// What survives a relaunch: the replica directory, the recovery journal file and the connection's
// catalog and credentials. Everything else is rebuilt from the modules on each launch.
const state = vi.hoisted(() => ({
  dir: undefined,
  journals: new Map(),
  client: undefined,
  manager: undefined,
  failDismiss: false,
}));

vi.mock("../../modules/nibloft-core", () => ({
  nibloftCore: {
    replicaList: async () => [],
    dismissDatabaseFile: async () => {
      if (state.failDismiss) throw new Error("Injected native failure");
    },
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "unused", getRandomValues: (bytes) => bytes.fill(7) }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("../../src/account/recovery/native", () => ({
  fileJournal: (key) => ({
    load: async () => structuredClone(state.journals.get(key) ?? null),
    save: async (intent) => {
      state.journals.set(key, structuredClone(intent));
    },
    remove: async () => {
      state.journals.delete(key);
    },
  }),
}));
vi.mock("../../src/connection/runtime", () => ({
  // The app's connection, replaced by a new client on relaunch.
  connection: new Proxy(
    {},
    {
      get: (_, name) => {
        const value = state.client[name];
        return typeof value === "function" ? value.bind(state.client) : value;
      },
    },
  ),
  downloadNetwork: () => ({ available: true }),
  onConnectionPathChanged: () => ({ remove() {} }),
  partitionId: async () => "account",
}));
// The replica manager the current launch made.
vi.mock("../../src/storage/expo", () => ({
  replicaStorage: new Proxy(
    {},
    {
      get: (_, name) => {
        const value = state.manager[name];
        return typeof value === "function" ? value.bind(state.manager) : value;
      },
    },
  ),
  expoReplicaFiles: { root: async () => state.dir, remove: async () => undefined },
}));
vi.mock("../../src/import/native", () => ({ countUnfinishedImports: async () => 0, endImports: async () => {} }));
vi.mock("../../src/notifications/cleanup", () => ({ retireAccountNotifications: async () => {} }));

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** Start the app's modules afresh, as a relaunch does. */
async function launch(deps) {
  vi.resetModules();
  state.dir ??= await mkdtemp(join(tmpdir(), "nibloft-double-fault-"));
  const { ConnectionClient } = await import("../../src/connection/client");
  state.client = new ConnectionClient(deps);
  const { ReplicaManager } = await import("../../src/storage/manager");
  const { nodeFiles, nodeSql } = await import("../storage/node-driver");
  state.manager = new ReplicaManager(nodeSql, nodeFiles(state.dir));
  const native = await import("../../src/sync/native");
  const { replicaStorage } = await import("../../src/storage/expo");
  const { SyncEngine } = await import("../../src/sync");
  const { connectionTransport } = await import("../../src/sync/wire");
  return { client: state.client, native, replicaStorage, SyncEngine, connectionTransport };
}

it("offers the unsent work after relaunch when both the sign-out hook and the catalog save failed", async () => {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  cleanup.push(() => state.dir && removeTestTempDir(state.dir));
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  let catalog = { profiles: [], accounts: [] };
  let catalogUnavailable = false;
  const tokens = new Map();
  const deps = {
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        if (catalogUnavailable) throw new Error("Injected catalog save failure");
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => {
        tokens.set(key, structuredClone(value));
      },
      remove: async (key) => {
        tokens.delete(key);
      },
    },
    transport: local.transport,
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "double-fault" }),
  };

  const first = await launch(deps);
  const profile = await first.client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await first.client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await first.client.completeAuthorization(handle, await instance.approve(authorizeUrl, instance.cookie));
  const replicaIdentity = { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
  // A page made offline is still waiting to be sent.
  const replica = await first.replicaStorage.open(replicaIdentity);
  const engine = first.SyncEngine.open(replica, {
    transport: first.connectionTransport(first.client, identity),
    digest: async (value) => createHash("sha256").update(value).digest(),
    randomBytes,
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const workspaceId = await browser.personalWorkspace();
  await engine.enqueue({
    type: "page.create",
    payload: { id: randomUUID(), workspaceId, title: "Written offline", parentId: null, linkInParent: false },
    base: {},
    dependsOn: [],
  });
  engine.freeze();
  await replica.close();

  // The person signs out. The recovery hook fails, and so does saving the catalog.
  state.failDismiss = true;
  catalogUnavailable = true;
  await first.client.signOut(identity);
  expect(tokens.has(accountKey(identity))).toBe(false);

  // Relaunch with working storage. The catalog on disk still lists the account as signed in.
  state.failDismiss = false;
  catalogUnavailable = false;
  const second = await launch(deps);
  await second.client.initialize();
  expect(second.client.getSnapshot().accounts).toMatchObject([{ state: "needs_sign_in", recoveryPending: "needs_sign_in" }]);
  const stop = second.native.startAccountSync();
  cleanup.push(stop);
  await vi.waitFor(() => expect(second.native.getRecoverySnapshot()).toHaveLength(1), { timeout: 10_000 });

  // The sign-out goes on: the person chooses what happens to the unsent page instead of being asked to sign in.
  expect(second.native.getRecoverySnapshot()).toMatchObject([{ phase: "choice" }]);
  expect(state.journals.get("account")).toMatchObject({ reason: "sign_out", phase: "choice" });
  const reopened = await second.replicaStorage.open(replicaIdentity);
  cleanup.push(() => reopened.close());
  expect(await reopened.read("SELECT json_extract(command, '$.payload.title') AS title, state FROM sync_outbox")).toEqual([
    { title: "Written offline", state: "queued" },
  ]);
}, 60_000);

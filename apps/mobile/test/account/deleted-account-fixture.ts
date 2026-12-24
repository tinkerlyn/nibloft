import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { AccountDeletion, deletionPath } from "../../src/account/deletion/flow";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { decodeCatalog } from "../../src/connection/catalog";
import { ConnectionClient } from "../../src/connection/client";
import type { Credentials } from "../../src/connection/credentials";
import { ConnectionError } from "../../src/connection/errors";
import type { WireRequest, WireResponse } from "../../src/connection/http";
import { accountKey, type AccountIdentity, type DeletedAccountRecoveryReason } from "../../src/connection/types";
import { recoveryUpdate } from "../../src/document/edit/access";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { appendDocumentUpdate, type Replica } from "../../src/storage";
import type { ReplicaFiles } from "../../src/storage/driver";
import { ReplicaManager } from "../../src/storage/manager";
import { replaceCatalog } from "../../src/sync/catalog";
import { pendingSyncWork } from "../../src/sync/outbox";
import { nodeFiles, nodeSql } from "../storage/node-driver";

export const issuer = "https://notes.example.test";
export const instanceId = "1".repeat(32);
export const account: AccountIdentity = { issuer, instanceId, userId: "deleted-account" };
export const neighbour: AccountIdentity = { ...account, userId: "other-account" };
export const email = "person@example.test";
const discovery = {
  issuer,
  instanceId,
  contractVersion: 1,
  minContractVersion: 1,
  version: "1.0.0",
  oauthMetadataUrl: issuer + "/.well-known/oauth-authorization-server",
  sourceCodeUrl: "https://code.example.test/nibloft",
  branding: { name: "Nibloft", logoUrl: null },
  operations: { sessions: { signIn: true, refresh: true, revoke: true, password: true } },
  pageTypes: { supported: ["document"], creatable: ["document"] },
  oauthClient: { clientId: "nibloft-ipad", redirectUris: ["nibloft://oauth/callback"] },
};
export const json = (status: number, body: unknown): WireResponse => ({ status, headers: {}, body: JSON.stringify(body) });

const generation = "a".repeat(32);
export const session = "device-session";
export const sidebar: MobileCatalogEntry = { type: "sidebar", hidden: [], homePageId: "own-page", inboxPageId: null, captureTargetPageId: null };
const team = { type: "space", id: "team", name: "Team", kind: "shared", icon: null, role: "editor", order: 0 } as const;
export const teamPage = {
  type: "page",
  id: "team-page",
  workspaceId: team.id,
  kind: "page",
  pageType: "document",
  title: "Team document",
  role: "editor",
  position: 0,
  icon: null,
  parentId: null,
  tree: null,
} as const;
export const ownPage = { ...teamPage, id: "own-page", workspaceId: "personal", role: "full" } as const;
export const watermark = (frames: MobileCatalogEntry[], seq: string) => ({ incarnation: generation, seq, frameCount: frames.length, proof: "a".repeat(43) });
export const lockedBytes = recoveryUpdate("Locked team typing");

export const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const work of cleanup.splice(0).reverse()) await work();
});

export const pagePath = "/api/mobile/v1/any-other-route";
export type Answer = (request: WireRequest) => WireResponse | Promise<WireResponse>;
export const signedIn: Answer = () => json(200, { user: { id: account.userId, name: "Person", email }, session: { id: "device" } });
const deleted: Answer = () => json(200, { ok: true, purgeLocalData: true });
export const deletedSession: Answer = () => json(401, { error: "session_revoked", reason: "account_deleted" });
export const revokedSession: Answer = () => json(401, { error: "session_revoked" });
export const deletedGrant: Answer = () => json(400, { error: "invalid_grant", error_reason: "session_revoked", reason: "account_deleted" });
export const expiredAccess: Answer = () => json(401, { error: "access_token_expired" });
export const unanswered: Answer = () => {
  throw new ConnectionError("timeout", { delivery: "unknown" });
};
export const injected = () => Promise.reject(new Error("Injected storage failure"));

/** One iPad with two accounts on one server. `launch` starts the app again on the same files, catalog and Keychain. */
export async function ipad() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-locked-erase-"));
  cleanup.push(() => removeTestTempDir(root));
  let catalog = JSON.stringify({
    version: 1,
    profiles: [{ profile: { issuer, instanceId, contractVersion: 1, descriptor: discovery }, retired: false }],
    accounts: [account, neighbour].map((identity) => ({ identity, status: "active" })),
  });
  const keychain = new Map<string, Credentials>(
    [account, neighbour].map((identity) => [
      accountKey(identity),
      { accessToken: "access-" + identity.userId, refreshToken: "refresh-" + identity.userId, tokenUrl: issuer + "/api/oauth/token" },
    ]),
  );
  const journals = new Map<string, string>();
  const unexpected: Answer = (request) => {
    throw new Error("Unexpected request to " + request.url);
  };
  const server = { delete: deleted, session: signedIn, token: unexpected, page: unexpected };
  /** While set, that step fails: writing the catalog file or a credential, removing a credential, or reading the recovery journal. */
  const broken = { catalog: false, keychain: false, retire: false, journal: false };
  const requests: { path: string; bearer?: string }[] = [];
  let now = 1_000_000;

  /** `fault` replaces storage steps, and `stopAt` is where this run's recovery journal fails. */
  function launch(fault: Partial<ReplicaFiles> = {}, stopAt?: "saving that the data is gone" | "removing the journal") {
    const files = nodeFiles(root);
    const manager = new ReplicaManager(nodeSql, { ...files, ...fault });
    manager.registerUnsentWork(pendingSyncWork);
    const client = new ConnectionClient({
      vault: {
        loadCatalog: async () => decodeCatalog(catalog),
        saveCatalog: async (value) => {
          if (broken.catalog) await injected();
          catalog = JSON.stringify(value);
        },
        read: async (key) => structuredClone(keychain.get(key) ?? null),
        write: async (key, value) => {
          if (broken.keychain) await injected();
          keychain.set(key, structuredClone(value));
        },
        remove: async (key) => {
          if (broken.retire) await injected();
          keychain.delete(key);
        },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
      },
      transport: async (request) => {
        const { pathname } = new URL(request.url);
        requests.push({ path: pathname, bearer: request.headers?.authorization });
        if (pathname === "/api/mobile/discovery") return json(200, discovery);
        if (pathname === deletionPath && request.method === "DELETE") return server.delete(request);
        if (pathname.endsWith("/sessions/current")) return server.session(request);
        if (pathname === "/api/oauth/revoke") return json(200, {});
        if (pathname === "/api/oauth/token") return server.token(request);
        if (pathname === pagePath) return server.page(request);
        if (pathname === "/.well-known/oauth-authorization-server")
          return json(200, { issuer, authorization_endpoint: issuer + "/oauth/authorize", token_endpoint: issuer + "/api/oauth/token" });
        if (pathname.endsWith("/sessions/password"))
          return json(200, { access_token: "new-access", refresh_token: "new-refresh", token_type: "Bearer", expires_in: 720 });
        return unexpected(request);
      },
      crypto: { randomToken: () => "token", pkceChallenge: async () => "challenge" },
      clock: () => ({ wallMs: now, elapsedMs: now, bootId: "boot" }),
      jitter: () => 0,
      delay: async () => {},
    });
    const flows = new Map<string, AccountRecovery>();
    const recovery = (identity: AccountIdentity, confirmed = () => client.confirmsAccountDeletion(identity)) => {
      const key = accountKey(identity);
      const flow =
        flows.get(key) ??
        new AccountRecovery(
          manager,
          stored(identity),
          {
            load: async () => {
              if (broken.journal) await injected();
              return JSON.parse(journals.get(key) ?? "null") as RecoveryIntent | null;
            },
            save: async (intent) => {
              if (stopAt === "saving that the data is gone" && intent.erased) await injected();
              journals.set(key, JSON.stringify(intent));
            },
            remove: async () => {
              if (stopAt === "removing the journal") await injected();
              journals.delete(key);
            },
          },
          confirmed,
          () => client.finishAccountDeletion(identity),
        );
      flows.set(key, flow);
      return flow;
    };
    const replicas = new Map<string, Replica>();
    const open = async (identity: AccountIdentity) => {
      const replica = await manager.open(stored(identity));
      replicas.set(accountKey(identity), replica);
      return replica;
    };
    client.configureAccountRecovery(
      async (identity, reason) => recovery(identity).begin(reason, await open(identity)),
      (identity) => recovery(identity).settledAtLockedChoice(),
    );
    const deletion = new AccountDeletion(
      client,
      async (identity: AccountIdentity, reason: DeletedAccountRecoveryReason) => {
        await recovery(identity).begin(reason);
        return recovery(identity).finish();
      },
      () => now,
    );
    const quit = async () => {
      for (const replica of replicas.values()) await replica.close();
      files.invalidate();
    };
    cleanup.push(quit);
    return {
      client,
      manager,
      recovery,
      open,
      deletion,
      quit,
      async deleteAccount() {
        const review = await deletion.open(account, new AbortController().signal);
        return review.submit({
          typed: email,
          selected: () => account,
          online: () => true,
          authenticate: async () => {},
          signal: new AbortController().signal,
        });
      },
    };
  }

  return {
    launch,
    server,
    broken,
    requests,
    keychain,
    journals,
    catalogText: () => catalog,
    files: nodeFiles(root),
    advance: (ms: number) => (now += ms),
    entry: (identity: AccountIdentity) => decodeCatalog(catalog).accounts.find((candidate) => accountKey(candidate.identity) === accountKey(identity)),
    editEntry(change: Record<string, unknown>) {
      const value = JSON.parse(catalog) as { accounts: { identity: AccountIdentity }[] };
      value.accounts = value.accounts.map((candidate) => (candidate.identity.userId === account.userId ? { ...candidate, ...change } : candidate));
      catalog = JSON.stringify(value);
    },
    async directory(identity: AccountIdentity) {
      return join(root, "accounts", await nodeFiles(root).sha256(accountKey(identity)));
    },
    async tombstones() {
      return nodeFiles(root)
        .list(join(root, "tombstones"))
        .catch(() => []);
    },
  };
}
export type Ipad = Awaited<ReturnType<typeof ipad>>;
export type App = ReturnType<Ipad["launch"]>;

/** Signs in with the password form. The server's session answer decides whose account it is. */
export async function signIn(app: App, expectedAccount: AccountIdentity = account) {
  await app.client.initialize();
  const { profile } = app.client.getSnapshot().profiles[0]!;
  return app.client.passwordSignIn(profile, { email, password: "a password", appVersion: "1.0.0", expectedAccount });
}

/** A sign-in that expected another account and finds the deleted one: the server has it again, and nobody signs in. */
export async function disprove(app: App) {
  await expect(signIn(app, neighbour)).rejects.toMatchObject({ code: "identity_mismatch" });
}

export function stored(identity: AccountIdentity) {
  return { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
}

/** Text typed in a team page whose access ended before it was sent, and optionally text that is still the person's own. */
export async function lockTeamEdit(app: App, identity: AccountIdentity, ownText = false) {
  const replica = await app.open(identity);
  const before: MobileCatalogEntry[] = [teamPage, ownPage, team, sidebar];
  const after: MobileCatalogEntry[] = [ownPage, sidebar];
  await replaceCatalog(replica, session, watermark(before, "1"), before, 1_000);
  await replica.write(function* (tx) {
    yield* appendDocumentUpdate(tx, { pageId: teamPage.id, operationId: "locked", bytes: lockedBytes, origin: "local" });
    if (ownText) yield* appendDocumentUpdate(tx, { pageId: ownPage.id, operationId: "own", bytes: recoveryUpdate("Own typing"), origin: "local" });
  });
  await replaceCatalog(replica, session, watermark(after, "2"), after, 2_000);
  expect(await lockedWork(app, identity)).toEqual({ holds: [teamPage.id], bytes: [lockedBytes] });
}

export async function lockedWork(app: App, identity: AccountIdentity) {
  const replica = await app.open(identity);
  const holds = await replica.read<{ page_id: string }>("SELECT page_id FROM document_edit_holds");
  const updates = await replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local'", [teamPage.id]);
  return { holds: holds.map(({ page_id }) => page_id), bytes: updates.map(({ bytes }) => bytes) };
}
export const stillLocked = { holds: [teamPage.id], bytes: [lockedBytes] };

/** The account is deleted, the server confirmed it, and the locked edit is what recovery waits on. */
export async function deletedWithLockedEdit(ownText = false) {
  const device = await ipad();
  const app = device.launch();
  await lockTeamEdit(app, account, ownText);
  await lockTeamEdit(app, neighbour);
  expect(await app.deleteAccount()).toBe("recovery");
  return { device, app };
}

export async function expectErased(device: Ipad, app: App) {
  expect(await device.files.exists(await device.directory(account))).toBe(false);
  expect(device.journals.has(accountKey(account))).toBe(false);
  expect(await device.tombstones()).toEqual([]);
  expect(await lockedWork(app, neighbour)).toEqual(stillLocked);
  expect(device.entry(neighbour)).toMatchObject({ status: "active" });
  expect(device.keychain.has(accountKey(neighbour))).toBe(true);
}

/** The ways this iPad hears that its account was deleted on the web or another device. */
export const sources: [string, (device: Ipad, app: App) => Promise<unknown>][] = [
  [
    "the session check",
    (device, app) => {
      device.server.session = deletedSession;
      return app.client.checkAccount(account);
    },
  ],
  [
    "a token refresh",
    (device, app) => {
      device.server.session = expiredAccess;
      device.server.token = deletedGrant;
      return app.client.checkAccount(account);
    },
  ],
  [
    "another request, checked with the session",
    (device, app) => {
      device.server.page = deletedSession;
      device.server.session = deletedSession;
      return app.client.forAccount(account).request(pagePath);
    },
  ],
];

/** Resumes recovery as sync/native.ts does at launch and after the account's state changed. */
export async function settle(app: App) {
  await app.client.initialize();
  await app.client.settleAccountDeletion(account);
  const entry = app.client.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === accountKey(account));
  if (entry?.recoveryPending) {
    await app.recovery(account).begin(entry.recoveryPending, await app.open(account));
    await app.client.acknowledgeAccountRecovery(account, entry.recoveryPending);
  }
  return app.recovery(account).finish();
}

export async function deletedElsewhere(hear = sources[0]![1], ownText = false) {
  const device = await ipad();
  device.server.delete = vi.fn(device.server.delete);
  const app = device.launch();
  await lockTeamEdit(app, account, ownText);
  await lockTeamEdit(app, neighbour);
  await expect(hear(device, app)).rejects.toMatchObject({ code: "session_revoked", details: { endedBecause: "account_deleted" } });
  expect(await settle(app)).toBe(false);
  return { device, app };
}

/** Nothing can be erased, and the locked edit is as it was. */
export async function expectUnconfirmed(device: Ipad, app: App) {
  await settle(app);
  const recovery = app.recovery(account);
  expect(device.entry(account)?.deletedElsewhere).toBeUndefined();
  expect(await app.client.confirmsAccountDeletion(account)).toBe(false);
  expect(await recovery.reviewErase()).toBe(false);
  await expect(recovery.eraseLocked()).rejects.toThrow("Review erasing");
  const eraseLocked = () => app.client.confirmsAccountDeletion(account);
  await expect(app.manager.delete(stored(account), { eraseLocked, discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
  expect(await lockedWork(app, account)).toEqual(stillLocked);
}

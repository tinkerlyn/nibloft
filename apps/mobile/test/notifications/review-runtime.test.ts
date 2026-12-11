// Coordinator tests using the real replica and mocked native and connection layers.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import type { PushState } from "../../src/notifications/enrollment";
import type { Replica } from "../../src/storage/replica";

const { messages } = fixtures;
const h = vi.hoisted(() => ({
  extra: {} as Record<string, unknown>,
  snapshot: { ready: true, profiles: [], accounts: [] } as {
    ready: boolean;
    profiles: unknown[];
    accounts: { identity: { issuer: string; instanceId: string; userId: string }; state: string; recoveryPending?: string; deletionIntent?: string }[];
  },
  auth: "undetermined" as string,
  foreground: true,
  tokenUnavailable: false,
  sessionIds: new Map<string, string>(),
  hooks: new Map<string, () => void>(),
  createdKeys: 0,
  calls: [] as string[],
  events: [] as Record<string, string>[],
  workListener: undefined as undefined | (() => void),
  posted: new Map<string, { title: string; body: string }>(),
  local: new Set<string>(),
  keys: new Map<string, string>(),
  vault: new Map<string, string>(),
  manager: undefined as undefined | { open(identity: unknown): Promise<unknown> },
  discovery: "{}",
  server: undefined as undefined | ((user: string, method: string, path: string, body?: string) => { status: number; body: string }),
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return h.foreground ? "active" : "background";
    },
    addEventListener: () => ({ remove() {} }),
  },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.0", ios: { buildNumber: "1" }, extra: h.extra } } }));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async (_a: string, value: string) => createHash("sha256").update(value).digest("hex"),
}));
vi.mock("../../modules/connection-keychain", () => ({
  connectionKeychain: {
    readCredential: async (k: string) => h.vault.get(k) ?? null,
    writeCredential: async (k: string, v: string) => void h.vault.set(k, v),
    removeCredential: async (k: string) => void h.vault.delete(k),
  },
}));
vi.mock("../../modules/notifications", () => ({
  notifications: {
    addListener: (_e: string, l: () => void) => {
      h.workListener = l;
      return { remove() {} };
    },
    authorization: async () => h.auth,
    requestAuthorization: async () => void h.calls.push("os:requestAuthorization"),
    isForeground: async () => h.foreground,
    register: async () => void h.calls.push("os:registerForRemoteNotifications"),
    token: async () => (h.tokenUnavailable ? { status: "unavailable" } : { value: "dG9rZW4tdG9rZW4tdG9rZW4tdG9rZW4tdG9rZW4tdG9rZW4" }),
    drain: async () => h.events.splice(0),
    completeBackground: async () => h.hooks.get("completeBackground")?.(),
    schedule: async (id: string, title: string, body: string, due: number | null) => {
      if (due) h.local.add(id);
      else h.posted.set(id, { title, body });
    },
    scheduled: async () => {
      h.hooks.get("scheduled")?.();
      return [...h.local];
    },
    delivered: async () => [...h.posted.keys()].map((id) => ({ id })),
    removeScheduled: async (ids: string[]) => ids.forEach((id) => h.local.delete(id)),
    removeDelivered: async (ids: string[]) => ids.forEach((id) => h.posted.delete(id)),
    setSuppressed: async () => undefined,
    ensureKey: async (slot: string) => {
      if (!h.keys.has(slot)) {
        h.createdKeys++;
        h.keys.set(slot, h.createdKeys === 1 ? messages.prepare.installationId : messages.intent.instanceHandle);
      }
      return h.keys.get(slot)!;
    },
    readKey: async (slot: string) => h.keys.get(slot) ?? null,
    deleteKey: async (slot: string) => void h.keys.delete(slot),
    sign: async () => {
      h.hooks.get("sign")?.();
      return "A".repeat(86);
    },
    hmac: async () => "A".repeat(43),
  },
}));
vi.mock("../../src/connection/runtime", () => ({
  connection: {
    getSnapshot: () => h.snapshot,
    initialize: async () => undefined,
    checkServerProfile: async () => undefined,
    subscribe: () => () => undefined,
    subscribeAuthorization: () => () => undefined,
    pinAccount: async (identity: { userId: string }) => ({
      requestPush: async (method: string, path: string, body?: string) => {
        h.calls.push(`server:${identity.userId} ${method} ${path}`);
        h.hooks.get(path)?.();
        const r = h.server?.(identity.userId, method, path, body) ?? { status: 503, body: '{"status":"unavailable"}' };
        return { ...r, headers: {} };
      },
      request: async (path: string) => {
        h.calls.push(`server:${identity.userId} GET ${path}`);
        return {
          notModified: false,
          status: 200,
          data: { session: { id: h.sessionIds.get(identity.userId) ?? "session-" + identity.userId }, user: { id: identity.userId } },
        };
      },
    }),
  },
  nativeWireTransport: async (request: { url: string; method: string }) => {
    const path = new URL(request.url).pathname;
    h.calls.push(`relay ${request.method} ${path}`);
    if (path === "/discovery") return { status: 200, body: h.discovery, headers: {} };
    if (path === "/v1/nonce") return { status: 200, body: JSON.stringify(messages.nonceIssued), headers: {} };
    return { status: 503, body: "{}", headers: {} };
  },
  onConnectionPathChanged: () => ({ remove() {} }),
  partitionId: async (identity: { issuer: string; instanceId: string; userId: string }) =>
    createHash("sha256")
      .update(JSON.stringify([identity.issuer, identity.instanceId, identity.userId]))
      .digest("hex"),
}));
vi.mock("../../src/storage/expo", () => ({
  replicaStorage: { open: (identity: unknown) => h.manager!.open(identity) },
  expoReplicaFiles: { exists: async () => false, root: async () => "/root" },
}));
vi.mock("../../src/sync/native", () => ({ openAccountSync: async () => ({ readPageTree: async () => ({}) }) }));
vi.mock("../../src/sidebar/model", () => ({ indexCatalog: () => ({ pages: new Map([["page", { title: "Secret page title" }]]) }) }));

const relayOrigin = "https://relay.example.test";
const A = { issuer: "https://one.example.test", instanceId: messages.intent.instanceId, userId: "alice" };
const B = { issuer: "https://two.example.test", instanceId: "fedcba9876543210fedcba9876543210", userId: "bob" };
const profileFor = (identity: typeof A, push = true, origin = relayOrigin) => ({
  state: "online",
  profile: {
    issuer: identity.issuer,
    instanceId: identity.instanceId,
    contractVersion: 1,
    descriptor: { operations: push ? { push: { registration: true, contractVersion: 1, relayOrigin: origin } } : {} },
  },
});
let root: string;
const settle = async (ms = 400) => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, ms / 8));
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "push-runtime-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  vi.resetModules();
  const { ReplicaManager } = await import("../../src/storage/manager");
  const { nodeFiles, nodeSql } = await import("../storage/node-driver");
  h.manager = new ReplicaManager(nodeSql, nodeFiles(await mkdtemp(join(root, "t-"))));
  const contract = await import("../../src/notifications/contract");
  h.discovery = JSON.stringify(contract.PUSH_VERSION_RANGE);
  for (const key of Object.keys(h.extra)) delete h.extra[key];
  h.auth = "undetermined";
  h.foreground = true;
  h.tokenUnavailable = false;
  h.sessionIds.clear();
  h.hooks.clear();
  h.createdKeys = 0;
  h.calls.length = 0;
  h.posted.clear();
  h.local.clear();
  h.keys.clear();
  h.vault.clear();
  h.events.length = 0;
  h.server = undefined;
  h.snapshot = {
    ready: true,
    profiles: [profileFor(A), profileFor(B)],
    accounts: [
      { identity: A, state: "online" },
      { identity: B, state: "online" },
    ],
  };
});

it("unconfigured builds show their own status and cannot request permission or send push traffic", async () => {
  for (const key of Object.keys(h.extra)) delete h.extra[key];
  h.auth = "undetermined";
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  await settle();
  await runtime.loadNotificationSettings(A);
  await runtime.changeCategory(A, "mention", true);
  await settle();
  stop();
  expect(runtime.readSettings(A)).toMatchObject({ status: "buildUnavailable", categories: [] });
  expect(h.calls).not.toContain("os:requestAuthorization");
  expect(h.calls.filter((c) => c.startsWith("relay") || c.includes("/push") || c.includes("/registration"))).toEqual([]);
});

it("configured build: nothing reaches server push routes or relay before consent; then only the consenting account", async () => {
  h.extra.push = { relayOrigin, topic: "dev.nibloft.ipad", environment: "sandbox" };
  h.auth = "authorized";
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  await settle();
  const before = [...h.calls];
  await runtime.changeCategory(A, "mention", true);
  await settle(800);
  stop();
  expect(before.filter((c) => c.startsWith("relay") || c.startsWith("server:"))).toEqual([]);
  expect(h.calls.some((c) => c.startsWith("server:bob"))).toBe(false);
  expect(h.calls).toContain("server:alice GET /registration");
});

it("taps: a local alert for A opens A only after A's session check; after A signs out the tap sends no handle", async () => {
  h.extra.push = { relayOrigin, topic: "dev.nibloft.ipad", environment: "sandbox" };
  h.auth = "authorized";
  const { pushStore } = await import("../../src/notifications/store");
  const { partitionId } = await import("../../src/connection/runtime");
  const { alertId } = await import("../../src/notifications/delivery");
  const partitionA = await partitionId(A);
  const replicaA = (await h.manager!.open({ canonicalOrigin: A.issuer, instanceId: A.instanceId, accountId: A.userId })) as never;
  await pushStore(replicaA).write({
    categories: ["mention"],
    installationId: messages.prepare.installationId,
    sessionId: "session-alice",
    sender: messages.intent.instanceHandle,
    receipt: messages.capability as never,
    status: "active",
  });
  h.vault.set(
    "notification-bindings-v1",
    JSON.stringify([{ partition: partitionA, installationId: messages.prepare.installationId, sender: messages.intent.instanceHandle, relayOrigin }]),
  );
  const now = Math.floor(Date.now() / 1000);
  const event = { eventHandle: messages.alert.eventHandle, kind: "mention", occurredAt: now - 5, destination: { pageId: "page", mentionId: "m1" } };
  h.server = (_user, method, path) =>
    path === "/pending"
      ? { status: 200, body: JSON.stringify({ events: [event] }) }
      : path === "/resolve"
        ? { status: 200, body: JSON.stringify(event) }
        : path === "/registration" && method === "GET"
          ? {
              status: 200,
              body: JSON.stringify({
                status: "active",
                available: true,
                categories: ["mention"],
                installationId: messages.prepare.installationId,
                receipt: messages.capability,
                renewAt: null,
              }),
            }
          : { status: 404, body: "{}" };
  const runtime = await import("../../src/notifications/runtime");
  const taps: unknown[] = [];
  runtime.subscribeNotificationTaps((tap) => taps.push(tap));
  const stop = runtime.startNotifications();
  await settle(800);
  const id = alertId(partitionA, "mention:m1");
  expect(h.posted.get(id)).toEqual({ title: "You were mentioned", body: "Open Nibloft to view the notification." });
  h.events.push({ kind: "tapLocal", id });
  h.workListener?.();
  await settle(600);
  expect(taps.at(-1)).toMatchObject({ account: A, event: { destination: event.destination } });
  h.sessionIds.set("alice", "different-session");
  const changed = h.calls.length;
  h.events.push({ kind: "tapLocal", id });
  h.workListener?.();
  await settle(400);
  expect(taps.at(-1)).toEqual({ failure: "sessionEnded" });
  expect(h.calls.slice(changed).filter((entry) => entry.includes("/resolve"))).toEqual([]);
  // A signs out (recovery not yet run); tap the same alert again.
  h.snapshot = {
    ...h.snapshot,
    accounts: [
      { identity: A, state: "signed_out" },
      { identity: B, state: "online" },
    ],
  };
  const mark = h.calls.length;
  h.events.push({ kind: "tapLocal", id });
  h.workListener?.();
  await settle(600);
  stop();
  expect(h.calls.slice(mark).some((c) => c.includes("/resolve"))).toBe(false);
  expect(taps.at(-1)).toEqual({ failure: "sessionEnded" });
  expect(h.posted.has(id)).toBe(false);
  expect(JSON.parse(h.vault.get("notification-bindings-v1") ?? "[]")).toEqual([expect.objectContaining({ retiring: true, serverDone: true })]);
  await (replicaA as { close(): Promise<void> }).close();
});

function enableBuild() {
  h.extra.push = { relayOrigin, topic: "dev.nibloft.ipad", environment: "sandbox" };
}

async function seedPushState(identity: typeof A, state: PushState) {
  const { pushStore } = await import("../../src/notifications/store");
  const replica = (await h.manager!.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId })) as Replica;
  await pushStore(replica).write(state);
  return replica;
}

it("stops the inbox before fetching pending notifications for a different session", async () => {
  enableBuild();
  h.auth = "authorized";
  h.foreground = false;
  const { capabilityReceiptSchema } = await import("../../src/notifications/contract");
  const { partitionId } = await import("../../src/connection/runtime");
  const partition = await partitionId(A);
  const installationId = messages.prepare.installationId;
  const sender = messages.intent.instanceHandle;
  const replica = await seedPushState(A, {
    categories: ["mention"],
    installationId,
    sender,
    sessionId: "session-alice",
    receipt: capabilityReceiptSchema.parse(messages.capability),
    status: "active",
  });
  h.vault.set("notification-bindings-v1", JSON.stringify([{ partition, installationId, sender, relayOrigin }]));
  const event = {
    eventHandle: messages.alert.eventHandle,
    kind: "mention",
    occurredAt: Math.floor(Date.now() / 1000),
    destination: { pageId: "page", mentionId: "mention" },
  };
  h.server = () => ({ status: 200, body: JSON.stringify({ events: [event] }) });
  // Refresh authorization without a foreground cycle that could retire the binding before the inbox is read.
  const complete = vi.fn();
  h.hooks.set("completeBackground", complete);
  h.events.push({ kind: "remote", payload: "{}", completion: "inbox" });
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await vi.waitFor(() => expect(complete).toHaveBeenCalled(), { timeout: 10_000 });
    expect(await runtime.notificationList(A)).toEqual([event]);
    h.sessionIds.set(A.userId, "different-session");
    const before = h.calls.length;
    expect(await runtime.notificationList(A)).toEqual([]);
    expect(h.calls.slice(before)).toEqual(["server:alice GET /api/mobile/v1/sessions/current"]);
  } finally {
    stop();
    await replica.close();
  }
}, 30_000);

it("keeps a retained reminder preference from restarting registration until consent is renewed", async () => {
  enableBuild();
  h.auth = "authorized";
  const replica = await seedPushState(A, { categories: ["reminder_due"], status: "consentAgain" });
  const reminderPass = vi.fn();
  h.hooks.set("scheduled", reminderPass);
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await vi.waitFor(() => expect(reminderPass).toHaveBeenCalled(), { timeout: 10_000 });
    expect(h.calls).toContain("relay GET /discovery");
    expect(h.calls.filter((call) => call.startsWith("server:alice"))).toEqual([]);
    expect(h.createdKeys).toBe(0);

    await runtime.changeCategory(A, "mention", true);
    await vi.waitFor(() => expect(h.calls).toContain("server:alice GET /registration"), { timeout: 10_000 });
  } finally {
    stop();
    await replica.close();
  }
}, 30_000);

it("keeps the renewed consent prompt when the server stops advertising push", async () => {
  enableBuild();
  h.auth = "authorized";
  const a = await seedPushState(A, { categories: ["reminder_due"], status: "consentAgain" });
  const b = await seedPushState(B, { categories: ["reminder_due"], status: "finishing" });
  const runtime = await import("../../src/notifications/runtime");
  await runtime.loadNotificationSettings(A);
  expect(runtime.readSettings(A).status).toBe("consentAgain");
  h.snapshot.profiles = [profileFor(A, false), profileFor(B, false)];
  const stop = runtime.startNotifications();
  try {
    await vi.waitFor(() => expect(runtime.readSettings(B).status).toBe("serverUnavailable"), { timeout: 10_000 });
    expect(runtime.readSettings(A)).toMatchObject({ status: "consentAgain", categories: ["reminder_due"] });
  } finally {
    stop();
    await Promise.all([a.close(), b.close()]);
  }
}, 30_000);

it("the server's different relay has a distinct off state and never triggers the prompt or network", async () => {
  enableBuild();
  h.snapshot.profiles = [profileFor(A, true, "https://other.example.test")];
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await runtime.loadNotificationSettings(A);
    await runtime.changeCategory(A, "mention", true);
    expect(runtime.readSettings(A)).toMatchObject({ status: "relayMismatch", categories: [] });
    const { pushStore } = await import("../../src/notifications/store");
    const replica = (await h.manager!.open({ canonicalOrigin: A.issuer, instanceId: A.instanceId, accountId: A.userId })) as never;
    expect((await pushStore(replica).read()).categories).toEqual([]);
    await (replica as { close(): Promise<void> }).close();
    expect(h.calls).toEqual([]);
  } finally {
    stop();
  }
});

it("prompts only after a live, consenting profile selects a category and respects later sign-out", async () => {
  enableBuild();
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await settle();
    expect(h.calls).toEqual([]);
    await runtime.changeCategory(A, "mention", true);
    expect(h.calls).toEqual(["os:requestAuthorization"]);
    h.snapshot.accounts[0]!.state = "signed_out";
    await runtime.changeCategory(A, "comment_reply", true);
    expect(h.calls).toEqual(["os:requestAuthorization"]);
  } finally {
    stop();
  }
});

it("an unbound account sees failure when APNs registration fails", async () => {
  enableBuild();
  h.auth = "authorized";
  h.tokenUnavailable = true;
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await runtime.changeCategory(A, "mention", true);
    await vi.waitFor(() => expect(runtime.readSettings(A).status).toBe("setupFailed"));
  } finally {
    stop();
  }
});

it("drops a surviving installation key after a senderless prepare refusal and prepares a fresh key", async () => {
  enableBuild();
  h.auth = "authorized";
  const { partitionId } = await import("../../src/connection/runtime");
  const slot = await partitionId(A);
  h.keys.set(slot, messages.prepare.installationId);
  const installs: string[] = [];
  h.server = (_user, method, path, body) => {
    if (method === "GET" && path === "/registration") return { status: 200, body: JSON.stringify({ status: "unregistered", available: true, categories: [] }) };
    if (path === "/registration/prepare") {
      const { installationId } = JSON.parse(body!);
      installs.push(installationId);
      return installationId === messages.prepare.installationId
        ? { status: 404, body: "{}" }
        : { status: 200, body: JSON.stringify({ ...messages.intent, installationId, expiresAt: Math.floor(Date.now() / 1000) + 600 }) };
    }
    return { status: 503, body: "{}" };
  };
  // The key factory returns the new key on the next generation.
  h.createdKeys = 1;
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await runtime.changeCategory(A, "mention", true);
    await vi.waitFor(() => expect(installs).toEqual([messages.prepare.installationId, messages.intent.instanceHandle]), { timeout: 5000 });
    expect(h.keys.get(slot)).toBe(messages.intent.instanceHandle);
  } finally {
    stop();
  }
});

it("rechecks the live account before prepare after reading server registration", async () => {
  enableBuild();
  h.auth = "authorized";
  h.server = () => ({ status: 200, body: JSON.stringify({ status: "unregistered", available: true, categories: [] }) });
  h.hooks.set("/registration", () => {
    h.snapshot.accounts[0]!.state = "signed_out";
  });
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await runtime.changeCategory(A, "mention", true);
    await vi.waitFor(() => expect(h.calls).toContain("server:alice GET /registration"));
    await settle();
    expect(h.calls).not.toContain("server:alice POST /registration/prepare");
  } finally {
    stop();
  }
});

it("rechecks the relay pin immediately before sending a signed start", async () => {
  enableBuild();
  h.auth = "authorized";
  h.server = (_user, method, path) => {
    if (path === "/registration" && method === "GET") return { status: 200, body: JSON.stringify({ status: "unregistered", available: true, categories: [] }) };
    if (path === "/registration/prepare") return { status: 200, body: JSON.stringify({ ...messages.intent, expiresAt: Math.floor(Date.now() / 1000) + 600 }) };
    return { status: 204, body: "" };
  };
  h.hooks.set("sign", () => {
    h.snapshot.profiles[0] = profileFor(A, true, "https://other.example.test");
  });
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await runtime.changeCategory(A, "mention", true);
    await vi.waitFor(() => expect(h.calls).toContain("relay GET /v1/nonce"));
    await settle();
    expect(h.calls).not.toContain("relay POST /v1/enrollment/start");
  } finally {
    stop();
  }
});

it.each(["recovery", "deletion"] as const)("contains %s before the permission prompt and enrollment requests", async (lock) => {
  enableBuild();
  if (lock === "recovery") h.snapshot.accounts[0]!.recoveryPending = "session_revoked";
  else h.snapshot.accounts[0]!.deletionIntent = "pending";
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await runtime.changeCategory(A, "mention", true);
    await settle();
    expect(h.calls).toEqual([]);
  } finally {
    stop();
  }
});

it.each(["denied", "session changed", "missing receipt", "wrong relay"] as const)("gates pending fetches and banners when %s", async (reason) => {
  enableBuild();
  h.auth = reason === "denied" ? "denied" : "authorized";
  if (reason === "session changed") h.sessionIds.set("alice", "different-session");
  if (reason === "wrong relay") h.snapshot.profiles[0] = profileFor(A, true, "https://other.example.test");
  const { pushStore } = await import("../../src/notifications/store");
  const { partitionId } = await import("../../src/connection/runtime");
  const slot = await partitionId(A);
  const replica = (await h.manager!.open({ canonicalOrigin: A.issuer, instanceId: A.instanceId, accountId: A.userId })) as never;
  await pushStore(replica).write({
    categories: ["mention"],
    installationId: messages.prepare.installationId,
    sessionId: "session-alice",
    sender: messages.intent.instanceHandle,
    receipt: reason === "missing receipt" ? undefined : (messages.capability as never),
    status: "active",
  });
  h.vault.set(
    "notification-bindings-v1",
    JSON.stringify([{ partition: slot, sender: messages.intent.instanceHandle, installationId: messages.prepare.installationId, relayOrigin }]),
  );
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    h.events.push({ kind: "remote", payload: JSON.stringify(messages.alert) });
    h.workListener?.();
    await settle(600);
    expect(h.calls).not.toContain("server:alice POST /pending");
    expect(h.posted.size).toBe(0);
  } finally {
    stop();
    await (replica as { close(): Promise<void> }).close();
  }
});

it("a cold notification tap with a different session ID never sends the handle", async () => {
  enableBuild();
  h.foreground = false;
  h.auth = "authorized";
  h.sessionIds.set("alice", "different-session");
  const { pushStore } = await import("../../src/notifications/store");
  const { partitionId } = await import("../../src/connection/runtime");
  const slot = await partitionId(A);
  const replica = (await h.manager!.open({ canonicalOrigin: A.issuer, instanceId: A.instanceId, accountId: A.userId })) as never;
  await pushStore(replica).write({
    categories: ["mention"],
    installationId: messages.prepare.installationId,
    sessionId: "session-alice",
    sender: messages.intent.instanceHandle,
    receipt: messages.capability as never,
    status: "active",
  });
  h.vault.set(
    "notification-bindings-v1",
    JSON.stringify([{ partition: slot, sender: messages.intent.instanceHandle, installationId: messages.prepare.installationId, relayOrigin }]),
  );
  const runtime = await import("../../src/notifications/runtime");
  const taps = vi.fn();
  const unsubscribe = runtime.subscribeNotificationTaps(taps);
  h.events.push({ kind: "tapRemote", payload: JSON.stringify(messages.alert) });
  const stop = runtime.startNotifications();
  try {
    await vi.waitFor(() => expect(taps).toHaveBeenCalledWith({ failure: "sessionEnded" }));
    expect(h.calls).not.toContain("server:alice POST /resolve");
    expect(h.calls).not.toContain("server:alice POST /pending");
  } finally {
    stop();
    unsubscribe();
    await (replica as { close(): Promise<void> }).close();
  }
});

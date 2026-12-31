import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
// Coordinator tests using the real replica and mocked native and connection layers.
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import type { PushAlertKind } from "../../src/notifications/contract";
import type { PushState } from "../../src/notifications/enrollment";
import type { NotificationTap } from "../../src/notifications/runtime";
import type { Replica } from "../../src/storage/replica";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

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
  reminders: new Map<string, { reminderId: string; pageId: string; dueAt: number }[]>(),
  connectionListeners: new Set<() => void>(),
  reminderListeners: new Map<string, () => void>(),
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
      else {
        h.posted.set(id, { title, body });
        h.hooks.get("posted")?.();
      }
    },
    scheduled: async () => {
      h.hooks.get("scheduled")?.();
      return [...h.local];
    },
    delivered: async () => [...h.posted.keys()].map((id) => ({ id })),
    removeScheduled: async (ids: string[]) => ids.forEach((id) => h.local.delete(id)),
    removeDelivered: async (ids: string[]) => ids.forEach((id) => h.posted.delete(id)),
    setSuppressed: async () => undefined,
    setBadge: async () => undefined,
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
    subscribe: (listener: () => void) => {
      h.connectionListeners.add(listener);
      return () => {
        h.connectionListeners.delete(listener);
      };
    },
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
  replicaStorage: {
    open: (identity: unknown) => {
      h.hooks.get("openReplica")?.();
      return h.manager!.open(identity);
    },
  },
  expoReplicaFiles: { exists: async () => false, root: async () => "/root" },
}));
vi.mock("../../src/sync/native", () => ({
  openAccountSync: async (account: { userId: string }) => ({
    readPageTree: async () => ({}),
    readDownloadedReminders: async () => {
      h.hooks.get("readDownloadedReminders")?.();
      return h.reminders.get(account.userId) ?? [];
    },
    subscribeReminders: (listener: () => void) => {
      h.reminderListeners.set(account.userId, listener);
      return () => {
        h.reminderListeners.delete(account.userId);
      };
    },
    sync: async () => {
      h.hooks.get("reminderSync")?.();
      return { phase: "idle" };
    },
  }),
}));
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
/** Steps the coordinator's own cycle timer: waits until a cycle is scheduled, then lets its delay pass. */
function stepCycles() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const set = globalThis.setTimeout;
  let scheduled = Promise.withResolvers<void>();
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((run: () => void, delay?: number) => {
    scheduled.resolve();
    return set(run, delay);
  });
  onTestFinished(() => {
    timer.mockRestore();
    vi.useRealTimers();
  });
  return async () => {
    await scheduled.promise;
    scheduled = Promise.withResolvers<void>();
    await vi.advanceTimersToNextTimerAsync();
  };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "push-runtime-"));
});
afterAll(async () => {
  await removeTestTempDir(root);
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
  h.reminders.clear();
  h.connectionListeners.clear();
  h.reminderListeners.clear();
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

// Both accounts already have their databases, as on an iPad in use. Creating one runs every migration with full
// syncs, and the coordinator opens both before it posts an alert or answers a tap.
beforeEach(async () => {
  for (const { issuer, instanceId, userId } of [A, B]) await h.manager!.open({ canonicalOrigin: issuer, instanceId, accountId: userId });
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

it("local reminders schedule offline without a push build and clear on selection change and sign-out", async () => {
  h.auth = "authorized";
  h.snapshot.accounts[0]!.state = "offline";
  h.snapshot.accounts[1]!.state = "offline";
  const runtime = await import("../../src/notifications/runtime");
  const { startLocalReminderAlerts } = await import("../../src/reminders/alerts");
  const { partitionId } = await import("../../src/connection/runtime");
  const { alertId } = await import("../../src/notifications/delivery");
  const left = alertId(await partitionId(A), "reminder_due:left");
  const right = alertId(await partitionId(B), "reminder_due:right");
  const dueAt = Math.floor(Date.now() / 1000) + 60;
  h.reminders.set(A.userId, [{ reminderId: "left", pageId: "a", dueAt }]);
  h.reminders.set(B.userId, [{ reminderId: "right", pageId: "b", dueAt }]);
  await runtime.changeCategory(A, "reminder_due", true);
  await runtime.changeCategory(B, "reminder_due", true);
  expect(runtime.readSettings(A).categories).toEqual(["reminder_due"]);
  const stopLeft = startLocalReminderAlerts(A);
  let stopRight: (() => void) | undefined;
  try {
    await vi.waitFor(() => expect([...h.local]).toEqual([left]), { timeout: 10_000 });
    stopLeft?.();
    stopRight = startLocalReminderAlerts(B);
    await vi.waitFor(() => expect([...h.local]).toEqual([right]), { timeout: 10_000 });
    const open = vi.fn();
    h.hooks.set("openReplica", open);
    h.snapshot.accounts[1]!.state = "signed_out";
    for (const listener of h.connectionListeners) listener();
    await vi.waitFor(() => expect([...h.local]).toEqual([]), { timeout: 10_000 });
    expect(open).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
  } finally {
    stopLeft?.();
    stopRight?.();
  }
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
          : // A renewal refused with 404 would end this registration a second later, and take its alert away.
            path === "/registration/prepare"
            ? { status: 503, body: "{}" }
            : { status: 404, body: "{}" };
  const runtime = await import("../../src/notifications/runtime");
  const id = alertId(partitionA, "mention:m1");
  const taps: NotificationTap[] = [];
  let reported = Promise.withResolvers<void>();
  runtime.subscribeNotificationTaps((tap) => {
    taps.push(tap);
    reported.resolve();
  });
  const tapAlert = async () => {
    reported = Promise.withResolvers<void>();
    h.events.push({ kind: "tapLocal", id });
    h.workListener?.();
    // The result is the last thing a tap does, so nothing it asks the server for can come later.
    await reported.promise;
  };
  const posted = new Promise<void>((resolve) => h.hooks.set("posted", resolve));
  // Hold the coordinator's own timers, so that no later cycle runs between the taps however long the steps take.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stop = runtime.startNotifications();
  onTestFinished(() => {
    stop();
    vi.useRealTimers();
  });
  await posted;
  expect(h.posted.get(id)).toEqual({ title: "You were mentioned", body: "Open Nibloft to view the notification." });
  await tapAlert();
  expect(taps).toMatchObject([{ account: A, event: { destination: event.destination } }]);
  h.sessionIds.set("alice", "different-session");
  const changed = h.calls.length;
  await tapAlert();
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
  await tapAlert();
  stop();
  expect(h.calls.slice(mark).some((c) => c.includes("/resolve"))).toBe(false);
  expect(taps.slice(1)).toEqual([{ failure: "sessionEnded" }, { failure: "sessionEnded" }]);
  expect(h.posted.has(id)).toBe(false);
  expect(JSON.parse(h.vault.get("notification-bindings-v1") ?? "[]")).toEqual([expect.objectContaining({ retiring: true, serverDone: true })]);
  await (replicaA as { close(): Promise<void> }).close();
}, 30_000);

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
  const runtime = await import("../../src/notifications/runtime");
  const stop = runtime.startNotifications();
  try {
    await vi.waitFor(() => expect(h.calls).toContain("relay GET /discovery"), { timeout: 10_000 });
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
  const preparedTwice = Promise.withResolvers<void>();
  h.server = (_user, method, path, body) => {
    if (method === "GET" && path === "/registration") return { status: 200, body: JSON.stringify({ status: "unregistered", available: true, categories: [] }) };
    if (path === "/registration/prepare") {
      const { installationId } = JSON.parse(body!);
      installs.push(installationId);
      if (installs.length === 2) preparedTwice.resolve();
      return installationId === messages.prepare.installationId
        ? { status: 404, body: "{}" }
        : { status: 200, body: JSON.stringify({ ...messages.intent, installationId, expiresAt: Math.floor(Date.now() / 1000) + 600 }) };
    }
    return { status: 503, body: "{}" };
  };
  // The key factory returns the new key on the next generation.
  h.createdKeys = 1;
  const runtime = await import("../../src/notifications/runtime");
  const nextCycle = stepCycles();
  onTestFinished(runtime.startNotifications());
  await runtime.changeCategory(A, "mention", true);
  // One cycle retires the refused key, and the one after it prepares the replacement.
  await nextCycle();
  await nextCycle();
  await preparedTwice.promise;
  expect(installs).toEqual([messages.prepare.installationId, messages.intent.instanceHandle]);
  expect(h.keys.get(slot)).toBe(messages.intent.instanceHandle);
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
  const replica = (await h.manager!.open({ canonicalOrigin: A.issuer, instanceId: A.instanceId, accountId: A.userId })) as Replica;
  onTestFinished(() => replica.close());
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
  const tapped = Promise.withResolvers<NotificationTap>();
  onTestFinished(runtime.subscribeNotificationTaps(tapped.resolve));
  h.events.push({ kind: "tapRemote", payload: JSON.stringify(messages.alert) });
  onTestFinished(runtime.startNotifications());
  expect(await tapped.promise).toEqual({ failure: "sessionEnded" });
  expect(h.calls).not.toContain("server:alice POST /resolve");
  expect(h.calls).not.toContain("server:alice POST /pending");
});

it.each([
  ["notification permission", "denied", ["reminder_due"] as const],
  ["reminder consent", "authorized", ["mention"] as const],
])("clears local reminders without %s", async (_label, auth, categories) => {
  h.auth = auth;
  const replica = await seedPushState(A, { categories: [...categories] });
  const { partitionId } = await import("../../src/connection/runtime");
  const { alertId } = await import("../../src/notifications/delivery");
  const { startLocalReminderAlerts } = await import("../../src/reminders/alerts");
  const id = alertId(await partitionId(A), "reminder_due:r");
  h.local.add(id);
  h.reminders.set(A.userId, [{ reminderId: "r", pageId: "page", dueAt: Math.floor(Date.now() / 1000) + 60 }]);
  const stop = startLocalReminderAlerts(A);
  try {
    await vi.waitFor(() => expect(h.local.has(id)).toBe(false), { timeout: 10_000 });
  } finally {
    stop?.();
    await replica.close();
  }
});

it("clears a local reminder when its replica cannot be read and when the watcher stops", async () => {
  h.auth = "authorized";
  const replica = await seedPushState(A, { categories: ["reminder_due"] });
  const { partitionId } = await import("../../src/connection/runtime");
  const { alertId } = await import("../../src/notifications/delivery");
  const { startLocalReminderAlerts } = await import("../../src/reminders/alerts");
  const id = alertId(await partitionId(A), "reminder_due:r");
  h.reminders.set(A.userId, [{ reminderId: "r", pageId: "page", dueAt: Math.floor(Date.now() / 1000) + 60 }]);
  const stop = startLocalReminderAlerts(A);
  try {
    await vi.waitFor(() => expect(h.local.has(id)).toBe(true), { timeout: 10_000 });
    h.hooks.set("readDownloadedReminders", () => {
      throw new Error("Cannot read replica");
    });
    h.reminderListeners.get(A.userId)?.();
    await vi.waitFor(() => expect(h.local.has(id)).toBe(false), { timeout: 10_000 });
    h.hooks.delete("readDownloadedReminders");
    h.reminderListeners.get(A.userId)?.();
    await vi.waitFor(() => expect(h.local.has(id)).toBe(true), { timeout: 10_000 });
    stop?.();
    await vi.waitFor(() => expect(h.local.has(id)).toBe(false), { timeout: 10_000 });
  } finally {
    stop?.();
    await replica.close();
  }
});

it("rejects a completed reminder read after sign-out", async () => {
  const { reminderSource } = await import("../../src/notifications/reminder-source");
  h.reminders.set(A.userId, [{ reminderId: "r", pageId: "page", dueAt: Math.floor(Date.now() / 1000) + 60 }]);
  h.hooks.set("readDownloadedReminders", () => {
    h.snapshot.accounts[0]!.state = "signed_out";
  });
  expect(await reminderSource(A).read()).toEqual([]);
});

it.each(["recoveryPending", "deletionIntent"] as const)("fences reminder reads during %s", async (field) => {
  const { reminderSource } = await import("../../src/notifications/reminder-source");
  h.snapshot.accounts[0]![field] = "confirmed";
  h.reminders.set(A.userId, [{ reminderId: "r", pageId: "page", dueAt: Math.floor(Date.now() / 1000) + 60 }]);
  expect(await reminderSource(A).read()).toEqual([]);
});

it("resolves a tapped local alert to missing once the page is no longer readable", async () => {
  h.auth = "authorized";
  h.snapshot.accounts[0]!.state = "offline";
  h.reminders.set(A.userId, [{ reminderId: "revoked", pageId: "page", dueAt: Math.floor(Date.now() / 1000) }]);
  h.hooks.set("reminderSync", () => {
    h.reminders.delete(A.userId);
  });
  const runtime = await import("../../src/notifications/runtime");
  const { partitionId } = await import("../../src/connection/runtime");
  const { alertId } = await import("../../src/notifications/delivery");
  const tapped = vi.fn();
  const unsubscribe = runtime.subscribeNotificationTaps(tapped);
  const stop = runtime.startNotifications();
  try {
    h.events.push({ kind: "tapLocal", id: alertId(await partitionId(A), "reminder_due:revoked"), reminder: "1" });
    h.workListener?.();
    await vi.waitFor(() => expect(tapped).toHaveBeenCalledWith({ failure: "missing", account: A }), { timeout: 10_000 });
  } finally {
    unsubscribe();
    stop();
  }
});

it("coalesces a burst of reminder replica events before reading the account", async () => {
  h.auth = "authorized";
  const replica = await seedPushState(A, { categories: ["reminder_due"] });
  const { startLocalReminderAlerts } = await import("../../src/reminders/alerts");
  const opened = vi.fn();
  h.reminders.set(A.userId, [{ reminderId: "r", pageId: "page", dueAt: Math.floor(Date.now() / 1000) + 60 }]);
  const stop = startLocalReminderAlerts(A);
  try {
    await vi.waitFor(() => expect(h.local.size).toBe(1), { timeout: 10_000 });
    await settle(200);
    h.hooks.set("openReplica", opened);
    const refresh = h.reminderListeners.get(A.userId)!;
    for (let i = 0; i < 20; i++) refresh();
    expect(opened).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await settle(200);
    expect(opened).toHaveBeenCalledOnce();
  } finally {
    stop?.();
    await replica.close();
  }
});

/** An iPad that is registered, and what its server says of it. */
async function registeredPad(state: Partial<PushState>, registration: Record<string, unknown>) {
  enableBuild();
  h.auth = "authorized";
  const { capabilityReceiptSchema } = await import("../../src/notifications/contract");
  const { partitionId } = await import("../../src/connection/runtime");
  const installationId = messages.prepare.installationId;
  const sender = messages.intent.instanceHandle;
  const receipt = capabilityReceiptSchema.parse(messages.capability);
  const partition = await partitionId(A);
  h.keys.set(partition, installationId);
  h.vault.set("notification-bindings-v1", JSON.stringify([{ partition, installationId, sender, relayOrigin }]));
  const replica = await seedPushState(A, {
    categories: [],
    defaults: 1,
    installationId,
    sender,
    sessionId: "session-alice",
    receipt,
    status: "active",
    ...state,
  });
  const there: Record<string, unknown> = { status: "active", available: true, installationId, receipt: messages.capability, renewAt: null, ...registration };
  const patches: PushAlertKind[][] = [];
  h.server = (_user, method, path, body) => {
    if (path !== "/registration") return { status: 503, body: "{}" };
    if (method === "PATCH") patches.push((there.categories = JSON.parse(body!).categories));
    return { status: method === "DELETE" ? 204 : 200, body: JSON.stringify(there) };
  };
  const { pushStore } = await import("../../src/notifications/store");
  const runtime = await import("../../src/notifications/runtime");
  onTestFinished(runtime.startNotifications());
  return { runtime, patches, there, read: () => pushStore(replica).read() };
}
const every: PushAlertKind[] = ["reminder_due", "comment_reply", "mention", "assigned", "watched"];

it("takes over what was changed in the browser, and tells the server what was changed here", async () => {
  // Since the last look, watched was switched on there and mentions off; here, replies were switched on.
  const pad = await registeredPad(
    { categories: ["assigned", "mention", "comment_reply"], known: ["assigned", "mention"] },
    { categories: ["assigned", "watched"], sends: every },
  );
  await vi.waitFor(async () => expect((await pad.read()).known).toEqual(["comment_reply", "assigned", "watched"]), { timeout: 10_000 });
  expect(pad.patches).toEqual([["comment_reply", "assigned", "watched"]]);
  expect((await pad.read()).categories).toEqual(["comment_reply", "assigned", "watched"]);
  expect(pad.runtime.readSettings(A)).toMatchObject({ categories: ["comment_reply", "assigned", "watched"], notYet: false });
});

it("asks a server from before the newer kinds only for those it knows, and keeps the choice", async () => {
  const pad = await registeredPad({ categories: ["assigned", "mention"] }, { categories: [] });
  await vi.waitFor(async () => expect((await pad.read()).known).toEqual(["mention"]), { timeout: 10_000 });
  expect(pad.patches).toEqual([["mention"]]);
  expect((await pad.read()).categories).toEqual(["assigned", "mention"]);
  expect(pad.runtime.readSettings(A).notYet).toBe(true);
});

it("is off when everything was switched off in the browser, and on again as it was", async () => {
  const pad = await registeredPad({ categories: ["mention", "watched"], known: ["mention", "watched"] }, { categories: [], sends: every });
  await vi.waitFor(async () => expect(await pad.read()).toMatchObject({ categories: [], status: "off", before: ["mention", "watched"] }), { timeout: 10_000 });
  expect(pad.patches).toEqual([]);
  await pad.runtime.switchNotifications(A, true);
  expect((await pad.read()).categories).toEqual(["mention", "watched"]);
});

it("switched on for the first time: all but what one watches", async () => {
  enableBuild();
  h.auth = "authorized";
  const runtime = await import("../../src/notifications/runtime");
  await runtime.switchNotifications(A, true);
  expect([...runtime.readSettings(A).categories].sort()).toEqual(["assigned", "comment_reply", "mention", "reminder_due"]);
  await runtime.changeCategory(A, "mention", false);
  await runtime.switchNotifications(A, false);
  expect(runtime.readSettings(A).categories).toEqual([]);
  await runtime.switchNotifications(A, true);
  expect([...runtime.readSettings(A).categories].sort()).toEqual(["assigned", "comment_reply", "reminder_due"]);
});

it("opens what was switched on in the browser since the last look, and not what was switched off here since", async () => {
  const pad = await registeredPad(
    { categories: ["mention"], known: ["mention", "comment_reply"] },
    { categories: ["mention", "comment_reply", "assigned"], sends: every },
  );
  // Before a first look at the server: only what is pending is asked for.
  h.foreground = false;
  const event = (kind: PushAlertKind, destination: object) => ({
    eventHandle: null,
    kind,
    occurredAt: Math.floor(Date.now() / 1000),
    destination: { pageId: "page", ...destination },
  });
  const assigned = event("assigned", { databaseId: "tasks", noticeId: "n" });
  h.server = (_user, _method, path) =>
    path === "/pending"
      ? { status: 200, body: JSON.stringify({ events: [assigned, event("comment_reply", { threadId: "t", commentId: "c" })] }) }
      : { status: 503, body: "{}" };
  await vi.waitFor(async () => expect(await pad.runtime.notificationList(A)).toEqual([assigned]), { timeout: 10_000 });
});

import { removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nodeFiles, nodeSql } from "../../../test/storage/node-driver";
import { accountKey, type AccountIdentity, type ServerProfile } from "../../connection/types";
import { ConnectionError } from "../../connection/errors";
import { ReplicaManager } from "../../storage/manager";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  registerUnsentWork: vi.fn(),
  request: vi.fn(),
  forAccount: vi.fn(),
  checkServerProfile: vi.fn(),
  subscribeAuthorization: vi.fn(),
}));
vi.mock("../../storage/expo", () => ({ replicaStorage: mocks }));
vi.mock("../../connection", () => ({ connection: mocks, accountKey }));
vi.mock("../../connection/runtime", () => ({ onConnectionPathChanged: () => ({ remove() {} }) }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.0" } } }));
vi.mock("expo-crypto", () => ({ getRandomValues: (buffer: Uint8Array) => buffer.set(randomBytes(buffer.length)) ?? buffer }));
vi.mock("../../../modules/nibloft-about", () => ({ nibloftAbout: { buildNumber: () => "1" } }));
vi.mock("../../../modules/connection-keychain", () => ({ connectionKeychain: {} }));

const { PreferenceSession } = await import("./runtime");
const identity = (instanceId = "a".repeat(32), userId = "u"): AccountIdentity => ({ issuer: "https://host.example", instanceId, userId });
const profile = (account: AccountIdentity, preferences = false, version = "1", contractVersion = 1): ServerProfile => ({
  issuer: account.issuer,
  instanceId: account.instanceId,
  contractVersion,
  descriptor: {
    issuer: account.issuer,
    instanceId: account.instanceId,
    contractVersion,
    minContractVersion: 1,
    version,
    operations: { accountAdmin: { preferences } },
    sourceCodeUrl: "https://example.test/source",
    oauthMetadataUrl: `${account.issuer}/.well-known/oauth-authorization-server`,
    branding: { name: "Nibloft", logoUrl: null },
    pageTypes: { supported: ["document"], creatable: ["document"] },
  },
});

let directory: string;
let manager: ReplicaManager;
let sessions: InstanceType<typeof PreferenceSession>[];
const replicas: Awaited<ReturnType<ReplicaManager["open"]>>[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "nibloft-preference-runtime-"));
  manager = new ReplicaManager(nodeSql, nodeFiles(directory));
  sessions = [];
  mocks.open.mockImplementation(async (key) => {
    const opened = await manager.open(key);
    replicas.push(opened);
    return opened;
  });
  mocks.request.mockReset();
  mocks.subscribeAuthorization.mockReset();
  mocks.subscribeAuthorization.mockReturnValue(() => {});
  mocks.forAccount.mockImplementation(() => ({ request: mocks.request }));
});

afterEach(async () => {
  sessions.forEach((session) => session.dispose());
  await Promise.all(replicas.splice(0).map((replica) => replica.close()));
  await removeTestTempDir(directory);
});

// Publishing a snapshot can wait on real SQLite and file I/O.
const waitForSnapshot = (assertion: () => void) => vi.waitFor(assertion, { timeout: 5_000 });

async function start(account: AccountIdentity) {
  const session = new PreferenceSession(account, profile(account));
  sessions.push(session);
  session.start();
  await waitForSnapshot(() => expect(session.getSnapshot()).toMatchObject({ updateNeeded: true, preferences: { ready: true } }));
  return session;
}

it("wires both the instance and account into the real replica used by the session", async () => {
  const first = await start(identity());
  const newInstance = await start(identity("b".repeat(32)));
  const otherAccount = await start(identity("a".repeat(32), "b"));
  await first.edit({ field: "locale", value: "fr" });
  await waitForSnapshot(() => expect(first.getSnapshot().preferences.values.locale).toBe("fr"));
  expect(newInstance.getSnapshot().preferences.values.locale).toBe("en");
  expect(otherAccount.getSnapshot().preferences.values.locale).toBe("en");
  expect(await newInstance.getSnapshot().store?.pending()).toHaveLength(0);
  expect(await otherAccount.getSnapshot().store?.pending()).toHaveLength(0);
  expect(mocks.request).not.toHaveBeenCalled();
});

it("hands the switch back to the published SQLite snapshot after rapid offline edits", async () => {
  const session = await start(identity());
  const store = session.getSnapshot().store!;
  await Promise.all([session.setSidebar("library", false), session.setSidebar("trash", false), session.setSidebar("library", true)]);
  expect(session.getSnapshot().preferences).toMatchObject({ pending: 3, values: { sidebarHidden: ["trash"] } });
  expect((await store.snapshot()).values.sidebarHidden).toEqual(["trash"]);
  expect(mocks.request).not.toHaveBeenCalled();
});

it("keeps edits without the capability and reconciles a contract v2 profile through the v1 API prefix", async () => {
  const account = identity();
  const session = await start(account);
  await session.edit({ field: "locale", value: "fr" });
  expect(mocks.request).not.toHaveBeenCalled();
  const [draft] = (await session.getSnapshot().store?.pending()) ?? [];
  expect(draft?.command.base).toEqual({});
  const revision = `1.0.${"a".repeat(64)}.${"a".repeat(64)}`;
  const incarnation = "a".repeat(32);
  let locale = "en";
  mocks.request.mockImplementation(async (path, options) => {
    const target = () => ({ id: "preferences", revision, fields: { locale: { revision, value: locale } } });
    if (path.endsWith("/sessions/current")) return { data: { session: { id: "active" } } };
    if (path.endsWith("/account/preferences")) return { data: { incarnation, ...target() } };
    const [command] = options.body.commands;
    expect(command.id).toBe(draft?.command.id);
    expect(command.base).toEqual({ locale: revision });
    locale = command.payload.locale;
    return { data: { incarnation, outcomes: [{ id: command.id, outcome: "applied", target: target() }] } };
  });
  session.setProfile(profile(account, true, "2", 2));
  await waitForSnapshot(() => expect(session.getSnapshot()).toMatchObject({ updateNeeded: false, preferences: { pending: 0, values: { locale: "fr" } } }));
  expect(mocks.request.mock.calls.map(([path]) => path)).toEqual([
    "/api/mobile/v1/sessions/current",
    "/api/mobile/v1/account/preferences",
    "/api/mobile/v1/commands",
    "/api/mobile/v1/sessions/current",
    "/api/mobile/v1/account/preferences",
  ]);
});

it("wakes after the same account signs in again and delivers both queued commands", async () => {
  const account = identity();
  let authorize: ((identity: AccountIdentity) => void) | undefined;
  mocks.subscribeAuthorization.mockImplementation((listen) => {
    authorize = listen;
    return () => {};
  });
  const session = await start(account);
  const store = session.getSnapshot().store!;
  await session.edit({ field: "locale", value: "fr" });
  await session.edit({ field: "email.mentions", value: false });
  const queued = await store.pending();

  const revision = `1.0.${"a".repeat(64)}.${"a".repeat(64)}`;
  const incarnation = "a".repeat(32);
  const fields = { locale: { revision, value: "en" }, "email.mentions": { revision, value: true } };
  const target = { id: "preferences", revision, fields };
  const unauthorized = new ConnectionError("unauthorized", { status: 401 });
  let lineage = "old-session";
  const posts: { id: string; payload: { locale?: string; email?: { mentions?: boolean } } }[][] = [];
  mocks.request.mockImplementation(async (path, options) => {
    if (path.endsWith("/sessions/current")) return { data: { session: { id: lineage } } };
    if (path.endsWith("/account/preferences")) return { data: { incarnation, ...structuredClone(target) } };
    const commands = options.body.commands as (typeof posts)[number];
    posts.push(commands);
    if (lineage === "old-session") throw unauthorized;
    return {
      data: {
        incarnation,
        outcomes: commands.map(({ id, payload }) => {
          if (payload.locale) fields.locale.value = payload.locale;
          if (payload.email?.mentions !== undefined) fields["email.mentions"].value = payload.email.mentions;
          return { id, outcome: "applied", target };
        }),
      },
    };
  });

  session.setProfile(profile(account, true));
  await waitForSnapshot(() => expect(session.getSnapshot().error).toBe(unauthorized));
  expect(posts).toHaveLength(1);
  expect((await store.pending()).map(({ parked_version }) => parked_version)).toEqual([null, null]);
  authorize?.(identity("b".repeat(32)));
  expect(posts).toHaveLength(1);
  lineage = "new-session";
  authorize?.(account);
  await waitForSnapshot(() =>
    expect(session.getSnapshot()).toMatchObject({
      error: undefined,
      preferences: { pending: 0, values: { locale: "fr", "email.mentions": false } },
    }),
  );
  expect(posts).toHaveLength(2);
  expect(posts[1]?.map(({ payload }) => payload)).toEqual(queued.map(({ command }) => command.payload));
  expect(posts[1]?.every(({ id }, index) => id !== posts[0]?.[index]?.id)).toBe(true);
});

it("serializes shortcut moves across windows without sharing them with another account or sending them to the server", async () => {
  const first = await start(identity());
  const second = await start(identity());
  const other = await start(identity("a".repeat(32), "b"));
  const initial = first.getSnapshot().preferences.shortcutOrder;
  const visible = initial.filter((id) => id !== "library");
  await Promise.all([
    first.getSnapshot().store!.moveShortcut({ id: "timer", target: "home", before: true, visible }),
    second.getSnapshot().store!.moveShortcut({ id: "search", target: "tasks", before: true, visible }),
    first.setSidebar("library", false),
    second.setSidebar("plugin:timer", false),
    first.setSidebar("library", true),
  ]);
  for (const session of [first, second]) {
    await waitForSnapshot(() => {
      const current = session.getSnapshot().preferences;
      expect(current.shortcutOrder.slice(0, 5)).toEqual(["timer", "home", "search", "library", "tasks"]);
      expect(current.values.sidebarHidden).toEqual(["plugin:timer"]);
      expect(current.pending).toBe(3);
    });
  }
  expect(other.getSnapshot().preferences).toMatchObject({ shortcutOrder: initial, pending: 0 });
  expect(mocks.request).not.toHaveBeenCalled();
});

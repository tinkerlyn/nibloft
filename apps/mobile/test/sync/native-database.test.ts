import { expect, it, vi } from "vitest";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import type { AccountRecoveryReason } from "../../src/connection/client";
import type { AccountConnection, AccountIdentity } from "../../src/connection/types";
import { pendingFileCellWork } from "../../src/database/files/uploads";
import type { DatabaseTransport } from "../../src/database/model";
import { nativeCellDrafts } from "../../src/database/nativeDrafts";
import type { Replica } from "../../src/storage";
import { SyncEngine } from "../../src/sync";
import { DocumentEditing } from "../../src/document/edit/editing";
import { openAccountDatabaseModel, openAccountSync, openDocumentEditing, retainCoverPreparation, startAccountSync } from "../../src/sync/native";
import { dataset, device, fakeProjection, follow, property, selection } from "../database/fixture";
import { page } from "../downloads/fixtures";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const mocks = vi.hoisted(() => ({
  configure: vi.fn(),
  register: vi.fn(),
  open: vi.fn<() => Promise<Replica>>(),
  transport: vi.fn<() => DatabaseTransport>(),
  save: vi.fn<(intent: RecoveryIntent) => Promise<void>>(),
  readDraft: vi.fn<(_directory: string, _key: string) => string | null>(),
  writeDraft: vi.fn(),
  beginCellSave: vi.fn<() => Promise<number>>(),
  endCellSave: vi.fn<(_task: number) => Promise<void>>(),
  copy: vi.fn(),
  dismissDatabaseFile: vi.fn(async () => {}),
  network: vi.fn(() => ({ available: true })),
  snapshot: vi.fn<() => { accounts: AccountConnection[]; profiles: unknown[] }>(() => ({ accounts: [], profiles: [] })),
  appListener: vi.fn(),
  networkListener: vi.fn(),
  checkAccount: vi.fn(async () => {}),
  /** What hears of another state of the connection. */
  connection: new Set<() => void>(),
}));

vi.mock("../../modules/nibloft-core", () => ({
  nibloftCore: {
    replicaList: async () => [],
    cellDraftFingerprint: (key: string) => key,
    readCellDraft: mocks.readDraft,
    writeCellDraft: mocks.writeDraft,
    beginCellSave: mocks.beginCellSave,
    endCellSave: mocks.endCellSave,
    copyAccountSecret: mocks.copy,
    dismissDatabaseFile: mocks.dismissDatabaseFile,
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "unused", getRandomValues: (bytes: Uint8Array) => bytes.fill(7) }));
vi.mock("react-native", () => ({ AppState: {
  currentState: "active",
  addEventListener: mocks.appListener.mockReturnValue({ remove() {} }),
} }));
vi.mock("../../src/account/recovery/native", () => ({ fileJournal: () => ({ load: async () => null, save: mocks.save }) }));
vi.mock("../../src/connection/runtime", () => ({
  connection: {
    configureAccountRecovery: mocks.configure,
    getSnapshot: mocks.snapshot,
    initialize: async () => undefined,
    subscribe: (listener: () => void) => {
      mocks.connection.add(listener);
      return () => void mocks.connection.delete(listener);
    },
    checkAccount: mocks.checkAccount,
    subscribeAuthorization: () => () => undefined,
    subscribeBearerRenewal: () => () => undefined,
  },
  downloadNetwork: mocks.network,
  onConnectionPathChanged: mocks.networkListener.mockReturnValue({ remove() {} }),
  partitionId: async () => "account",
}));
vi.mock("../../src/database/model/wire", () => ({ databaseTransport: mocks.transport }));
vi.mock("../../src/storage/expo", () => ({
  replicaStorage: { registerUnsentWork: mocks.register, open: mocks.open, initialize: async () => [] },
  expoReplicaFiles: { root: async () => "/replicas", remove: async () => undefined },
}));
vi.mock("../../src/import/native", () => ({ countUnfinishedImports: async () => 0, endImports: async () => {} }));
vi.mock("../../src/notifications/cleanup", () => ({ retireAccountNotifications: async () => {} }));

// Calls are cleared before each test, so read what importing the module registered now.
const registered = mocks.register.mock.calls.map(([work]) => work);

it("counts files kept for database file cells as unsent work before the account leaves the iPad", () => {
  expect(registered).toContain(pendingFileCellWork);
});

const beginRecovery = mocks.configure.mock.calls[0]?.[0] as (target: AccountIdentity, reason: AccountRecoveryReason) => Promise<void>;

it("hides the native database view as soon as its account session starts ending", async () => {
  const { canonicalOrigin, accountId, instanceId } = testIdentity;
  const identity: AccountIdentity = { issuer: canonicalOrigin, userId: accountId, instanceId };
  const server = fakeProjection(dataset(1, 5));
  const d = await device(server.transport);
  mocks.open.mockResolvedValue(d.replica);
  mocks.transport.mockReturnValue(server.transport);
  let atSave!: () => void;
  let resumeSave!: () => void;
  const saving = new Promise<void>((resolve) => {
    atSave = resolve;
  });
  const held = new Promise<void>((resolve) => {
    resumeSave = resolve;
  });
  mocks.save.mockImplementation(async () => {
    atSave();
    await held;
  });
  try {
    const model = await openAccountDatabaseModel(identity);
    await follow(model);
    const view = model.openView(selection);
    try {
      expect(await view.readRow("row-0")).toBeDefined();
      const draft = model.cellDraft(selection, "row-0", "amount")!;
      const checkpoint = { base: "initial-value-fingerprint", input: "42" };
      mocks.readDraft.mockReturnValue(JSON.stringify(checkpoint));
      expect(draft.read()).toEqual(checkpoint);
      const ending = beginRecovery(identity, "session_expired");
      try {
        await Promise.race([saving, ending]);
        expect(await d.replica.read("SELECT reason FROM sync_recovery")).toEqual([]);
        expect(await view.readRow("row-0")).toBeUndefined();
        expect(draft.read()).toBeUndefined();
        draft.write(checkpoint);
        await draft.copy(checkpoint.input);
        expect(mocks.writeDraft).not.toHaveBeenCalled();
        expect(mocks.copy).not.toHaveBeenCalled();
      } finally {
        resumeSave();
        await ending;
      }
      expect(await d.replica.read("SELECT reason FROM sync_recovery")).toEqual([{ reason: "session_expired" }]);
    } finally {
      view.close();
    }
  } finally {
    await d.close();
  }
});

it("keeps hidden accounts from preparing covers and suspends transfers on background, network loss, or closing the last view", async () => {
  const { canonicalOrigin, instanceId } = testIdentity;
  const identity: AccountIdentity = { issuer: canonicalOrigin, userId: "cover-scope", instanceId };
  const server = fakeProjection(dataset(1, 5));
  const d = await device(server.transport);
  mocks.open.mockResolvedValue(d.replica);
  mocks.transport.mockReturnValue(server.transport);
  const open = vi.spyOn(SyncEngine, "open");
  const stop = startAccountSync();
  try {
    const engine = await openAccountSync(identity);
    const suspend = vi.spyOn(engine, "suspendCoverPreparation");
    const change = mocks.appListener.mock.lastCall?.[1];
    const network = mocks.networkListener.mock.lastCall?.[0];
    const allowed = open.mock.lastCall?.[1].coverPreparationAllowed;
    expect(typeof change).toBe("function");
    expect(typeof network).toBe("function");
    expect(allowed?.()).toBe(false);
    change("background");
    expect(suspend).toHaveBeenCalledTimes(1);
    const releaseFirst = retainCoverPreparation(identity);
    const releaseSecond = retainCoverPreparation(identity);
    change("active");
    expect(allowed?.()).toBe(true);
    network(false);
    expect(allowed?.()).toBe(false);
    expect(suspend).toHaveBeenCalledTimes(2);
    network(true);
    expect(allowed?.()).toBe(true);
    releaseFirst();
    expect(suspend).toHaveBeenCalledTimes(2);
    releaseSecond();
    expect(suspend).toHaveBeenCalledTimes(3);
    expect(allowed?.()).toBe(false);
  } finally {
    open.mockRestore();
    stop();
    await d.close();
  }
});

it("keeps the native background assertion until the database command is durable", async () => {
  const d = await device(fakeProjection(dataset(1, 5)).transport);
  try {
    await follow(d.model);
    mocks.beginCellSave.mockResolvedValueOnce(7);
    mocks.endCellSave.mockResolvedValue(undefined);
    const draft = nativeCellDrafts(d.replica, () => true)(selection.databaseId, "row-0", "amount");
    await draft.background(async () => {
      expect(mocks.endCellSave).not.toHaveBeenCalled();
      await d.model.setCells(selection, "row-0", { amount: 42 });
      expect(await d.replica.read("SELECT state FROM sync_outbox")).toEqual([{ state: "queued" }]);
    });
    expect(mocks.endCellSave).toHaveBeenCalledExactlyOnceWith(7);
  } finally {
    await d.close();
  }
});

it("uses refreshed enablement for the existing native model and only reads the matching instance profile", async () => {
  const identity = { issuer: testIdentity.canonicalOrigin, userId: "rating-account", instanceId: testIdentity.instanceId };
  const frames = dataset(1, 5);
  const schema = frames[0]!;
  if (schema.type !== "schema") throw new Error("Missing test schema");
  schema.properties.push(property("stars", "plugin", "Rating", { plugin: { id: "rating", type: "stars" } }));
  const server = fakeProjection(frames);
  const d = await device(server.transport);
  mocks.open.mockResolvedValue(d.replica);
  mocks.transport.mockReturnValue(server.transport);
  const entry = (issuer: string, enabled: boolean) => ({
    profile: { issuer, instanceId: identity.instanceId, plugins: [{ id: "rating", name: "Rating", enabled, blocks: [] }] },
    state: "online",
  });
  const refresh = (enabled: boolean) =>
    mocks.snapshot.mockReturnValue({
      accounts: [],
      profiles: [entry("https://other.example", !enabled), entry(identity.issuer, enabled)],
    });
  try {
    refresh(false);
    const model = await openAccountDatabaseModel(identity);
    await follow(model);
    const set = () => model.setCells(selection, "row-0", { stars: "4" }, { expected: { stars: null } });
    await expect(set()).rejects.toThrow("plugin property cannot be edited");
    refresh(true);
    await expect(set()).resolves.toBeTypeOf("string");
    const view = model.openView(selection);
    try {
      expect((await view.readRow("row-0"))?.row.values.stars).toBe("4");
    } finally {
      view.close();
    }
  } finally {
    mocks.snapshot.mockReset();
    await d.close();
  }
});

it("checks reachability for pins and keeps required receipt coverage on reconnect", async () => {
  const identity = { issuer: testIdentity.canonicalOrigin, userId: "periodic", instanceId: testIdentity.instanceId };
  const server = fakeProjection(dataset(1, 5));
  const d = await device(server.transport, undefined, { catalog: [{ ...page(selection.databaseId), kind: "database" }] });
  const session = vi.fn(server.transport.session);
  mocks.open.mockResolvedValue(d.replica);
  mocks.transport.mockReturnValue({ ...server.transport, session });
  mocks.snapshot.mockReturnValue({ accounts: [{ identity, state: "offline" }], profiles: [] });
  try {
    const model = await openAccountDatabaseModel(identity);
    await model.follow(selection);
    await d.replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [selection.databaseId]));
    await model.refreshFollowed();
    expect(session).not.toHaveBeenCalled();
    mocks.snapshot.mockReturnValue({ accounts: [{ identity, state: "online" }], profiles: [] });
    await model.refreshFollowed();
    expect(session).toHaveBeenCalledTimes(1);
    await d.model.setCells(selection, "row-0", { amount: 4 });
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied', receipt_visible = 1"));
    await model.refreshFollowed();
    expect(await d.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
    await model.refreshFollowed();
    expect(session).toHaveBeenCalledTimes(3);
    mocks.snapshot.mockReturnValue({ accounts: [{ identity, state: "signed_out" }], profiles: [] });
    await model.refreshFollowed();
    expect(session).toHaveBeenCalledTimes(3);
  } finally {
    mocks.snapshot.mockReset();
    mocks.network.mockReset();
    await d.close();
  }
});

it("resumes the account's editing sessions on the foreground and closes them when its recovery begins", async () => {
  const identity = { issuer: testIdentity.canonicalOrigin, userId: "editing-sessions", instanceId: testIdentity.instanceId };
  const server = fakeProjection(dataset(1, 5));
  const d = await device(server.transport);
  mocks.open.mockResolvedValue(d.replica);
  mocks.transport.mockReturnValue(server.transport);
  const destroy = vi.spyOn(DocumentEditing.prototype, "destroy");
  const stop = startAccountSync();
  try {
    const downloads = { holdForEditing: () => () => undefined };
    const editing = await openDocumentEditing(identity, downloads);
    expect(await openDocumentEditing(identity, downloads)).toBe(editing);
    const resume = vi.spyOn(editing.sessions, "resume");
    const change = mocks.appListener.mock.lastCall?.[1];
    change("background");
    expect(resume).not.toHaveBeenCalled();
    // Back in the foreground, a session waiting to probe or to send probes at once.
    change("active");
    expect(resume).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
    // Recovery (session expired, sign-out) closes every session of the account before anything is purged.
    await beginRecovery(identity, "session_expired");
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(destroy.mock.contexts[0]).toBe(editing);
    await expect(openDocumentEditing(identity, downloads)).rejects.toThrow("Finish account recovery");
  } finally {
    destroy.mockRestore();
    stop();
    await d.close();
  }
});

it("asks a server that is away after 5, 10 and then every 20 seconds, sooner when something is saved, and not in the background", async () => {
  const identity = { issuer: testIdentity.canonicalOrigin, userId: "away", instanceId: testIdentity.instanceId };
  const d = await device(fakeProjection(dataset(1, 1)).transport, undefined, { catalog: [{ ...page(selection.databaseId), kind: "database" }] });
  await follow(d.model);
  mocks.open.mockResolvedValue(d.replica);
  mocks.network.mockReturnValue({ available: true });
  const account = (state: AccountConnection["state"]) => mocks.snapshot.mockReturnValue({ accounts: [{ identity, state }], profiles: [] });
  account("offline");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  mocks.checkAccount.mockClear();
  const start = Date.now();
  const asked: number[] = [];
  mocks.checkAccount.mockImplementation(async () => void asked.push(Math.round((Date.now() - start) / 1000)));
  const pass = async (seconds: number) => {
    for (let second = 0; second < seconds; second++) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((done) => setImmediate(done));
    }
  };
  const save = (amount: number) => d.model.setCells(selection, "row-0", { amount });
  const stop = startAccountSync();
  try {
    await pass(60);
    expect(asked).toEqual([0, 5, 15, 35, 55]);
    // 61, six seconds after the last try: at once. Then again five seconds later at the soonest, however much is saved.
    await pass(1);
    await save(1);
    await pass(1);
    expect(asked.splice(0)).toEqual([0, 5, 15, 35, 55, 61]);
    await save(2);
    await save(3);
    await pass(3);
    expect(asked).toEqual([]);
    await pass(2);
    expect(asked.splice(0)).toEqual([66]);
    await pass(21);
    expect(asked.splice(0)).toEqual([86]);

    const state = (now: string) => mocks.appListener.mock.calls.at(-1)![1](now);
    state("background");
    await save(4);
    await pass(60);
    expect(asked).toEqual([]);
    state("active");
    await pass(1);
    expect(asked).toHaveLength(1);
  } finally {
    stop();
    vi.useRealTimers();
    mocks.checkAccount.mockReset();
    mocks.snapshot.mockReset();
    mocks.network.mockReset();
    await d.close();
  }
});

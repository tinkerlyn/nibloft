import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyMergePatch,
  canonicalJson,
  derivedItemId,
  SURFACE_LIMITS,
  type SurfaceItem,
  type SurfaceItemsPage,
  type SurfaceManifest,
  type SurfaceMutation,
  type SurfaceOperation,
  type SurfaceOpResult,
  type SurfaceOpsResponse,
  type SurfaceScope,
} from "@nibloft/surface";
import { SyncedSurfaceStore } from "../src/surface/sync/engine";
import { browserStorage, CoordinationLost, memoryStorage, type SurfaceStorage } from "../src/surface/sync/storage";
import { SurfaceHttpError, type SurfaceTransport } from "../src/surface/sync/transport";
import { uuidv7 } from "../src/surface/ids";

/** A small in-memory stand-in for the IndexedDB journal, so that browserStorage itself can be tested. */
const idb = vi.hoisted(() => {
  type Key = number | string | Key[];
  const rank = (key: Key) => (Array.isArray(key) ? 3 : typeof key === "string" ? 2 : 1);
  const compare = (a: Key, b: Key): number => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (!Array.isArray(a) || !Array.isArray(b)) return a < b ? -1 : a > b ? 1 : 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const order = compare(a[i], b[i]);
      if (order) return order;
    }
    return a.length - b.length;
  };
  const data = new Map<string, { key: Key; value: unknown }>();
  const state = { failPut: undefined as ((key: Key) => boolean) | undefined };
  const inRange = (key: Key, range: { lower: Key; upper: Key }) => compare(key, range.lower) >= 0 && compare(key, range.upper) <= 0;
  return { compare, data, state, inRange };
});
vi.mock("../src/surface/sync/journal-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/surface/sync/journal-db")>();
  type Key = Parameters<typeof idb.compare>[0];
  return {
    ...actual,
    signalOutbox: () => {},
    requestResult: (request: unknown) => Promise.resolve(request),
    async journalTransaction<T>(work: (store: IDBObjectStore) => Promise<T>) {
      const staged = new Map(idb.data);
      let failed: Error | undefined;
      const sorted = (range: { lower: Key; upper: Key }) =>
        [...staged.values()].filter(({ key }) => idb.inRange(key, range)).sort((a, b) => idb.compare(a.key, b.key));
      const store = {
        get: (key: Key) => structuredClone(staged.get(JSON.stringify(key))?.value),
        getAll: (range: { lower: Key; upper: Key }) => sorted(range).map(({ value }) => structuredClone(value)),
        getAllKeys: (range: { lower: Key; upper: Key }) => sorted(range).map(({ key }) => key),
        put(value: unknown, key: Key) {
          if (idb.state.failPut?.(key)) failed ??= new DOMException("The quota has been exceeded.", "QuotaExceededError");
          staged.set(JSON.stringify(key), { key, value: structuredClone(value) });
        },
        delete: (key: Key) => staged.delete(JSON.stringify(key)),
      };
      const result = await work(store as unknown as IDBObjectStore);
      if (failed) throw failed;
      idb.data.clear();
      for (const [id, entry] of staged) idb.data.set(id, entry);
      return result;
    },
  };
});
vi.stubGlobal("IDBKeyRange", { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) });

const ACCOUNT = "author";
const DATE = "2026-12-09T10:00:00.000Z";
const INCARNATION = "a".repeat(32);
const makeScope = (id: string, seq: number): SurfaceScope => ({
  id,
  kind: "sheet",
  order: "a0",
  height: 1414.2,
  paper: { kind: "ruled" },
  rev: 1,
  seq,
  itemSeq: 0,
  itemCount: 0,
  createdBy: ACCOUNT,
  createdAt: DATE,
  updatedAt: DATE,
  deletedAt: null,
});
type ServerRow = { item: SurfaceItem; seq: number; deleted: boolean };
type ReadPage = { id: string; since?: number; after: number; pin: number; epoch: string };

class FakeSurface implements SurfaceTransport {
  pageId = uuidv7();
  sheet = uuidv7();
  head: SurfaceManifest = {
    pageId: this.pageId,
    pageType: "notebook",
    schemaVersion: 1,
    epoch: { incarnation: INCARNATION, generation: 1 },
    seq: 1,
    lowWater: 0,
    actions: { edit: true },
    itemTypes: ["text", "stroke", "sticky", "shape"],
    scopes: [makeScope(this.sheet, 1)],
    limits: SURFACE_LIMITS,
  };
  account = ACCOUNT;
  rows = new Map<string, ServerRow>();
  retired = new Set<string>();
  restoredAt = new Map<string, number>();
  receipts = new Map<string, { hash: string; account: string; result: SurfaceOpResult }>();
  history: SurfaceOperation[] = [];
  batches: SurfaceOperation[][] = [];
  verifications = 0;
  queries: URLSearchParams[] = [];
  seenEtags: (string | undefined)[] = [];
  replayed = 0;
  online = true;
  reachable = true;
  pageSize = Infinity;
  continuations = new Map<string, ReadPage>();
  beforeSend?: () => Promise<void>;
  afterSend?: () => void;
  readError?: SurfaceHttpError;
  writeError?: SurfaceHttpError;
  beforeRead?: (query: URLSearchParams) => Promise<void> | void;
  dropResponse = false;
  activeSends = 0;
  maxSends = 0;

  async verify(account: string) {
    this.verifications++;
    this.check();
    if (account !== this.account) throw new SurfaceHttpError(401, "unauthorized");
  }

  private check() {
    if (!this.online) throw new SurfaceHttpError(0, "offline");
  }

  private reach() {
    this.check();
    if (!this.reachable) throw new SurfaceHttpError(404, "not_found");
  }

  async manifest(etag?: string) {
    this.reach();
    this.seenEtags.push(etag);
    if (this.readError) throw this.readError;
    const latest = canonicalJson(this.head);
    return { data: latest === etag ? null : structuredClone(this.head), etag: latest };
  }

  async items(id: string, query: URLSearchParams): Promise<SurfaceItemsPage> {
    this.reach();
    const scope = this.head.scopes.find((scope) => scope.id === id);
    if (!scope) throw new SurfaceHttpError(404, "not_found");
    this.queries.push(query);
    await this.beforeRead?.(query);
    const epoch = `${this.head.epoch.incarnation}.${this.head.epoch.generation}`;
    const next = query.get("next");
    const since = query.has("since") ? Number(query.get("since")) : undefined;
    const initial = { id, since, after: since ?? 0, pin: this.head.seq, epoch: query.get("epoch") ?? epoch };
    const read = next ? this.continuations.get(next)! : initial;
    const reason =
      read.epoch !== epoch
        ? "epoch_changed"
        : (read.since ?? read.pin) > this.head.seq
          ? "cursor_ahead"
          : (read.since ?? read.pin) < this.head.lowWater
            ? "cursor_expired"
            : undefined;
    if (reason) throw new SurfaceHttpError(410, "resync_required", { reason, epoch: this.head.epoch, seq: this.head.seq, lowWater: this.head.lowWater });
    const filtered = [...this.rows.values()]
      .filter((row) => row.item.scopeId === id && row.seq > read.after && (read.since !== undefined || !row.deleted || row.seq > read.pin))
      .sort((a, b) => a.seq - b.seq);
    const part = filtered.slice(0, this.pageSize);
    const more = filtered.length > part.length ? uuidv7() : null;
    if (more) this.continuations.set(more, { ...read, after: part.at(-1)!.seq });
    const fields = {
      scopeId: id,
      epoch: { ...this.head.epoch },
      mode: read.since === undefined ? ("full" as const) : ("delta" as const),
      items: part.filter((r) => !r.deleted).map((r) => structuredClone(r.item)),
      deleted: part.filter((r) => r.deleted).map(({ item }) => ({ id: item.id, rev: item.rev })),
    };
    return more ? { ...fields, next: more, cursor: null } : { ...fields, next: null, cursor: this.head.seq };
  }

  async send(operations: SurfaceOperation[]): Promise<SurfaceOpsResponse> {
    this.reach();
    const actions = this.head.actions;
    if (!actions.edit) throw new SurfaceHttpError(actions.reason === "locked" ? 423 : 403, actions.reason);
    this.batches.push(structuredClone(operations));
    this.history.push(...structuredClone(operations));
    if (this.writeError) throw this.writeError;
    this.activeSends++;
    this.maxSends = Math.max(this.maxSends, this.activeSends);
    try {
      await this.beforeSend?.();
      const startSeq = this.head.seq;
      let failed = false;
      const results = operations.map((operation): SurfaceOpResult => {
        if (failed) return { opId: operation.opId, outcome: "skipped", status: 424 };
        const result = this.apply(operation, startSeq);
        failed = result.outcome !== "applied";
        return result;
      });
      this.afterSend?.();
      if (this.dropResponse) {
        this.dropResponse = false;
        this.online = false;
        throw new SurfaceHttpError(0, "offline");
      }
      return { results };
    } finally {
      this.activeSends--;
    }
  }

  remote(mutations: SurfaceMutation[]) {
    const op = { ...this.head.epoch, opId: uuidv7(), baseSeq: this.head.seq, mutations };
    const answer = this.apply(op);
    expect(answer.outcome).toBe("applied");
  }

  private apply(operation: SurfaceOperation, startSeq = this.head.seq): SurfaceOpResult {
    const { opId, incarnation, generation, baseSeq } = operation;
    const reject = { opId, outcome: "rejected" as const, message: "", status: 409 as const };
    if (incarnation !== this.head.epoch.incarnation || generation !== this.head.epoch.generation)
      return { ...reject, error: "stale_epoch", epoch: { ...this.head.epoch } };
    const hash = canonicalJson(operation);
    const receipt = this.receipts.get(opId);
    if (receipt) {
      if (receipt.hash !== hash || receipt.account !== this.account) return { ...reject, error: "operation_id_reused" };
      this.replayed++;
      return { ...receipt.result, replayed: true } as SurfaceOpResult;
    }
    if (baseSeq > startSeq) return { ...reject, error: "base_ahead" };
    if (baseSeq < this.head.lowWater) return { ...reject, error: "rebase_required", lowWater: this.head.lowWater };
    const draft = structuredClone(this.head);
    const nextRows = new Map(this.rows);
    const restored = new Map(this.restoredAt);
    const result = { opId, outcome: "applied", status: 200, replayed: false, items: [], scopes: [] } as Extract<SurfaceOpResult, { outcome: "applied" }>;
    const missing = { ...reject, status: 404 as const, error: "not_found" as const };
    const fail = { opId, status: 409 as const, outcome: "conflict" as const, message: "" };
    for (const [mutation, m] of operation.mutations.entries()) {
      if (m.op === "duplicateScope") throw new Error("v1 does not implement duplicateScope");
      if (m.op === "create" || m.op === "update" || m.op === "delete") {
        const id = m.op === "create" ? m.item.id : m.id;
        const old = nextRows.get(id);
        const scopeId = m.op === "create" ? m.item.scopeId : old?.item.scopeId;
        const scopes = draft.scopes;
        const scope = scopes.find((s) => s.id === scopeId);
        const current = old
          ? { id, scopeId: old.item.scopeId, rev: old.item.rev, deleted: old.deleted }
          : this.retired.has(id)
            ? { id, retired: true as const }
            : null;
        const compact = { mutation, target: "item" as const, id, current };
        if (m.op === "create" && current) return { ...fail, error: "item_exists", conflicts: [compact] };
        if (!scope || (m.op !== "create" && !old)) return missing;
        if (scope.deletedAt || baseSeq < (restored.get(scope.id) ?? 0))
          return {
            ...fail,
            error: scope.deletedAt ? "scope_deleted" : "scope_changed",
            conflicts: [
              {
                mutation,
                target: "scope",
                id: scope.id,
                current: { id: scope.id, rev: scope.rev, itemSeq: scope.itemSeq, deleted: !!scope.deletedAt },
              },
            ],
          };
        if (m.op !== "create" && (old!.deleted || old!.item.rev !== m.baseRev))
          return { ...fail, error: old!.deleted ? "item_deleted" : "rev_mismatch", conflicts: [{ ...compact, baseRev: m.baseRev }] };
        const item: SurfaceItem =
          m.op === "create"
            ? { ...m.item, rev: 1, createdAt: DATE, updatedAt: DATE, createdBy: this.account, bounds: [0, 0, 10, 10] }
            : { ...old!.item, rev: m.baseRev + 1 };
        if (m.op === "update") {
          item.order = m.order ?? item.order;
          if (m.payload) item.payload = applyMergePatch(item.payload, m.payload);
        }
        nextRows.set(id, { item, seq: ++draft.seq, deleted: m.op === "delete" });
        scope.itemSeq = draft.seq;
        scope.itemCount += m.op === "create" ? 1 : m.op === "delete" ? -1 : 0;
        result.items.push({ id, rev: item.rev, ...(m.op === "delete" ? { deleted: true } : {}) });
      } else {
        const id = m.op === "addScope" ? m.scope.id : m.id;
        const scope = draft.scopes.find((s) => s.id === id);
        const compact = {
          mutation,
          target: "scope" as const,
          id,
          current: scope ? { id, rev: scope.rev, itemSeq: scope.itemSeq, deleted: !!scope.deletedAt } : null,
        };
        if (m.op === "addScope") {
          if (scope) return { ...fail, error: "scope_exists", conflicts: [compact] };
          draft.scopes.push({ ...makeScope(id, ++draft.seq), ...m.scope });
          result.scopes.push({ id, rev: 1 });
        } else {
          if (!scope) return missing;
          if (scope.rev !== m.baseRev) return { ...fail, error: "rev_mismatch", conflicts: [compact] };
          if (m.op === "deleteScope" && m.baseItemSeq !== scope.itemSeq) return { ...fail, error: "scope_changed", conflicts: [compact] };
          if (m.op === "restoreScope" && !scope.deletedAt) return { ...fail, error: "scope_not_deleted", conflicts: [compact] };
          if (m.op !== "restoreScope" && scope.deletedAt) return { ...fail, error: "scope_deleted", conflicts: [compact] };
          scope.rev++;
          scope.seq = ++draft.seq;
          if (m.op === "deleteScope") scope.deletedAt = DATE;
          if (m.op === "restoreScope") {
            scope.deletedAt = null;
            restored.set(id, scope.seq);
          }
          if (m.op === "updateScope") scope.order = m.order ?? scope.order;
          result.scopes.push({ id, rev: scope.rev, ...(m.op === "deleteScope" ? { deleted: true } : {}) });
        }
      }
    }
    this.head = draft;
    this.rows = nextRows;
    this.restoredAt = restored;
    this.receipts.set(opId, { hash, account: this.account, result });
    return result;
  }
}

const addText = (sheet: string, id = uuidv7(), text = "ink"): Extract<SurfaceMutation, { op: "create" }> => ({
  op: "create",
  item: { id, scopeId: sheet, type: "text", order: "a0", payload: { text, x: 1, y: 1, size: 12, color: "default" } },
});
const open = async (
  server: FakeSurface,
  storage: SurfaceStorage,
  account = ACCOUNT,
  options: Partial<ConstructorParameters<typeof SyncedSurfaceStore>[0]> = {},
) => {
  const store = new SyncedSurfaceStore({ pageId: server.pageId, type: server.head.pageType, accountId: account, transport: server, storage, ...options });
  stores.push(store);
  store.loadScope(server.sheet);
  await store.start();
  return store;
};
const stores: SyncedSurfaceStore[] = [];
const eventually = (fn: () => void) => vi.waitFor(fn, { timeout: 2000, interval: 5 });
const retention = 30 * 24 * 60 * 60 * 1000;
const durableStorage = (): SurfaceStorage => ({ ...memoryStorage(), durable: true });
const inspect = (storage: SurfaceStorage) => storage.transact((state) => state);
const ageAcknowledgements = (storage: SurfaceStorage, age = retention + 60_000) =>
  storage.transact((state) => ({
    ...state,
    journal: new Map([...state.journal].map(([id, entry]) => [id, { ...entry, acknowledgedAt: Date.now() - age }])),
  }));
async function queueOffline(server: FakeSurface, client: SyncedSurfaceStore, storage: SurfaceStorage, count: number) {
  server.online = false;
  client.setNetwork(false);
  const edits = Array.from({ length: count }, () => addText(server.sheet));
  const done = edits.map((edit) => client.commit([edit]));
  await eventually(async () => expect((await inspect(storage)).journal.size).toBe(count));
  await eventually(() => expect(client.getStatus().state).toBe("offline"));
  return { edits, done };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.stop();
});

describe("surface sync", () => {
  it("sends a 500-gesture backlog in three ordered batches and coalesces acknowledgement reads", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    const client = await open(server, storage);
    const { edits, done } = await queueOffline(server, client, storage, 500);
    const verifications = server.verifications;
    const manifests = server.seenEtags.length;
    const reads = server.queries.length;
    server.online = true;
    client.setNetwork(true);
    expect((await Promise.all(done)).every((result) => result.outcome === "applied")).toBe(true);
    expect(server.batches.map((batch) => batch.length)).toEqual([200, 200, 100]);
    expect(server.history.map((operation) => operation.mutations[0])).toEqual(edits);
    expect(server.verifications - verifications).toBe(1);
    expect(server.seenEtags.length - manifests).toBe(1);
    await eventually(() => expect(server.queries.length - reads).toBe(1));
    expect(server.seenEtags.length - manifests).toBe(2);
  });

  it("retries the identical lost batch before newer operations", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    const client = await open(server, storage);
    const { done } = await queueOffline(server, client, storage, 3);
    server.dropResponse = true;
    server.online = true;
    client.setNetwork(true);
    await eventually(() => expect(server.rows.size).toBe(3));
    await eventually(() => expect(client.getStatus().state).toBe("offline"));
    const later = client.commit([addText(server.sheet)]);
    await eventually(async () => expect((await inspect(storage)).journal.size).toBe(4));
    server.online = true;
    client.setNetwork(true);
    await Promise.all([...done, later]);
    expect(server.batches.map((batch) => batch.length)).toEqual([3, 3, 1]);
    expect(server.batches[1]).toEqual(server.batches[0]);
    expect(server.replayed).toBe(3);
    expect(server.rows.size).toBe(4);
  });

  it("rechecks the session when another tab changes it between batches", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    let stamp = "old";
    const client = await open(server, storage, ACCOUNT, { sessionStamp: () => stamp });
    await queueOffline(server, client, storage, 201);
    server.afterSend = () => {
      server.account = "other";
      stamp = "new";
      client.sessionChanged();
    };
    server.online = true;
    client.setNetwork(true);
    await eventually(() => expect(client.getStatus().error).toBe("session"));
    expect(server.batches.map((batch) => batch.length)).toEqual([200]);
    expect([...(await inspect(storage)).journal.values()].filter((entry) => entry.phase === "queued")).toHaveLength(1);
  });

  it.each(["read", "write"] as const)("waits for Retry-After on a rate-limited %s even on a reconnect event", async (kind) => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    const client = await open(server, storage);
    const throttle = new SurfaceHttpError(429, "too_many_requests", {}, 200);
    if (kind === "read") server.readError = throttle;
    else server.writeError = throttle;
    const edit = addText(server.sheet);
    const done = client.commit([edit]);
    if (kind === "read") void client.refresh();
    await eventually(() => expect(client.getStatus().error).toBe("rate_limit"));
    const reads = server.seenEtags.length;
    const writes = server.batches.length;
    server.readError = server.writeError = undefined;
    client.setNetwork(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.seenEtags).toHaveLength(reads);
    expect(server.batches).toHaveLength(writes);
    await expect(done).resolves.toMatchObject({ outcome: "applied" });
    expect(client.getStatus().error).toBeUndefined();
  });

  it("only prunes old acknowledgements after confirming every scope, including a superseded effect", async () => {
    const server = new FakeSurface();
    const other = makeScope(uuidv7(), 1);
    server.head.scopes.push(other);
    const storage = durableStorage();
    let interrupt = true;
    server.beforeRead = () => {
      if (interrupt && server.history.length) throw new SurfaceHttpError(0, "offline");
    };
    const client = await open(server, storage);
    const first = addText(server.sheet);
    const second = addText(other.id);
    await client.commit([first, second]);
    await eventually(() => expect(client.getStatus().state).toBe("offline"));
    const id = server.history[0].opId;
    await ageAcknowledgements(storage);
    expect((await inspect(storage)).journal.get(id)?.confirmed).toBeUndefined();
    client.stop();

    // The second scope's response doesn't confirm the original write, even though the read itself succeeds.
    interrupt = false;
    const original = server.rows.get(second.item.id)!;
    server.rows.delete(second.item.id);
    const peer = await open(server, storage);
    const unconfirmed = (await inspect(storage)).journal.get(id);
    expect(unconfirmed?.covered).toHaveLength(2);
    expect(unconfirmed?.confirmed).toEqual([server.sheet]);
    server.rows.set(second.item.id, original);
    server.remote([{ op: "update", id: second.item.id, baseRev: 1, payload: { text: "later edit" } }]);
    await ageAcknowledgements(storage, retention - 60_000);
    await peer.refresh();
    expect((await inspect(storage)).journal.get(id)?.confirmed).toHaveLength(2);
    await ageAcknowledgements(storage);
    await peer.refresh();
    expect((await inspect(storage)).journal.has(id)).toBe(false);
    expect(peer.getItem(second.item.id)?.payload.text).toBe("later edit");
  });

  it("keeps the entire entry if pruning is interrupted and another tab detects a rollback", async () => {
    const server = new FakeSurface();
    const backing = durableStorage();
    let interrupts = 0;
    const storage: SurfaceStorage = {
      ...backing,
      transact(change, guard) {
        return backing.transact((state) => {
          const next = change(state);
          if (guard && next.journal.size < state.journal.size) {
            interrupts++;
            throw new CoordinationLost();
          }
          return next;
        });
      },
    };
    const first = await open(server, storage);
    const edit = addText(server.sheet);
    await first.commit([edit]);
    await first.refresh();
    await ageAcknowledgements(backing);
    await first.refresh();
    await eventually(() => expect(interrupts).toBeGreaterThan(0));
    const id = server.history[0].opId;
    expect((await inspect(backing)).journal.get(id)).toMatchObject({ phase: "acknowledged", confirmed: [server.sheet], operation: { mutations: [edit] } });

    server.head.seq = 1;
    server.head.scopes[0].itemSeq = 0;
    server.rows.clear();
    const peer = await open(server, backing);
    expect(peer.getStatus().error).toBe("rollback");
    expect((await inspect(backing)).journal.get(id)).toMatchObject({ phase: "recovery", operation: { mutations: [edit] } });
    server.head.epoch.incarnation = "c".repeat(32);
    await peer.refresh();
    expect(peer.getRecovery()[0]?.operation.mutations).toEqual([edit]);
  });

  it("dismisses exact recovery after reading the restored page and keeps work the server lacks", async () => {
    const server = new FakeSurface();
    const storage = durableStorage();
    const client = await open(server, storage);
    const kept = addText(server.sheet);
    const lost = addText(server.sheet);
    await client.commit([kept]);
    await client.refresh();
    await client.commit([lost]);
    await client.refresh();
    server.rows.delete(lost.item.id);
    server.head.epoch.generation++;
    await client.refresh();
    expect(client.getRecovery().map((entry) => entry.operation.mutations)).toEqual([[lost]]);
  });

  it("persists an optimistic gesture and replays its exact operation after a commit with a lost response", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    const first = await open(server, storage);
    const create = addText(server.sheet);
    server.dropResponse = true;
    void first.commit([create]);
    expect(first.getItem(create.item.id)?.rev).toBe(1);
    await eventually(() => expect(server.rows.has(create.item.id)).toBe(true));
    await eventually(() => expect(first.getStatus().state).toBe("offline"));
    const frozen = server.history[0];
    const state = await storage.transact((value) => value);
    expect(state.journal.get(frozen.opId)?.phase).toBe("sent");
    expect(state.reads.get(server.sheet)?.cursor).toBe(1);
    first.stop();
    server.online = true;
    const second = await open(server, storage);
    expect(server.history).toEqual([frozen, frozen]);
    expect(server.replayed).toBe(1);
    expect(second.getItems(server.sheet)).toHaveLength(1);
    expect(second.getStatus().state).toBe("saved");
  });

  it("keeps the applied batch prefix, recovers a middle failure and its dependents, and resends an independent skip", async () => {
    const server = new FakeSurface();
    const initial = addText(server.sheet);
    server.remote([initial]);
    const client = await open(server, memoryStorage());
    const fail = vi.fn();
    client.onFailure(fail);
    server.online = false;
    const prefix = client.commit([addText(server.sheet)]);
    const first = client.commit([{ op: "update", id: initial.item.id, baseRev: 1, payload: { text: "local" } }]);
    const second = client.commit([{ op: "delete", id: initial.item.id, baseRev: 2 }]);
    const third = client.commit([addText(server.sheet)]);
    server.remote([{ op: "update", id: initial.item.id, baseRev: 1, payload: { text: "remote" } }]);
    await eventually(() => expect(client.getStatus().pending).toBe(4));
    server.online = true;
    client.setNetwork(true);
    await expect(prefix).resolves.toMatchObject({ outcome: "applied" });
    await expect(first).resolves.toMatchObject({ outcome: "conflict", error: "rev_mismatch" });
    await expect(second).resolves.toEqual({ outcome: "rejected", error: "dependency_failed" });
    await expect(third).resolves.toMatchObject({ outcome: "applied" });
    expect(client.getItem(initial.item.id)?.payload.text).toBe("remote");
    expect(server.batches.map((batch) => batch.length)).toEqual([4, 1]);
    expect(server.batches[1][0]).toEqual(server.batches[0][3]);
    expect(server.rows.size).toBe(3);
    expect(fail).toHaveBeenCalledTimes(2);
  });

  it("tracks per-scope cursors and treats hints as ordering suggestions only", async () => {
    const server = new FakeSurface();
    const second = uuidv7();
    server.remote([{ op: "addScope", scope: { id: second, kind: "sheet", order: "a1", height: 1000, paper: { kind: "blank" } } }]);
    const storage = memoryStorage();
    const client = await open(server, storage);
    const seen = (await storage.transact((s) => s)).reads.get(server.sheet)?.cursor;
    const remote = addText(second);
    server.remote([remote]);
    client.hint(server.head.seq + 10);
    client.hint(server.head.seq);
    await client.refresh();
    expect((await storage.transact((s) => s)).reads.get(server.sheet)?.cursor).toBe(seen);
    expect(client.isScopeLoaded(second)).toBe(false);
    client.loadScope(second);
    await eventually(() => expect(client.getItem(remote.item.id)).toBeDefined());
    expect(server.seenEtags.some(Boolean)).toBe(true);
  });

  it("discards interrupted staging and full-reads after a purge invalidates a continuation", async () => {
    const server = new FakeSurface();
    const old = addText(server.sheet);
    const storage = memoryStorage();
    server.pageSize = 1;
    server.remote([old]);
    const client = await open(server, storage);
    const incoming = [addText(server.sheet), addText(server.sheet)];
    server.remote(incoming);
    server.beforeRead = (query) => {
      if (!query.has("next")) return;
      expect(client.getItems(server.sheet)).toHaveLength(1);
      const old = server.rows.values().next().value!;
      server.rows.delete(old.item.id);
      server.head.lowWater = server.head.seq;
      server.beforeRead = undefined;
    };
    await client.refresh();
    expect(client.getItems(server.sheet).map((i) => i.id)).toEqual(incoming.map((m) => m.item.id));
    expect(server.queries.some((q) => q.has("next"))).toBe(true);
    expect(server.queries.filter((q) => !q.size)).toHaveLength(2);
  });

  it("keeps locked operations, recovers pending work on role loss, and clears cached content on access loss", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    const remote = addText(server.sheet);
    server.remote([remote]);
    const client = await open(server, storage);
    server.head.actions = { edit: false, reason: "locked" };
    const pending = client.commit([addText(server.sheet)]);
    await eventually(() => expect(client.getStatus().readOnlyReason).toBe("locked"));
    expect(client.getStatus().pending).toBe(1);
    expect(server.history).toHaveLength(0);
    server.head.actions = { edit: true };
    await client.refresh();
    await expect(pending).resolves.toMatchObject({ outcome: "applied" });
    server.head.actions = { edit: false, reason: "role" };
    const refused = client.commit([addText(server.sheet)]);
    await expect(refused).resolves.toMatchObject({ error: "role" });
    expect(client.getItem(remote.item.id)).toBeDefined();
    server.reachable = false;
    await client.refresh();
    await eventually(() => expect(client.getStatus().error).toBe("access"));
    expect(client.getItems(server.sheet)).toEqual([]);
    expect((await storage.transact((s) => s)).manifest).toBeUndefined();
    expect(client.getRecovery()).toHaveLength(1);
  });

  it("freezes a rollback until the incarnation changes and keeps acknowledged edits for review", async () => {
    const server = new FakeSurface();
    const client = await open(server, memoryStorage());
    const copy = addText(server.sheet);
    await expect(client.commit([copy])).resolves.toMatchObject({ outcome: "applied" });
    await eventually(() => expect(client.getStatus().state).toBe("saved"));
    await client.refresh();
    server.head.seq = 1;
    server.head.scopes[0].itemSeq = 0;
    server.rows.clear();
    await client.refresh();
    expect(client.getStatus()).toMatchObject({ error: "rollback", canEdit: false });
    expect(client.getRecovery()[0]?.operation.mutations).toEqual([copy]);
    server.head.epoch = { incarnation: "b".repeat(32), generation: 1 };
    await client.refresh();
    expect(client.getStatus().canEdit).toBe(true);
    expect(server.history).toHaveLength(1);
  });

  it("duplicates a locally read sheet through explicit operations with stable derived ids", async () => {
    const server = new FakeSurface();
    const source = addText(server.sheet);
    server.remote([source]);
    const client = await open(server, memoryStorage());
    const duplicate = uuidv7();
    expect(await client.commit([{ op: "duplicateScope", id: duplicate, sourceId: server.sheet, order: "a1" }])).toMatchObject({ outcome: "applied" });
    expect(server.history[0].mutations.map((m) => m.op)).toEqual(["addScope", "create"]);
    expect(client.getItems(duplicate).map((i) => i.id)).toEqual([derivedItemId(duplicate, source.item.id)]);
  });

  it("serializes senders across tabs and never sends an old account's outbox using a new session", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    const tabA = await open(server, storage);
    const tabB = await open(server, storage);
    server.beforeSend = () => new Promise((resolve) => setTimeout(resolve, 30));
    const a = addText(server.sheet);
    const b = addText(server.sheet);
    await Promise.all([tabA.commit([a]), tabB.commit([b])]);
    expect(server.maxSends).toBe(1);
    await tabB.refresh();
    await eventually(() => expect(tabB.getItems(server.sheet)).toHaveLength(2));
    server.online = false;
    const privateEdit = addText(server.sheet);
    void tabA.commit([privateEdit]);
    await eventually(() => expect(tabA.getStatus().pending).toBe(1));
    expect(tabA.getStatus().durable).toBe(false);
    server.account = "other";
    server.online = true;
    tabA.setNetwork(true);
    await eventually(() => expect(tabA.getStatus().error).toBe("session"));
    expect(tabA.getItems(server.sheet)).toHaveLength(0);
    expect(server.rows.has(privateEdit.item.id)).toBe(false);
    await open(server, memoryStorage(), "other");
    expect(server.rows.has(privateEdit.item.id)).toBe(false);
    server.account = ACCOUNT;
    await open(server, storage);
    expect(server.rows.has(privateEdit.item.id)).toBe(true);
  });
  it("pulls past a lost receipt and retains a sent gesture as uncertain", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    const client = await open(server, storage);
    const create = addText(server.sheet);
    server.dropResponse = true;
    const pending = client.commit([create]);
    await eventually(() => expect(client.getStatus().state).toBe("offline"));
    server.receipts.clear();
    server.head.lowWater = server.head.seq;
    server.online = true;
    client.setNetwork(true);
    await expect(pending).resolves.toMatchObject({ error: "rebase_required" });
    expect(client.getRecovery()[0]?.uncertain).toBe(true);
    expect(client.getItem(create.item.id)).toBeDefined();
    expect(server.history).toHaveLength(2);
    // Its create id is on the server: the operation committed, and a copy would duplicate the ink.
    const entry = client.getRecovery()[0]!;
    await eventually(() => expect(client.getRecovery()).toEqual([]));
    expect(client.canCopyRecovery(entry.operation.opId)).toBe(false);
    await client.copyRecovery(entry.operation.opId);
    expect([...server.rows.values()].filter((row) => row.item.payload.text === "ink")).toHaveLength(1);
  });

  it("does not show a gesture as kept on this device before it is in the journal", async () => {
    const server = new FakeSurface();
    const inner = memoryStorage();
    const gate: { hold?: Promise<void> } = {};
    const storage: SurfaceStorage = {
      durable: true,
      async transact(change) {
        await gate.hold;
        return inner.transact(change);
      },
      exclusive: (work) => inner.exclusive(work),
    };
    const client = await open(server, storage);
    server.online = false;
    client.setNetwork(false);
    let release!: () => void;
    gate.hold = new Promise((resolve) => (release = resolve));
    void client.commit([addText(server.sheet)]);
    expect(client.getStatus()).toMatchObject({ state: "saving", pending: 1 });
    release();
    await eventually(() => expect(client.getStatus()).toMatchObject({ state: "offline", pending: 1 }));
  });

  it("offers to apply an acknowledged edit again only where the item is still as it was before it", async () => {
    const server = new FakeSurface();
    const own = addText(server.sheet);
    const client = await open(server, memoryStorage());
    await expect(client.commit([own])).resolves.toMatchObject({ outcome: "applied" });
    await expect(client.commit([{ op: "update", id: own.item.id, baseRev: 1, payload: { x: 5 } }])).resolves.toMatchObject({ outcome: "applied" });
    await client.refresh();
    server.remote([{ op: "update", id: own.item.id, baseRev: 2, payload: { x: 9 } }]);
    server.head.epoch.generation++;
    await client.refresh();
    const move = client.getRecovery().find((entry) => entry.operation.mutations[0]?.op === "update")!;
    expect(client.compareRecovery(move)).toBe("changed");
    // Applying the edit's change again over someone else's later edit would apply it twice.
    expect(client.canReapply(move.operation.opId)).toBe(false);
  });

  it("does not revive a stroke after a partial erase loses to a whole erase", async () => {
    const server = new FakeSurface();
    const old = addText(server.sheet);
    server.remote([old]);
    const client = await open(server, memoryStorage());
    const piece = addText(server.sheet);
    server.online = false;
    const pending = client.commit([{ op: "delete", id: old.item.id, baseRev: 1 }, piece]);
    server.remote([{ op: "delete", id: old.item.id, baseRev: 1 }]);
    server.online = true;
    client.setNetwork(true);
    await expect(pending).resolves.toMatchObject({ outcome: "conflict", error: "item_deleted" });
    expect(client.getItems(server.sheet)).toEqual([]);
    expect(server.rows.has(piece.item.id)).toBe(false);
  });

  it.each(["scope_deleted", "scope_changed"] as const)("keeps offline ink in recovery after %s", async (code) => {
    const server = new FakeSurface();
    const sheet = uuidv7();
    server.remote([{ op: "addScope", scope: { id: sheet, kind: "sheet", order: "a1", height: 1000, paper: { kind: "blank" } } }]);
    const client = await open(server, memoryStorage());
    server.online = false;
    const ink = addText(sheet);
    const pending = client.commit([ink]);
    server.remote([{ op: "deleteScope", id: sheet, baseRev: 1, baseItemSeq: 0 }]);
    if (code === "scope_changed") server.remote([{ op: "restoreScope", id: sheet, baseRev: 2 }]);
    server.online = true;
    client.setNetwork(true);
    await expect(pending).resolves.toMatchObject({ error: code });
    expect(client.getRecovery()[0]?.operation.mutations).toEqual([ink]);
    expect(server.rows.has(ink.item.id)).toBe(false);
  });

  it("moves pending writes to recovery on a generation change before sending", async () => {
    const server = new FakeSurface();
    const client = await open(server, memoryStorage());
    server.online = false;
    const pending = client.commit([addText(server.sheet)]);
    server.head.epoch.generation++;
    server.head.lowWater = ++server.head.seq;
    server.online = true;
    client.setNetwork(true);
    await expect(pending).resolves.toMatchObject({ error: "stale_epoch" });
    expect(server.history).toHaveLength(0);
    expect(client.getStatus().canEdit).toBe(true);
  });

  it.each(["item_exists", "scope_exists", "scope_not_deleted"] as const)("reports %s and keeps the original intent", async (code) => {
    const server = new FakeSurface();
    const client = await open(server, memoryStorage());
    const item = addText(server.sheet);
    const scope = { op: "addScope" as const, scope: { id: uuidv7(), kind: "sheet" as const, order: "a1", height: 1000, paper: { kind: "blank" } } };
    const mutation = code === "item_exists" ? item : code === "scope_exists" ? scope : { op: "restoreScope" as const, id: server.sheet, baseRev: 1 };
    server.online = false;
    const pending = client.commit([mutation]);
    if (code === "scope_exists") server.remote([scope]);
    if (code === "item_exists") server.remote([item]);
    server.online = true;
    client.setNetwork(true);
    await expect(pending).resolves.toMatchObject({ error: code });
    if (code === "scope_not_deleted") expect(client.getRecovery()[0]?.operation.mutations).toEqual([mutation]);
    else await eventually(() => expect(client.getRecovery()).toEqual([]));
  });

  it("loads the Whiteboard scope from the manifest and supports read-only public polling", async () => {
    const server = new FakeSurface();
    server.head.pageType = "whiteboard";
    server.sheet = server.pageId;
    server.head.scopes = [{ ...makeScope(server.sheet, 1), kind: "board", height: null, paper: null }];
    const client = new SyncedSurfaceStore({ pageId: server.pageId, type: "whiteboard", accountId: ACCOUNT, storage: memoryStorage(), transport: server });
    stores.push(client);
    // An empty board has no item to announce: the read finishing is the news.
    const announced: boolean[] = [];
    client.subscribe((change) => change.items.has(server.sheet) && announced.push(client.isScopeLoaded(server.sheet)));
    await client.start();
    expect(client.isScopeLoaded(server.sheet)).toBe(true);
    expect(announced).toEqual([true]);
    const transport: SurfaceTransport = {
      verify: vi.fn(),
      send: vi.fn(),
      items: server.items.bind(server),
      async manifest() {
        const { actions: _actions, limits: _limits, ...data } = server.head;
        return { data: structuredClone(data) };
      },
    };
    const publicStore = await open(server, memoryStorage(), ACCOUNT, { transport, accountId: undefined });
    const create = addText(server.sheet);
    await expect(publicStore.commit([create])).resolves.toMatchObject({ error: "read_only" });
    server.remote([create]);
    await publicStore.refresh();
    expect(publicStore.getItem(create.item.id)).toBeDefined();
    expect(transport.verify).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  });
  it("restarts an expired continuation from the last committed cursor", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    server.pageSize = 1;
    const client = await open(server, storage);
    const original = (await storage.transact((state) => state)).reads.get(server.sheet)?.cursor;
    server.remote([addText(server.sheet), addText(server.sheet)]);
    server.beforeRead = (query) => {
      if (!query.has("next")) return;
      expect(client.getItems(server.sheet)).toEqual([]);
      server.beforeRead = undefined;
      throw new SurfaceHttpError(410, "resync_required", { reason: "continuation_expired" });
    };
    await client.refresh();
    expect(server.queries.filter((q) => q.get("since") === String(original))).toHaveLength(2);
    expect(client.getItems(server.sheet)).toHaveLength(2);
  });

  it("retains a locally invalid authored operation for export and sends nothing", async () => {
    const server = new FakeSurface();
    const client = await open(server, memoryStorage());
    const invalid = addText(server.sheet);
    invalid.item.payload.size = 0;
    await expect(client.commit([invalid])).resolves.toMatchObject({ error: "invalid_input" });
    expect(client.recoveryExport().gestures[0]?.operation.mutations).toEqual([invalid]);
    expect(client.getItem(invalid.item.id)).toBeUndefined();
    expect(server.history).toHaveLength(0);
  });

  it("reports restored differences and can copy authored ink from a purged scope to a new sheet", async () => {
    const server = new FakeSurface();
    const old = addText(server.sheet);
    const client = await open(server, memoryStorage());
    await expect(client.commit([old])).resolves.toMatchObject({ outcome: "applied" });
    await client.refresh();
    server.rows.clear();
    server.head.scopes = [makeScope(uuidv7(), 1)];
    server.head.epoch.incarnation = "c".repeat(32);
    server.head.seq = 1;
    await client.refresh();
    const edit = client.getRecovery()[0];
    expect(client.compareRecovery(edit)).toBe("changed");
    await client.copyRecovery(edit.operation.opId);
    expect(client.getRecovery()).toEqual([]);
    expect([...server.rows.values()][0].item).toMatchObject({ payload: old.item.payload });
    expect([...server.rows.values()][0].item.id).not.toBe(old.item.id);
    expect(server.head.scopes).toHaveLength(2);
  });

  it("keeps a batch whose answer arrived as sent when this tab signs out before recording it", async () => {
    const server = new FakeSurface();
    const storage = memoryStorage();
    let active = true;
    const client = await open(server, storage, ACCOUNT, { active: () => active });
    const edit = addText(server.sheet);
    // Another tab starts signing out while the answer is on its way: the server has applied the batch.
    server.afterSend = () => {
      active = false;
    };
    void client.commit([edit]);
    await eventually(() => expect(client.getStatus().error).toBe("session"));
    expect(server.rows.has(edit.item.id)).toBe(true);
    const [entry] = (await inspect(storage)).journal.values();
    expect(entry.phase).toBe("sent");

    // If the page changes generation before the retry, the operation is uncertain, not "never sent".
    server.afterSend = undefined;
    server.head.epoch.generation++;
    server.remote([{ op: "update", id: edit.item.id, baseRev: 1, payload: { text: "later" } }]);
    active = true;
    const next = await open(server, storage);
    expect(next.getRecovery().find((g) => g.operation.opId === entry.operation.opId)?.uncertain).toBe(true);
  });

  it("still shows a page when this device has no room left to keep what it read", async () => {
    const server = new FakeSurface();
    const remote = addText(server.sheet);
    server.remote([remote]);
    const key = JSON.stringify(["https://nibloft.example", ACCOUNT, server.pageId]);
    // The manifest fits; the sheet's items do not.
    idb.state.failPut = (key) => Array.isArray(key) && key[1] === "read";
    try {
      const client = await open(server, browserStorage(key));
      await eventually(() => expect(client.getItem(remote.item.id)).toBeDefined());
      expect(client.getStatus()).toMatchObject({ durable: false, disconnected: false });
    } finally {
      idb.state.failPut = undefined;
      idb.data.clear();
    }
  });

  it("backs off when the server keeps asking to retry at once", async () => {
    const server = new FakeSurface();
    const client = await open(server, memoryStorage());
    // Retry-After: 0, or an HTTP date already past on this device's clock.
    server.readError = new SurfaceHttpError(429, "too_many_requests", {}, 0);
    const before = server.seenEtags.length;
    void client.refresh();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.seenEtags.length - before).toBeLessThanOrEqual(2);
    expect(client.getStatus().error).toBe("rate_limit");
  });
});

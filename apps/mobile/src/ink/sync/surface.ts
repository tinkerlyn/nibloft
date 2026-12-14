import type { Replica, Task, WriteTransaction, ReadTransaction } from "../../storage";
import {
  compareByOrder,
  keyBetween,
  type MergePatch,
  type SurfaceEpoch,
  type SurfaceItemsPage,
  type SurfaceManifest,
  type SurfaceMutation,
  type SurfaceOpResult,
  type SurfaceOperation,
  type SurfaceScope,
  type StrokePayload,
} from "../../reuse/surface";
import type { InkEdit, SurfaceInkItem } from "../store";
import { newUuid } from "./uuid";

/**
 * The iPad side of docs/SURFACE_SYNC.md for one Notebook or Whiteboard page.
 *
 * Every finished gesture is one surface operation, written to `surface_ink_ops` in the same SQLite transaction that
 * makes it visible locally, before any network use. Confirmed items mirror the server. The view is the confirmed items
 * with the queued operations applied in journal order, so a stroke survives a force quit right after the Pencil lifts
 * and shows again offline. A pull never turns remote differences into outbound edits.
 */

export type LocalItem = { id: string; scopeId: string; type: string; order: string; rev: number; payload: Record<string, unknown> };
type Frozen = { incarnation: string; generation: number; baseSeq: number };
type PendingOp = { sequence: number; opId: string; mutations: SurfaceMutation[]; frozen: Frozen | null };

export class ResyncRequired extends Error {
  constructor(readonly reason: string) {
    super(`Surface resync required: ${reason}`);
  }
}
export class SurfaceUnavailable extends Error {
  constructor(
    readonly reason: "read_only" | "offline" | "rejected" | "throttled",
    readonly retryAfterMs?: number,
  ) {
    super(`Surface unavailable: ${reason}`);
  }
}

export interface SurfaceTransport {
  manifest(pageId: string, etag: string | null): Promise<{ notModified: true } | { notModified: false; manifest: SurfaceManifest; etag: string | null }>;
  items(pageId: string, scopeId: string, query: { since?: number; epoch?: SurfaceEpoch; next?: string }): Promise<SurfaceItemsPage>;
  ops(pageId: string, operations: SurfaceOperation[]): Promise<SurfaceOpResult[]>;
}

export type SurfaceSnapshot = {
  manifest: SurfaceManifest | null;
  /** Live sheets or the board, in order, including sheets added on this iPad and not yet sent. */
  scopes: readonly SurfaceScope[];
  items: readonly LocalItem[];
  pending: number;
  failed: number;
  editable: boolean;
};

export function* canWriteInk(tx: ReadTransaction): Task<boolean> {
  const [unlocked] = yield* tx.all("SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM sync_recovery)");
  return !!unlocked;
}

type ItemRow = { id: string; scope_id: string; type: string; ord: string; rev: number; payload: string };
type OpRow = { sequence: number; op_id: string; mutations: string; frozen: string | null };

/** Apply mutations to a map of items. Returns false if a mutation's precondition no longer holds. */
export function applyMutations(items: Map<string, LocalItem>, mutations: readonly SurfaceMutation[]): boolean {
  let ok = true;
  for (const mutation of mutations) {
    if (mutation.op === "create") {
      const { item } = mutation;
      if (items.has(item.id)) ok = false;
      items.set(item.id, { id: item.id, scopeId: item.scopeId, type: item.type, order: item.order, rev: 1, payload: item.payload as Record<string, unknown> });
    } else if (mutation.op === "delete") {
      if (!items.delete(mutation.id)) ok = false;
    } else if (mutation.op === "update") {
      const current = items.get(mutation.id);
      if (!current) {
        ok = false;
        continue;
      }
      items.set(mutation.id, {
        ...current,
        rev: current.rev + 1,
        order: mutation.order ?? current.order,
        payload: mutation.payload ? mergePatch(current.payload, mutation.payload) : current.payload,
      });
    }
  }
  return ok;
}

function mergePatch(target: Record<string, unknown>, patch: MergePatch): Record<string, unknown> {
  const result = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (typeof value === "object" && !Array.isArray(value) && typeof result[key] === "object" && result[key] && !Array.isArray(result[key]))
      result[key] = mergePatch(result[key] as Record<string, unknown>, value as MergePatch);
    else result[key] = value;
  }
  return result;
}

export const sortItems = (items: Iterable<LocalItem>) => [...items].sort(compareByOrder);

/** Mutations for one native gesture on one scope: deletes at the expected revs, creates with order keys in place. */
export function gestureMutations(view: readonly LocalItem[], scopeId: string, edits: readonly InkEdit[]): SurfaceMutation[] {
  const scoped = sortItems(view.filter((item) => item.scopeId === scopeId));
  const byId = new Map(scoped.map((item) => [item.id, item]));
  const mutations: SurfaceMutation[] = [];
  let top = scoped.at(-1)?.order ?? null;
  for (const edit of edits) {
    const strokes = edit.items.filter((item): item is SurfaceInkItem => "payload" in item);
    const target = edit.replace === undefined ? undefined : byId.get(edit.replace);
    if (edit.replace !== undefined && !target) throw new Error("Ink changed while erasing. Retry on the latest drawing.");
    let low: string | null;
    let high: string | null;
    if (target) {
      const index = scoped.indexOf(target);
      low = scoped[index - 1]?.order ?? null;
      high = scoped[index + 1]?.order ?? null;
      mutations.push({ op: "delete", id: target.id, baseRev: target.rev });
    } else {
      low = top;
      high = null;
    }
    for (const stroke of strokes) {
      const order = keyBetween(low, high);
      low = order;
      if (!target) top = order;
      mutations.push({ op: "create", item: { id: stroke.id, scopeId, type: "stroke", order, payload: stroke.payload } });
    }
  }
  return mutations;
}

export class SurfaceInkSync {
  private confirmed = new Map<string, LocalItem>();
  private ops: PendingOp[] = [];
  private failed = 0;
  private manifest: SurfaceManifest | null = null;
  private etag: string | null = null;
  private cursors = new Map<string, { cursor: number; epoch: SurfaceEpoch }>();
  private listeners = new Set<() => void>();
  private snapshot: SurfaceSnapshot = { manifest: null, scopes: [], items: [], pending: 0, failed: 0, editable: true };
  private loading?: Promise<void>;
  private running?: Promise<void>;
  private again = false;
  private readOnly = false;
  /** Gestures are journalled one at a time, each against the view that includes the previous one. */
  private commits: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly replica: Replica,
    readonly pageId: string,
    private readonly transport: SurfaceTransport,
    private readonly now: () => number = Date.now,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  load() {
    this.loading ??= this.readLocal().catch((error: unknown) => {
      this.loading = undefined;
      throw error;
    });
    return this.loading;
  }

  private async readLocal() {
    const pageId = this.pageId;
    const state = await this.replica.readSnapshot(function* (tx) {
      const items = yield* tx.all<ItemRow>("SELECT id, scope_id, type, ord, rev, payload FROM surface_ink_items WHERE page_id = ?", [pageId]);
      const [head] = yield* tx.all<{ manifest: string; etag: string | null }>("SELECT manifest, etag FROM surface_ink_heads WHERE page_id = ?", [pageId]);
      const cursors = yield* tx.all<{ scope_id: string; cursor: number; incarnation: string; generation: number }>(
        "SELECT scope_id, cursor, incarnation, generation FROM surface_ink_cursors WHERE page_id = ?",
        [pageId],
      );
      const ops = yield* tx.all<OpRow>(
        "SELECT sequence, op_id, mutations, frozen FROM surface_ink_ops WHERE page_id = ? AND state = 'queued' ORDER BY sequence",
        [pageId],
      );
      const [failed] = yield* tx.all<{ n: number }>("SELECT count(*) AS n FROM surface_ink_ops WHERE page_id = ? AND state = 'failed'", [pageId]);
      return { items, head, cursors, ops, failed: failed?.n ?? 0 };
    });
    this.confirmed = new Map(state.items.map((row) => [row.id, rowItem(row)]));
    if (state.head) {
      this.manifest = JSON.parse(state.head.manifest) as SurfaceManifest;
      this.etag = state.head.etag;
    }
    this.cursors = new Map(
      state.cursors.map((row) => [row.scope_id, { cursor: row.cursor, epoch: { incarnation: row.incarnation, generation: row.generation } }]),
    );
    this.ops = state.ops.map(opFromRow);
    this.failed = state.failed;
    this.publish();
  }

  /** The view: confirmed items with queued operations applied in order. */
  view(): LocalItem[] {
    const items = new Map(this.confirmed);
    for (const op of this.ops) applyMutations(items, op.mutations);
    return sortItems(items.values());
  }

  scopes(): SurfaceScope[] {
    const scopes = new Map((this.manifest?.scopes ?? []).map((scope) => [scope.id, scope]));
    for (const op of this.ops) {
      for (const mutation of op.mutations) {
        if (mutation.op !== "addScope" || scopes.has(mutation.scope.id)) continue;
        const now = new Date(0).toISOString();
        scopes.set(mutation.scope.id, { ...mutation.scope, rev: 0, seq: 0, itemSeq: 0, itemCount: 0, createdAt: now, updatedAt: now, deletedAt: null });
      }
    }
    return [...scopes.values()].filter((scope) => scope.deletedAt === null).sort(compareByOrder);
  }

  /** Journal a new blank sheet after the last one, with the last sheet's paper and height. Returns its ID. */
  async addSheet(): Promise<string> {
    await this.load();
    const sheets = this.scopes().filter((scope) => scope.kind === "sheet");
    const last = sheets.at(-1);
    const id = newUuid(this.now());
    const { kind = "ruled", spacing, margin, color } = last?.paper ?? { kind: "ruled", spacing: 33.33 };
    const paper = {
      kind,
      ...(spacing !== undefined ? { spacing } : {}),
      ...(margin !== undefined ? { margin } : {}),
      ...(color !== undefined ? { color } : {}),
    };
    await this.enqueue([{ op: "addScope", scope: { id, kind: "sheet", order: keyBetween(last?.order ?? null, null), height: last?.height ?? 1414.2, paper } }]);
    return id;
  }

  private publish() {
    this.snapshot = {
      manifest: this.manifest,
      scopes: this.scopes(),
      items: this.view(),
      pending: this.ops.length,
      failed: this.failed,
      editable: !this.readOnly && (this.manifest ? this.manifest.actions.edit : true),
    };
    for (const listener of this.listeners) listener();
  }

  /** Journal one gesture. Resolves once the operation is durable on this iPad. */
  commit(scopeId: string, edits: readonly InkEdit[]): Promise<string | undefined> {
    const next = this.commits.then(async () => {
      await this.load();
      const mutations = gestureMutations(this.view(), scopeId, edits);
      if (!mutations.length) return undefined;
      return this.enqueue(mutations);
    });
    this.commits = next.catch(() => undefined);
    return next;
  }

  async enqueue(mutations: SurfaceMutation[]): Promise<string> {
    await this.load();
    const opId = newUuid();
    const pageId = this.pageId;
    const createdAt = this.now();
    const sequence = await this.replica.write(function* (tx) {
      if (!(yield* canWriteInk(tx))) throw new Error("This account is locked. Sign in again to keep drawing.");
      const result = yield* tx.run(
        { table: "surface_ink_ops", key: opId },
        "INSERT INTO surface_ink_ops(op_id, page_id, mutations, created_at) VALUES (?, ?, ?, ?)",
        [opId, pageId, JSON.stringify(mutations), createdAt],
      );
      return Number(result.lastInsertRowId);
    });
    this.ops.push({ sequence, opId, mutations, frozen: null });
    this.publish();
    return opId;
  }

  /** Pull, then send queued operations. Concurrent calls coalesce into one more pass. */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.load();
          await this.pull();
          await this.send();
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /** Read the manifest and every changed scope (SURFACE_SYNC.md "Items of a scope"). */
  async pull(force = false): Promise<void> {
    const answer = await this.transport.manifest(this.pageId, force ? null : this.etag);
    if (answer.notModified && !force && this.manifest) {
      await this.readScopes(this.manifest);
      return;
    }
    if (answer.notModified) return;
    const manifest = answer.manifest;
    const epochChanged = this.manifest !== null && !sameEpoch(this.manifest.epoch, manifest.epoch);
    if (epochChanged) {
      this.cursors.clear();
      for (const op of this.ops) op.frozen = null;
    }
    this.manifest = manifest;
    this.etag = answer.etag;
    const pageId = this.pageId;
    const ops = this.ops;
    await this.replica.write(function* (tx) {
      yield* tx.run({ table: "surface_ink_heads", key: pageId }, "INSERT OR REPLACE INTO surface_ink_heads(page_id, manifest, etag) VALUES (?, ?, ?)", [
        pageId,
        JSON.stringify(manifest),
        answer.etag,
      ]);
      if (epochChanged) {
        yield* tx.run({ table: "surface_ink_cursors", key: pageId }, "DELETE FROM surface_ink_cursors WHERE page_id = ?", [pageId]);
        for (const op of ops) yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET frozen = NULL WHERE op_id = ?", [op.opId]);
      }
    });
    this.readOnly = !manifest.actions.edit;
    await this.readScopes(manifest);
    this.publish();
  }

  private needsRead(manifest: SurfaceManifest, scope: SurfaceScope) {
    const known = this.cursors.get(scope.id);
    if (!known || !sameEpoch(known.epoch, manifest.epoch)) return true;
    return scope.itemSeq > known.cursor || known.cursor < manifest.lowWater || known.cursor > manifest.seq;
  }

  private async readScopes(manifest: SurfaceManifest) {
    const wanted = manifest.scopes.filter((scope) => scope.deletedAt === null && (scope.kind === "sheet" || scope.kind === "board"));
    for (const scope of wanted) {
      if (!this.needsRead(manifest, scope)) continue;
      await this.readScope(manifest, scope.id);
    }
    // Items of deleted or unknown scopes are no longer shown.
    const live = new Set(wanted.map((scope) => scope.id));
    const stale = [...this.confirmed.values()].filter((item) => !live.has(item.scopeId));
    if (stale.length) {
      for (const item of stale) this.confirmed.delete(item.id);
      const pageId = this.pageId;
      await this.replica.write(function* (tx) {
        for (const item of stale)
          yield* tx.run({ table: "surface_ink_items", key: item.id }, "DELETE FROM surface_ink_items WHERE page_id = ? AND id = ?", [pageId, item.id]);
      });
      this.publish();
    }
  }

  private async readScope(manifest: SurfaceManifest, scopeId: string) {
    const known = this.cursors.get(scopeId);
    let delta = known && sameEpoch(known.epoch, manifest.epoch) && known.cursor >= manifest.lowWater && known.cursor <= manifest.seq ? known.cursor : undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const pages: SurfaceItemsPage[] = [];
        let page = await this.transport.items(this.pageId, scopeId, delta === undefined ? {} : { since: delta, epoch: manifest.epoch });
        pages.push(page);
        while (page.next !== null) {
          page = await this.transport.items(this.pageId, scopeId, { next: page.next });
          pages.push(page);
        }
        await this.applyRead(scopeId, pages, delta === undefined);
        return;
      } catch (error) {
        if (!(error instanceof ResyncRequired) || delta === undefined) throw error;
        delta = undefined;
      }
    }
  }

  private async applyRead(scopeId: string, pages: SurfaceItemsPage[], full: boolean) {
    const last = pages.at(-1)!;
    const epoch = last.epoch;
    const cursor = last.cursor!;
    const upserts = new Map<string, LocalItem>();
    const deletes = new Set<string>();
    for (const page of pages) {
      for (const item of page.items) {
        upserts.set(item.id, {
          id: item.id,
          scopeId: item.scopeId,
          type: item.type,
          order: item.order,
          rev: item.rev,
          payload: item.payload as Record<string, unknown>,
        });
        deletes.delete(item.id);
      }
      for (const tomb of page.deleted) {
        upserts.delete(tomb.id);
        deletes.add(tomb.id);
      }
    }
    const missing = full ? [...this.confirmed.values()].filter((item) => item.scopeId === scopeId && !upserts.has(item.id)).map((item) => item.id) : [];
    for (const id of missing) deletes.add(id);
    const pageId = this.pageId;
    const confirmed = this.confirmed;
    const write = [...upserts.values()].filter((item) => full || (confirmed.get(item.id)?.rev ?? 0) < item.rev);
    await this.replica.write(function* (tx: WriteTransaction) {
      for (const item of write) {
        yield* tx.run(
          { table: "surface_ink_items", key: item.id },
          `INSERT OR REPLACE INTO surface_ink_items(page_id, id, scope_id, type, ord, rev, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [pageId, item.id, item.scopeId, item.type, item.order, item.rev, JSON.stringify(item.payload)],
        );
      }
      for (const id of deletes)
        yield* tx.run({ table: "surface_ink_items", key: id }, "DELETE FROM surface_ink_items WHERE page_id = ? AND id = ?", [pageId, id]);
      yield* tx.run(
        { table: "surface_ink_cursors", key: `${pageId}:${scopeId}` },
        "INSERT OR REPLACE INTO surface_ink_cursors(page_id, scope_id, cursor, incarnation, generation) VALUES (?, ?, ?, ?, ?)",
        [pageId, scopeId, cursor, epoch.incarnation, epoch.generation],
      );
    });
    for (const item of write) confirmed.set(item.id, item);
    for (const id of deletes) confirmed.delete(id);
    this.cursors.set(scopeId, { cursor, epoch });
    this.publish();
  }

  /** Send queued operations in journal order, freezing each one's epoch and base before its first send. */
  private async send() {
    for (let pass = 0; pass < 24 && this.ops.length && this.manifest && !this.readOnly; pass++) {
      const manifest = this.manifest;
      const limit = Math.min(manifest.limits.opsPerRequest, 50);
      const batch = this.ops.slice(0, limit);
      const freeze = batch.filter((op) => !op.frozen);
      if (freeze.length) {
        const frozen: Frozen = { incarnation: manifest.epoch.incarnation, generation: manifest.epoch.generation, baseSeq: this.baseSeq() };
        for (const op of freeze) op.frozen = frozen;
        await this.replica.write(function* (tx) {
          for (const op of freeze)
            yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET frozen = ? WHERE op_id = ?", [
              JSON.stringify(frozen),
              op.opId,
            ]);
        });
      }
      let results: SurfaceOpResult[];
      try {
        results = await this.transport.ops(
          this.pageId,
          batch.map((op) => ({ opId: op.opId, ...op.frozen!, mutations: op.mutations })),
        );
      } catch (error) {
        if (error instanceof SurfaceUnavailable && error.reason === "read_only") {
          this.readOnly = true;
          this.publish();
          return;
        }
        if (error instanceof SurfaceUnavailable && error.reason === "rejected") {
          await this.fail(batch, "rejected");
          continue;
        }
        throw error;
      }
      let repull = false;
      for (const [index, result] of results.entries()) {
        const op = batch[index];
        if (!op || result.opId !== op.opId) break;
        if (result.outcome === "applied") await this.acknowledge(op, result);
        else if (result.outcome === "skipped") repull = true;
        else if (result.outcome === "rejected" && (result.error === "stale_epoch" || result.error === "rebase_required" || result.error === "base_ahead")) {
          await this.rebase();
          repull = true;
          break;
        } else {
          // A conflict or refusal: the first change committed wins. Keep the operation for recovery, off the view.
          await this.fail([op], result.outcome === "conflict" ? result.error : result.error);
          repull = true;
        }
      }
      if (repull) await this.pull(true);
    }
  }

  /** baseSeq: the highest committed seq seen in this epoch from a manifest or a completed item read. */
  private baseSeq() {
    const manifest = this.manifest!;
    let seq = manifest.seq;
    for (const { cursor, epoch } of this.cursors.values()) if (sameEpoch(epoch, manifest.epoch)) seq = Math.max(seq, cursor);
    return seq;
  }

  private async acknowledge(op: PendingOp, result: Extract<SurfaceOpResult, { outcome: "applied" }>) {
    const items = new Map(this.confirmed);
    applyMutations(items, op.mutations);
    const revs = new Map(result.items.map((target) => [target.id, target]));
    const pageId = this.pageId;
    const changed: LocalItem[] = [];
    const removed: string[] = [];
    for (const mutation of op.mutations) {
      const id = mutation.op === "create" ? mutation.item.id : mutation.op === "update" || mutation.op === "delete" ? mutation.id : undefined;
      if (!id) continue;
      const target = revs.get(id);
      const item = items.get(id);
      if (target?.deleted || !item) removed.push(id);
      else changed.push({ ...item, rev: target?.rev ?? item.rev });
    }
    await this.replica.write(function* (tx) {
      for (const item of changed)
        yield* tx.run(
          { table: "surface_ink_items", key: item.id },
          "INSERT OR REPLACE INTO surface_ink_items(page_id, id, scope_id, type, ord, rev, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [pageId, item.id, item.scopeId, item.type, item.order, item.rev, JSON.stringify(item.payload)],
        );
      for (const id of removed)
        yield* tx.run({ table: "surface_ink_items", key: id }, "DELETE FROM surface_ink_items WHERE page_id = ? AND id = ?", [pageId, id]);
      yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "DELETE FROM surface_ink_ops WHERE op_id = ?", [op.opId]);
    });
    for (const item of changed) this.confirmed.set(item.id, item);
    for (const id of removed) this.confirmed.delete(id);
    this.ops = this.ops.filter((entry) => entry !== op);
    this.publish();
  }

  private async fail(ops: PendingOp[], reason: string) {
    await this.replica.write(function* (tx) {
      for (const op of ops)
        yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET state = 'failed', error = ? WHERE op_id = ?", [reason, op.opId]);
    });
    const failed = new Set(ops);
    this.ops = this.ops.filter((op) => !failed.has(op));
    this.failed += ops.length;
    this.publish();
  }

  /**
   * After a stale epoch or an expired base: read everything again, then rebuild each queued operation against the
   * current items under a fresh operation ID (SURFACE_SYNC.md "Lifecycle and recovery"). Creates of new IDs keep
   * their content. A delete of a changed or missing stroke drops its operation, so an erase never brings back part
   * of a stroke someone else already removed.
   */
  private async rebase() {
    this.cursors.clear();
    this.etag = null;
    const pageId = this.pageId;
    await this.replica.write(function* (tx) {
      yield* tx.run({ table: "surface_ink_cursors", key: pageId }, "DELETE FROM surface_ink_cursors WHERE page_id = ?", [pageId]);
    });
    await this.pull(true);
    let items = new Map(this.confirmed);
    const keep: PendingOp[] = [];
    const drop: PendingOp[] = [];
    for (const op of this.ops) {
      const trial = new Map(items);
      const mutations = op.mutations.map((mutation) =>
        mutation.op === "delete" || mutation.op === "update" ? { ...mutation, baseRev: trial.get(mutation.id)?.rev ?? -1 } : mutation,
      );
      if (mutations.some((mutation) => "baseRev" in mutation && mutation.baseRev < 0) || !applyMutations(trial, mutations)) {
        drop.push(op);
        continue;
      }
      items = trial;
      keep.push({ ...op, opId: newUuid(), mutations, frozen: null });
    }
    const before = this.ops;
    await this.replica.write(function* (tx) {
      for (const [index, op] of before.entries()) {
        const next = keep.find((entry) => entry.sequence === op.sequence);
        if (next)
          yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET op_id = ?, mutations = ?, frozen = NULL WHERE sequence = ?", [
            next.opId,
            JSON.stringify(next.mutations),
            op.sequence,
          ]);
        else
          yield* tx.run(
            { table: "surface_ink_ops", key: op.opId },
            "UPDATE surface_ink_ops SET state = 'failed', error = 'rebase_conflict' WHERE sequence = ?",
            [before[index]!.sequence],
          );
      }
    });
    this.ops = keep;
    this.failed += drop.length;
    this.publish();
  }
}

function rowItem(row: ItemRow): LocalItem {
  return { id: row.id, scopeId: row.scope_id, type: row.type, order: row.ord, rev: row.rev, payload: JSON.parse(row.payload) as Record<string, unknown> };
}

function opFromRow(row: OpRow): PendingOp {
  return {
    sequence: row.sequence,
    opId: row.op_id,
    mutations: JSON.parse(row.mutations) as SurfaceMutation[],
    frozen: row.frozen ? (JSON.parse(row.frozen) as Frozen) : null,
  };
}

const sameEpoch = (a: SurfaceEpoch, b: SurfaceEpoch) => a.incarnation === b.incarnation && a.generation === b.generation;

/** Native ink items of one scope, in drawing order. */
export function strokeItems(items: readonly LocalItem[], scopeId: string): SurfaceInkItem[] {
  return items.filter((item) => item.scopeId === scopeId && item.type === "stroke").map((item) => ({ id: item.id, payload: item.payload as StrokePayload }));
}

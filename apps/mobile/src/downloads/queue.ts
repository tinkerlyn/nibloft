import { indexableDocument } from "../search/document";
import { finishSearchPurges, indexDocumentEntries } from "../search/indexing";
import { ConnectionError } from "../connection/errors";
import { ReplicaError, type Replica, type Task, type WriteTransaction } from "../storage";
import type { FileFingerprint } from "../storage/driver";
import { Queue } from "../storage/transaction";
import {
  bodyKind,
  defaultBudget,
  freeSpaceFloor,
  downloadView,
  emptyView,
  noRetry,
  planDownloads,
  type DownloadPage,
  type DownloadView,
  type FetchJob,
  type Pause,
  type Reason,
  type Readiness,
  type Selection,
  type Settings,
} from "./model";
import { downloadOwner, removeAsset, removePage, removePages } from "./purge";
import {
  DownloadFenced,
  dirtyPages,
  downloadGate,
  ensurePage,
  fence,
  hasDownloadTarget,
  readableRows,
  readData,
  readableGeneration,
  reconcileDormantPins,
  seedVisits,
  type DownloadData,
} from "./store";
import { DownloadFailure, type BodyRequest, type DownloadWire } from "./wire";

const concurrency = 3;
const metadataBatchSize = 48;
const chunkSize = 1024 * 1024;
const retryBase = 1_000;
const maxBackoff = 5 * 60_000;
const refreshAfter = 5 * 60_000;
const auditInterval = 7 * 24 * 60 * 60_000;
type Network = "wifi" | "metered" | "offline";
type MetadataWrite = { key: string; job: Exclude<FetchJob, { kind: "asset" }>; write: (tx: WriteTransaction) => Task<void> };
type Progress = { pageId: string; assetId?: string; bytes: number };
type Geometry = { additional: number; remaining: number };
export type DownloadServices = {
  wire: DownloadWire;
  now: () => number;
  freeBytes: () => Promise<number>;
  randomId: () => string;
  network: () => Network;
  account: () => boolean;
  fingerprint?: (path: string) => Promise<FileFingerprint>;
  digest: (path: string) => Promise<{ hash: string; size: number }>;
};

export class DownloadQueue {
  private view = emptyView;
  private listeners = new Set<() => void>();
  private running?: Promise<void>;
  private pending = false;
  private stopped = false;
  private detach: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private abort?: AbortController;
  private data?: DownloadData;
  private defaultBudgetBytes?: number;
  private budget?: number;
  private seed = true;
  private reconcileAfter = -Infinity;
  private refreshDue = new Map<string, number>();
  private invalid = true;
  private gate?: string;
  private statuses: ReadonlyMap<string, Readiness["status"]> = new Map();
  private pause?: Pause;
  private progress = new Map<string, Progress>();
  private capacity = new Queue();
  private held = new Map<string, Geometry>();
  private consumed = 0;
  private evicted = new Set<string>();
  private audit?: Promise<void>;
  private nextAudit?: number;
  private error?: Reason;
  private plan?: ReturnType<typeof planDownloads>;
  private lastProgress = -Infinity;
  private statusListeners = new Set<() => void>();

  constructor(
    private readonly replica: Replica,
    private readonly services: DownloadServices,
  ) {
    this.detach = replica.subscribe(({ changes }) => {
      const frames = changes.some(({ table }) => table === "sync_frames");
      if (frames) this.seed = true;
      if (changes.some(({ table }) => table === "sync_recovery")) this.abort?.abort();
      if (changes.some(({ table }) => table === "sync_catalog" || table === "sync_recovery")) {
        void replica
          .readSnapshot(downloadGate)
          .then((gate) => {
            if (this.gate === gate || this.stopped) return;
            if (this.gate !== undefined) this.abort?.abort();
            this.gate = gate;
            this.invalid = true;
            this.wake();
          })
          .catch(() => undefined);
      }
      if (
        frames ||
        changes.some(
          ({ table }) =>
            table === "sync_recovery" ||
            table === "sync_outbox" ||
            table === "database_frames" ||
            table === "database_selections" ||
            table === "document_updates" ||
            table === "replica_metadata" ||
            table.startsWith("replica_blob_hold"),
        )
      ) {
        this.invalid = true;
        this.wake();
      }
    });
  }

  getSnapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getStatuses = () => this.statuses;
  subscribeStatuses = (listener: () => void) => {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  };

  private setView(view: DownloadView) {
    if (view === this.view) return;
    if (this.statuses.size !== view.pages.size || [...view.pages].some(([id, page]) => this.statuses.get(id) !== page.readiness.status)) {
      this.statuses = new Map([...view.pages].map(([id, page]) => [id, page.readiness.status]));
      for (const listener of this.statusListeners) listener();
    }
    this.view = view;
    for (const listener of this.listeners) listener();
  }

  private publish(throttle = false) {
    const time = performance.now();
    if (throttle && time - this.lastProgress < 100) return;
    this.lastProgress = time;
    if (!this.data || this.stopped) return;
    this.setView(
      downloadView(
        this.data,
        this.plan ?? planDownloads(this.data),
        {
          catalogSpaces: this.data.catalogSpaces,
          settings: this.data.settings,
          budget: this.budget ?? 0,
          paused: this.pause,
          error: this.error,
        },
        this.progress.values(),
      ),
    );
  }

  private schedule(at: number) {
    if (at >= noRetry || this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.wake(), Math.max(50, Math.min(2_147_483_647, at - this.services.now())));
  }

  private accountAllowed() {
    return !this.stopped && this.services.account();
  }

  private networkPause(): Pause | undefined {
    if (!this.accountAllowed() || this.data?.locked) return "account";
    const path = this.services.network();
    if (path === "offline") return "offline";
    if ((this.data?.settings.wifiOnly ?? true) && path !== "wifi") return "wifi";
  }

  environmentChanged = () => {
    this.pause = this.networkPause();
    if (this.pause) {
      this.abort?.abort();
      this.progress.clear();
    }
    if (this.pause === "account") this.setView({ ...emptyView, paused: "account" });
    else this.publish();
    this.wake();
  };

  wake = () => {
    if (this.stopped) return;
    this.pending = true;
    clearTimeout(this.timer);
    if (!this.running) {
      this.running = this.loop().finally(() => {
        this.running = undefined;
        if (this.pending) this.wake();
      });
    }
  };

  async settled() {
    while (this.running) await this.running;
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
    clearTimeout(this.timer);
    this.detach();
    this.setView(emptyView);
  }

  private async loop() {
    while (this.pending && !this.stopped) {
      this.pending = false;
      try {
        await this.pass();
        this.error = undefined;
      } catch (error) {
        if (error instanceof DownloadFenced || this.abort?.signal.aborted || this.stopped) continue;
        this.error = reasonFor(error, false);
        this.publish();
        this.schedule(this.services.now() + Math.max(retryBase, error instanceof ConnectionError ? (error.details.retryAfterMs ?? 0) : 0));
      }
    }
  }

  private readData(now: number) {
    return this.replica.readSnapshot((tx) => readData(tx, now));
  }

  private async pass() {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) {
      this.setView({ ...emptyView, paused: "account" });
      if (this.accountAllowed()) this.schedule(this.services.now() + retryBase);
      return;
    }
    const now = this.services.now();
    const clockWentBack = !!this.data && now < this.data.now;
    if (clockWentBack) this.reconcileAfter = -Infinity;
    const replan = this.invalid || !this.data || !this.plan || clockWentBack || now >= this.plan.next;
    this.invalid = false;
    const data = replan ? await this.readData(now) : this.data!;
    data.now = now;
    this.data = data;
    this.gate ??= await this.replica.readSnapshot(downloadGate);
    const previousPause = this.pause;
    this.pause = this.networkPause();
    if (data.locked || !this.accountAllowed()) {
      this.setView({ ...emptyView, paused: "account" });
      return;
    }
    const expiryDue = (data.dormantExpiry ?? Infinity) <= now;
    const reconcileDue = data.normalizeVisits || expiryDue;
    if (!data.blocked && (this.seed || (reconcileDue && now >= this.reconcileAfter))) {
      this.seed = false;
      this.reconcileAfter = now + retryBase;
      await this.replica.write(function* (tx) {
        yield* fence(tx, data.generation);
        if (data.normalizeVisits) yield* tx.run({ table: "download_visits" }, "UPDATE download_visits SET opened_at = ? WHERE opened_at > ?", [now, now]);
        yield* seedVisits(tx, now);
        yield* reconcileDormantPins(tx, now);
      });
      this.invalid = this.pending = true;
      return;
    }
    this.defaultBudgetBytes ??= defaultBudget(await this.services.freeBytes());
    this.budget = data.settings.budget ?? this.defaultBudgetBytes;
    // An unchanged expiry must yield to the scheduler if the write made no progress.
    const dormantExpiry = expiryDue ? this.reconcileAfter : data.dormantExpiry;
    const plan = replan ? planDownloads({ ...data, dormantExpiry }) : this.plan!;
    this.plan = plan;
    if (data.blocked) {
      this.publish();
      return;
    }
    if (plan.remove.length) {
      // The write re-plans against the latest edits, pins and grants before evicting.
      await this.replica.write(function* (tx) {
        yield* fence(tx, data.generation);
        const live = yield* readData(tx, now);
        yield* removePages(
          tx,
          planDownloads(live).remove.map(({ id }) => id),
        );
      });
      this.invalid = this.pending = true;
    }
    if (replan) await this.collect();
    if (!this.audit && (this.nextAudit ?? 0) <= now) this.integrityCheck(false);
    if (this.pending || !this.accountAllowed()) return;

    const waiting = (reason: Reason, pinnedOnly = false) =>
      [...data.stored.values()].some(
        (page) => (!pinnedOnly || plan.pinned.has(page.id)) && (page.reason === reason || page.assets.some((asset) => asset.reason === reason)),
      );
    const lowSpace =
      !this.pause &&
      (plan.fetch.length > 0 || waiting("free_space") || this.view.paused === "free_space") &&
      (await this.services.freeBytes()) <= freeSpaceFloor;
    const networkBlocked = !!this.pause;
    if (!this.pause && (lowSpace || waiting("free_space"))) this.pause = "free_space";
    if (!this.pause && waiting("budget", true)) this.pause = "budget";
    this.error = undefined;
    if (replan || previousPause !== this.pause) this.publish();
    this.schedule(Math.min(plan.next, reconcileDue ? this.reconcileAfter : Infinity, this.nextAudit ?? Infinity, lowSpace ? now + 15_000 : Infinity));
    if (networkBlocked || lowSpace || !this.accountAllowed()) return;

    const controller = new AbortController();
    this.abort = controller;
    const signal = controller.signal;
    if (plan.fetch.length) {
      const hashes = new Set<string>();
      const tasks = plan.fetch
        .filter((job) => {
          if (job.kind !== "asset" || !job.asset.hash) return true;
          if (hashes.has(job.asset.hash)) return false;
          hashes.add(job.asset.hash);
          return true;
        })
        .sort(
          (a, b) =>
            Number(plan.pinned.has(b.page.id)) - Number(plan.pinned.has(a.page.id)) ||
            (data.visits.get(b.page.id)?.at ?? 0) - (data.visits.get(a.page.id)?.at ?? 0),
        );
      this.evicted.clear();
      this.consumed = this.view.account.used;
      const metadata = tasks.filter((job) => job.kind !== "asset");
      const assets = tasks.filter((job) => job.kind === "asset");
      for (let offset = 0; offset < metadata.length && !signal.aborted; offset += metadataBatchSize) {
        const batch: MetadataWrite[] = [];
        await this.workers(metadata.slice(offset, offset + metadataBatchSize), signal, (job) => this.work(job, data, signal, batch));
        await this.saveMetadata(batch, data, signal);
      }
      await this.workers(assets, signal, (job) => this.work(job, data, signal));
      this.invalid = true;
      if (!signal.aborted && this.accountAllowed()) this.pending = true;
    } else {
      await this.refresh(data, plan.selected, signal);
    }
  }

  private async workers<T>(tasks: T[], signal: AbortSignal, work: (job: T) => Promise<void>) {
    let next = 0;
    const worker = async () => {
      while (!signal.aborted && this.accountAllowed() && this.services.network() !== "offline" && next < tasks.length) await work(tasks[next++]!);
    };
    const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
    for (const result of workers) if (result.status === "rejected") throw result.reason;
  }

  private async saveMetadata(batch: MetadataWrite[], data: DownloadData, signal: AbortSignal) {
    try {
      if (!batch.length || signal.aborted) return;
      const guard = this.guard({ pageId: "", generation: data.generation, signal });
      const evicted = this.evicted;
      const accepted = await this.replica.write(function* (tx) {
        guard();
        yield* fence(tx, data.generation);
        const accepted: string[] = [];
        const [live] = yield* tx.all<{ grant_epoch: number }>("SELECT grant_epoch FROM download_settings");
        for (const { key, job, write } of batch) {
          if (job.kind === "manifest" && live?.grant_epoch !== data.grantEpoch) continue;
          if (evicted.has(job.page.id)) continue;
          const state = data.stored.get(job.page.id);
          try {
            // Validate the frame before replacing the old row.
            yield* fence(tx, data.generation, job.page.id);
            if (state && (state.generation !== data.generation || state.kind !== bodyKind(job.page))) yield* removePage(tx, job.page.id);
            yield* ensurePage(tx, job.page, data.generation);
            yield* write(tx);
            accepted.push(key);
          } catch (error) {
            if (!(error instanceof DownloadFenced)) throw error;
          }
        }
        guard();
        return accepted;
      });
      for (const key of accepted) this.consumed += this.held.get(key)?.additional ?? 0;
    } finally {
      for (const { key } of batch) this.held.delete(key);
    }
  }

  private async collect() {
    if (this.accountAllowed()) await finishSearchPurges(this.replica);
    const jobs = await this.replica.read<{ kind: "stage" | "blob"; id: string }>("SELECT kind, id FROM download_gc ORDER BY rowid");
    for (const { kind, id } of jobs) {
      if (!this.accountAllowed()) return;
      if (kind === "stage") await this.replica.discardDownloadedStaging(id);
      else await this.replica.collectBlob(id);
      await this.replica.write(function* (tx) {
        yield* tx.run({ table: "download_gc" }, "DELETE FROM download_gc WHERE kind = ? AND id = ?", [kind, id]);
      });
    }
  }

  private reserve(key: string, pageId: string, additional: number, remaining: number) {
    return this.capacity.add(async () => {
      let budgetHeld = 0;
      let spaceHeld = 0;
      for (const reservation of this.held.values()) {
        budgetHeld += reservation.additional;
        spaceHeld += reservation.remaining;
      }
      const over = () => this.consumed + budgetHeld + additional - (this.budget ?? 0);
      if (additional > 0 && over() > 0) await this.reclaimBudget(pageId, over());
      if (additional > 0 && over() > 0) throw new DownloadFailure("budget");
      if (remaining > 0 && freeSpaceFloor + remaining + spaceHeld > (await this.services.freeBytes())) throw new DownloadFailure("free_space");
      this.held.set(key, { additional, remaining });
    });
  }

  private async reclaimBudget(target: string, needed: number) {
    const data = this.data!;
    const busy = new Set([...this.progress.values()].map(({ pageId }) => pageId));
    for (const key of this.held.keys()) busy.add(JSON.parse(key)[1]);
    const evicted = this.evicted;
    const outcome = await this.replica.write(function* (tx) {
      yield* fence(tx, data.generation, target);
      const live = yield* readData(tx, data.now);
      const plan = planDownloads(live);
      const demand = live.visits.get(target)?.at ?? -Infinity;
      const candidates = [...live.stored.values()]
        .filter(
          ({ id }) =>
            id !== target &&
            !busy.has(id) &&
            !evicted.has(id) &&
            !plan.protectedPages.has(id) &&
            !plan.required.has(id) &&
            (plan.pinned.has(target) || (live.visits.get(id)?.at ?? -Infinity) < demand),
        )
        .sort((a, b) => (live.visits.get(a.id)?.at ?? 0) - (live.visits.get(b.id)?.at ?? 0));
      if (!candidates.length) return;
      // Removing one of several owners only frees its body and its own stage.
      const owners = new Map<string, number>();
      for (const page of live.stored.values())
        for (const item of page.assets) {
          if (item.verified && item.hash) owners.set(item.hash, (owners.get(item.hash) ?? 0) + 1);
        }
      const ids: string[] = [];
      let released = 0;
      for (const page of candidates) {
        ids.push(page.id);
        released += page.bodyBytes;
        for (const item of page.assets) {
          released += item.stagedBytes;
          if (!item.verified || !item.hash) continue;
          const refs = owners.get(item.hash)! - 1;
          owners.set(item.hash, refs);
          if (!refs) released += item.size;
        }
        if (released >= needed) break;
      }
      if (!released) return;
      yield* tx.run({ table: "download_visits" }, "UPDATE download_visits SET budget_evicted = 1 WHERE page_id IN (SELECT value FROM json_each(?))", [
        JSON.stringify(ids),
      ]);
      yield* removePages(tx, ids);
      return { ids, released };
    });
    if (!outcome) return;
    for (const id of outcome.ids) evicted.add(id);
    this.consumed = Math.max(0, this.consumed - outcome.released);
    await this.collect();
  }

  private async work(job: FetchJob, data: DownloadData, signal: AbortSignal, batch?: MetadataWrite[]) {
    const pageId = job.page.id;
    const key = JSON.stringify([job.kind, pageId, job.kind === "asset" && job.asset.id]);
    const state = data.stored.get(pageId);
    const input = { pageId, generation: data.generation, signal };
    const progress: Progress = { pageId, assetId: job.kind === "asset" ? job.asset.id : undefined, bytes: 0 };
    const guard = this.guard(input);
    this.progress.set(key, progress);
    this.publish(true);
    try {
      guard();
      if (this.evicted.has(pageId)) return;
      if (job.kind === "asset") {
        await this.asset(key, input, job.asset, progress, guard);
        this.consumed += this.held.get(key)?.additional ?? 0;
      } else {
        const write = job.kind === "body" ? await this.body(key, job.kindOfBody, state, input, guard) : await this.manifest(input, state, guard);
        batch!.push({ key, job, write });
      }
    } catch (error) {
      if (signal.aborted || !this.accountAllowed() || error instanceof DownloadFenced) return;
      const reason = reasonFor(error, job.kind === "asset");
      const previousAttempts = job.kind === "asset" ? job.asset.attempts : job.kind === "manifest" ? state?.manifestAttempts : state?.attempts;
      const attempts = (previousAttempts ?? 0) + 1;
      const permanent =
        (error instanceof DownloadFailure && error.permanent) ||
        (error instanceof ConnectionError && ["asset_unavailable", "unsupported_page_type"].includes(error.details.serverCode ?? ""));
      const retryAt = permanent ? noRetry : this.retryAt(reason === "free_space" ? Math.min(attempts, 4) : attempts, error);
      const estimate = error instanceof DownloadFailure ? (error.estimatedBytes ?? null) : null;
      function* write(tx: WriteTransaction): Task<void> {
        if (job.kind === "asset") {
          yield* tx.run(
            { table: "download_assets", key: pageId },
            "UPDATE download_assets SET attempts = ?, retry_at = ?, reason = ? WHERE page_id = ? AND asset_id = ? AND verified = 0",
            [attempts, retryAt, reason, pageId, job.asset.id],
          );
        } else if (job.kind === "manifest") {
          yield* tx.run(
            { table: "download_pages", key: pageId },
            "UPDATE download_pages SET manifest_attempts = ?, manifest_retry_at = ?, manifest_reason = ? WHERE page_id = ?",
            [attempts, retryAt, reason, pageId],
          );
        } else {
          yield* tx.run(
            { table: "download_pages", key: reason === "body_unavailable" ? "unavailable:" + pageId : pageId },
            "UPDATE download_pages SET attempts = ?, retry_at = ?, reason = ?, body_estimate = coalesce(?, body_estimate) WHERE page_id = ?",
            [attempts, retryAt, reason, estimate, pageId],
          );
        }
      }
      if (job.kind === "asset") {
        await this.replica.write(function* (tx) {
          guard();
          yield* fence(tx, data.generation, pageId);
          yield* write(tx);
        });
      } else batch!.push({ key, job, write });
    } finally {
      if (!batch?.some((entry) => entry.key === key)) this.held.delete(key);
      this.progress.delete(key);
    }
  }

  private retryAt(attempts: number, error: unknown) {
    const delay = Math.max(
      Math.min(maxBackoff, retryBase * 2 ** Math.min(attempts - 1, 10)),
      error instanceof ConnectionError ? (error.details.retryAfterMs ?? 0) : 0,
    );
    return Math.min(noRetry - 1, this.services.now() + delay);
  }

  private guard({ signal }: BodyRequest) {
    return () => {
      if (signal.aborted || this.networkPause()) throw new DownloadFenced();
    };
  }

  private async body(key: string, kind: DownloadPage["kind"], state: DownloadPage | undefined, input: BodyRequest, guard: () => void) {
    const adapter = this.services.wire.bodies.get(kind);
    if (!adapter) throw new DownloadFailure("body_unavailable", true);
    const [existing] =
      state?.generation === input.generation && state.kind === kind
        ? await this.replica.read<{ body: Uint8Array | null }>("SELECT body FROM download_pages WHERE page_id = ?", [input.pageId])
        : [];
    if (kind !== "file" && (await this.services.freeBytes()) < freeSpaceFloor + 2) throw new DownloadFailure("free_space");
    const result = await adapter.fetch({ ...input, previous: existing?.body ?? undefined });
    const size = adapter.bytes(result);
    if (!result.version || !Number.isSafeInteger(size) || size < 0 || !adapter.verify(result)) throw new DownloadFailure("integrity");
    guard();
    const entries = kind === "document" ? indexableDocument(result.bytes) : undefined;
    try {
      await this.reserve(key, input.pageId, Math.max(0, size - (state?.bodyBytes ?? 0)), size);
    } catch (error) {
      if (error instanceof DownloadFailure) throw new DownloadFailure(error.reason, error.permanent, size);
      throw error;
    }
    return function* (tx: WriteTransaction) {
      yield* tx.run(
        { table: "download_pages", key: input.pageId },
        `UPDATE download_pages SET version = ?, wanted_version = NULL, body = coalesce(?, x''),
        bytes = ?, body_estimate = ?, dependencies = ?, required_assets = ?, manifest_due = 1, manifest_retry_at = 0, attempts = 0, retry_at = 0, reason = NULL WHERE page_id = ?`,
        [result.version, result.bytes, size, size, JSON.stringify(result.dependencies), JSON.stringify(result.requiredAssets), input.pageId],
      );
      if (entries) yield* indexDocumentEntries(tx, input.pageId, entries.passages, entries.targets);
    };
  }

  private async manifest(input: BodyRequest, state: DownloadPage | undefined, guard: () => void) {
    const items = await this.services.wire.manifest(input);
    if (state?.kind === "file" && !items.length) throw new DownloadFailure("object_unavailable");
    const previous = new Map(state?.assets.map((asset) => [asset.id, asset]));
    const now = this.services.now();
    guard();
    return function* (tx: WriteTransaction) {
      for (const item of items) {
        const old = previous.get(item.id);
        previous.delete(item.id);
        if (old && old.hash === item.hash && old.size === item.size && (old.verified || old.reason === item.reason || old.retryAt !== noRetry)) {
          if (old.grantPending)
            yield* tx.run({ table: "download_assets", key: input.pageId }, "UPDATE download_assets SET grant_pending = 0 WHERE page_id = ? AND asset_id = ?", [
              input.pageId,
              item.id,
            ]);
          continue;
        }
        if (old) yield* removeAsset(tx, input.pageId, old.id, old.hash, old.stage);
        yield* tx.run(
          { table: "download_assets", key: input.pageId },
          "INSERT INTO download_assets(page_id, asset_id, hash, size, reason) VALUES (?, ?, ?, ?, ?)",
          [input.pageId, item.id, item.hash, item.size, item.reason],
        );
      }
      for (const old of previous.values()) yield* removeAsset(tx, input.pageId, old.id, old.hash, old.stage);
      yield* tx.run(
        { table: "download_pages", key: input.pageId },
        `UPDATE download_pages SET manifest = 1, manifest_due = 0, checked_at = ?, manifest_attempts = 0, manifest_retry_at = 0,
        manifest_reason = NULL WHERE page_id = ?`,
        [now, input.pageId],
      );
    };
  }

  private async asset(key: string, input: BodyRequest, asset: DownloadPage["assets"][number], progress: Progress, guard: () => void) {
    const { replica, services } = this;
    const { id, hash, size } = asset;
    if (!hash) return;
    const stage = asset.stage ?? services.randomId();
    const update = { table: "download_assets", key: input.pageId };
    function* assertAsset(tx: WriteTransaction): Task<void> {
      guard();
      yield* fence(tx, input.generation, input.pageId);
      if (
        !(yield* tx.all("SELECT 1 FROM download_assets WHERE page_id = ? AND asset_id = ? AND hash = ? AND verified = 0 AND grant_pending = 0", [
          input.pageId,
          id,
          hash,
        ])).length
      ) {
        throw new DownloadFenced();
      }
    }
    await replica.write(function* (tx) {
      yield* assertAsset(tx);
      if (!asset.stage) yield* tx.run(update, "UPDATE download_assets SET stage = ? WHERE page_id = ? AND asset_id = ?", [stage, input.pageId, id]);
    });
    const original = await this.verifiedPath(hash, size);
    if (!original) {
      guard();
      const present = asset.stage
        ? await replica.stagingSize(stage).catch((error: unknown) => {
            if (error instanceof ReplicaError && error.code === "file-io") return 0;
            throw error;
          })
        : 0;
      await this.reserve(key, input.pageId, Math.max(0, size - asset.stagedBytes), Math.max(0, size - present));
      await replica.createStaging({ resumeId: stage });
      let offset = await replica.stagingSize(stage);
      progress.bytes = Math.max(0, offset - asset.stagedBytes);
      if (offset > size) {
        await replica.discardDownloadedStaging(stage);
        throw new DownloadFailure("integrity");
      }
      while (offset < size) {
        guard();
        const length = Math.min(size - offset, chunkSize);
        if (freeSpaceFloor + length > (await services.freeBytes())) throw new DownloadFailure("free_space");
        const result = await services.wire.chunk(input, asset, offset, length);
        guard();

        if (result.bytes.length !== (result.restart ? size : length)) throw new DownloadFailure("integrity");
        if (result.restart) {
          await replica.discardDownloadedStaging(stage);
          await replica.createStaging({ resumeId: stage });
          offset = 0;
        }
        await this.capacity.add(async () => {
          guard();
          if (freeSpaceFloor + result.bytes.length > (await services.freeBytes())) throw new DownloadFailure("free_space");
          await replica.appendStaging(stage, result.bytes);
          const reservation = this.held.get(key);
          if (reservation) reservation.remaining = Math.max(0, reservation.remaining - result.bytes.length);
        });
        offset += result.bytes.length;
        progress.bytes = Math.max(0, offset - asset.stagedBytes);
        await replica.write(function* (tx) {
          yield* assertAsset(tx);
          yield* tx.run(update, "UPDATE download_assets SET staged_bytes = ? WHERE page_id = ? AND asset_id = ?", [offset, input.pageId, id]);
        });
        this.publish(true);
      }
    }
    try {
      await replica.publishBlob(stage, { hash, size, owner: downloadOwner(input.pageId) }, function* (tx, fingerprint) {
        yield* assertAsset(tx);
        if (fingerprint) yield* saveFingerprint(tx, hash, fingerprint);
        yield* tx.run(
          update,
          `UPDATE download_assets SET verified = 1, stage = NULL, staged_bytes = 0, reason = NULL, attempts = 0, retry_at = 0
          WHERE page_id = ? AND asset_id = ?`,
          [input.pageId, id],
        );
      });
    } catch (error) {
      if (error instanceof ReplicaError && error.code === "blob-integrity") {
        await replica.discardDownloadedStaging(stage);
        await replica.write(function* (tx) {
          yield* assertAsset(tx);
          yield* tx.run(update, "UPDATE download_assets SET staged_bytes = 0 WHERE page_id = ? AND asset_id = ?", [input.pageId, id]);
        });
      }
      throw error;
    }
  }

  private async verifiedPath(hash: string, size: number, force = false) {
    const path = await this.replica.originalPath(hash);
    if (!path) return null;
    const stat = this.services.fingerprint;
    if (stat) {
      const current = await stat(path).catch(() => undefined);
      if (!current || current.size !== size) return null;
      const [saved] = await this.replica.read<{ fingerprint: string }>("SELECT fingerprint FROM download_fingerprints WHERE hash = ?", [hash]);
      if (!force && saved?.fingerprint === fingerprintKey(current)) return path;
      const verified = await this.services.digest(path).catch(() => undefined);
      const after = await stat(path).catch(() => undefined);
      if (verified?.hash !== hash || verified.size !== size || !after || fingerprintKey(after) !== fingerprintKey(current)) return null;
      if (saved?.fingerprint !== fingerprintKey(current) && this.accountAllowed()) {
        await this.replica.write(function* (tx) {
          yield* fence(tx);
          if ((yield* tx.all("SELECT 1 FROM download_assets WHERE hash = ? AND verified = 1 LIMIT 1", [hash])).length)
            yield* saveFingerprint(tx, hash, current);
        });
      }
      return path;
    }
    const verification = await this.services.digest(path).catch(() => undefined);
    return verification?.size === size && verification.hash === hash ? path : null;
  }

  private async invalidateAsset(hash: string) {
    await this.replica
      .write(function* (tx) {
        yield* fence(tx);
        yield* tx.run({ table: "download_fingerprints" }, "DELETE FROM download_fingerprints WHERE hash = ?", [hash]);
        yield* tx.run({ table: "download_assets" }, "UPDATE download_assets SET verified = 0, retry_at = 0, reason = 'integrity' WHERE hash = ?", [hash]);
      })
      .catch((error: unknown) => {
        if (!(error instanceof DownloadFenced)) throw error;
      });
    this.invalid = true;
    this.wake();
  }

  /** Force a digest sweep in the background. Reads independently check metadata. */
  integrityCheck = (force = true) => {
    this.audit ??= this.auditFiles(force)
      .catch(() => undefined)
      .finally(() => {
        this.audit = undefined;
      });
    return this.audit;
  };

  private async auditFiles(force: boolean) {
    const now = this.services.now();
    const [settings] = await this.replica.read<{ audit_at: number | null }>("SELECT audit_at FROM download_settings");
    const last = settings?.audit_at;
    this.nextAudit = last == null ? now + auditInterval : Math.min(now, last) + auditInterval;
    if (!force && last != null && this.nextAudit > now) return;
    if (!this.accountAllowed() || this.data?.blocked || this.replica.restoredFromBackup) return;
    // Reserve the weekly pass before I/O, even if the app stops halfway.
    await this.replica.write(function* (tx) {
      yield* fence(tx);
      yield* tx.run({ table: "download_settings" }, "UPDATE download_settings SET audit_at = ?", [now]);
    });
    this.nextAudit = now + auditInterval;
    const files = await this.replica.read<{ hash: string; size: number }>(
      "SELECT DISTINCT hash, size FROM download_assets WHERE verified = 1 AND grant_pending = 0",
    );
    for (const { hash, size } of files) {
      if (!this.accountAllowed() || this.data?.blocked) return;
      if (!(await this.verifiedPath(hash, size, true))) await this.invalidateAsset(hash);
    }
  }

  private async refresh(data: DownloadData, selected: ReadonlySet<string>, signal: AbortSignal) {
    const { now, generation } = data;
    const due: DownloadPage[] = [];
    let next = this.plan!.next;
    for (const id of selected) {
      const page = data.stored.get(id);
      if (!page?.manifest || !page.version || page.wantedVersion || page.manifestDue || page.checkedAt === null) continue;
      const at = Math.max(page.checkRetryAt, this.refreshDue.get(id) ?? page.checkedAt + refreshAfter);
      if (at <= now) due.push(page);
      else next = Math.min(next, at);
    }
    const updates: { id: string; version?: string; unavailable?: boolean; manifest?: boolean; attempts?: number; retry?: number }[] = [];
    const documents = due.filter((page) => page.kind === "document");
    // The Document change feed is the authority for updates. File and extension
    // bodies lack a corresponding feed, so their manifest is checked separately.
    for (const page of due) {
      if (page.kind !== "document") updates.push({ id: page.id, manifest: true });
    }
    for (let offset = 0; offset < documents.length && !signal.aborted; offset += 64) {
      const batch = documents.slice(offset, offset + 64);
      try {
        const response = await this.services.wire.changes(
          generation,
          batch.map(({ id, version }) => ({ id, sequence: version! })),
          signal,
        );
        if (signal.aborted) return;
        for (const { id, sequence } of response.changed) updates.push({ id, version: sequence });
        for (const id of response.unavailable) updates.push({ id, version: batch.find((page) => page.id === id)?.version ?? undefined, unavailable: true });
        for (const page of batch) {
          this.refreshDue.set(page.id, now + refreshAfter);
          if (page.checkAttempts) updates.push({ id: page.id, attempts: 0, retry: 0 });
        }
        next = Math.min(next, now + refreshAfter);
      } catch (error) {
        if (signal.aborted) return;
        for (const page of batch) {
          const attempts = page.checkAttempts + 1;
          const retry = this.retryAt(attempts, error);
          updates.push({ id: page.id, attempts, retry });
          next = Math.min(next, retry);
        }
        // Avoid issuing identical calls for the remaining pages of a failing round.
        for (const page of documents.slice(offset + batch.length)) {
          const attempts = page.checkAttempts + 1;
          const retry = this.retryAt(attempts, error);
          updates.push({ id: page.id, attempts, retry });
        }
        break;
      }
    }
    if (signal.aborted) return;
    this.schedule(next);
    if (!updates.length) return;
    const allowed = this.guard({ pageId: "", generation, signal });
    const combined = new Map<string, (typeof updates)[number]>();
    for (const row of updates) combined.set(row.id, { ...combined.get(row.id), ...row });
    const rows = JSON.stringify([...combined.values()]);
    await this.replica.write(function* (tx) {
      allowed();
      yield* fence(tx, generation);
      yield* tx.run(
        { table: "download_pages", key: updates.some(({ unavailable }) => unavailable) ? "unavailable" : undefined },
        `UPDATE download_pages SET
        wanted_version = coalesce(json_extract(changes.value, '$.version'), wanted_version),
        manifest_due = max(manifest_due, coalesce(json_extract(changes.value, '$.manifest'), 0)),
        reason = CASE WHEN json_extract(changes.value, '$.unavailable') THEN 'body_unavailable' ELSE reason END,
        retry_at = CASE WHEN json_extract(changes.value, '$.unavailable') THEN ? ELSE retry_at END,
        check_attempts = coalesce(json_extract(changes.value, '$.attempts'), check_attempts),
        check_retry_at = coalesce(json_extract(changes.value, '$.retry'), check_retry_at)
        FROM json_each(?) changes WHERE page_id = json_extract(changes.value, '$.id')`,
        [now + refreshAfter, rows],
      );
      yield* tx.run(
        { table: "download_assets" },
        `UPDATE download_assets SET grant_pending = 1
        WHERE page_id IN (SELECT json_extract(value, '$.id') FROM json_each(?) WHERE json_extract(value, '$.unavailable'))`,
        [rows],
      );
    });
    for (const { id, attempts, retry } of updates) {
      const page = data.stored.get(id);
      if (page && attempts !== undefined && retry !== undefined) {
        page.checkAttempts = attempts;
        page.checkRetryAt = retry;
      }
    }
    if (updates.some(({ version, manifest }) => version || manifest)) this.invalid = this.pending = true;
  }

  recordOpen = async (pageId: string, openedAt = this.services.now()) => {
    const now = this.services.now();
    const timestamp = Number.isSafeInteger(openedAt) ? Math.min(openedAt, now) : now;
    await this.mutate(function* (tx) {
      if (!(yield* hasDownloadTarget(tx, { kind: "page", id: pageId }))) return;
      yield* tx.run(
        { table: "download_visits", key: pageId },
        `INSERT INTO download_visits(page_id, opened_at) VALUES (?, ?)
        ON CONFLICT(page_id) DO UPDATE SET opened_at = max(min(opened_at, ?), excluded.opened_at), removed = 0, budget_evicted = 0`,
        [pageId, timestamp, now],
      );
    });
  };

  pin = async ({ kind, id }: Selection, on: boolean) => {
    await this.mutate(function* (tx) {
      if (!(yield* hasDownloadTarget(tx, { kind, id }))) return;
      yield* tx.run(
        { table: "download_pins", key: id },
        on
          ? "INSERT INTO download_pins(kind, id) VALUES (?, ?) ON CONFLICT(kind, id) DO UPDATE SET dormant_at = NULL"
          : "DELETE FROM download_pins WHERE kind = ? AND id = ?",
        [kind, id],
      );
    });
  };

  removeDownloads = async ({ kind, id }: Selection) => {
    const now = this.services.now();
    await this.mutate(function* (tx) {
      if (kind === "page" && (yield* dirtyPages(tx)).has(id)) throw new DownloadFailure("unsent");
      yield* seedVisits(tx, now);
      yield* tx.run({ table: "download_pins", key: id }, "DELETE FROM download_pins WHERE kind = ? AND id = ?", [kind, id]);
      if (kind === "page") yield* tx.run({ table: "download_visits", key: id }, "UPDATE download_visits SET removed = 1 WHERE page_id = ?", [id]);
    });
  };

  retry = async (pageId: string) => {
    await this.mutate(function* (tx) {
      yield* tx.run(
        { table: "download_pages", key: pageId },
        "UPDATE download_pages SET manifest_due = 1, manifest_retry_at = 0, attempts = 0, retry_at = 0, reason = NULL WHERE page_id = ?",
        [pageId],
      );
      yield* tx.run({ table: "download_assets", key: pageId }, "UPDATE download_assets SET attempts = 0, retry_at = 0 WHERE page_id = ? AND verified = 0", [
        pageId,
      ]);
    });
  };

  settings = async (settings: Settings) => {
    if (settings.budget !== null && (!Number.isSafeInteger(settings.budget) || settings.budget < 0)) throw new TypeError("Invalid byte budget.");
    const before = this.data?.settings;
    await this.mutate(
      function* (tx) {
        yield* tx.run({ table: "download_settings" }, "UPDATE download_settings SET automatic = ?, wifi = ?, budget = ?", [
          Number(settings.automatic),
          Number(settings.wifiOnly),
          settings.budget,
        ]);
        if (before && settings.budget !== before.budget) {
          yield* tx.run({ table: "download_visits" }, "UPDATE download_visits SET budget_evicted = 0 WHERE budget_evicted = 1");
          yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET retry_at = 0 WHERE reason = 'budget'");
          yield* tx.run({ table: "download_assets" }, "UPDATE download_assets SET retry_at = 0 WHERE reason = 'budget'");
        }
      },
      before?.wifiOnly !== undefined && before.wifiOnly !== settings.wifiOnly,
    );
  };

  private async mutate(write: (tx: WriteTransaction) => Task<void>, abort = false) {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) throw new DownloadFenced();
    const allowed = () => this.accountAllowed();
    await this.replica.write(function* (tx) {
      if (!allowed()) throw new DownloadFenced();
      yield* fence(tx);
      yield* write(tx);
    });
    if (abort) this.abort?.abort();
    this.invalid = true;
    this.wake();
  }

  async readDocument(pageId: string, pluginCandidate = false) {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) return null;
    const [result] = await this.replica.read<{ body: Uint8Array; version: string }>(
      `SELECT p.body, p.version FROM download_pages p
       JOIN sync_catalog c ON c.singleton = 1 AND p.generation = json_extract(c.watermark, '$.incarnation')
       LEFT JOIN sync_frames f ON f.key = 'page:' || p.page_id WHERE p.page_id = ? AND p.kind = 'document' AND p.body IS NOT NULL
       AND p.reason IS NOT 'body_unavailable' AND ${readableGeneration} AND NOT EXISTS (SELECT 1 FROM sync_recovery)
       AND CASE WHEN f.key IS NOT NULL THEN f.frame->>'kind' <> 'database' AND coalesce(f.frame->>'pageType', 'document') = 'document'
         ELSE EXISTS (SELECT 1 ${readableRows} AND r.subject = p.page_id AND coalesce(r.body->>'$.row.pageType', 'document') = 'document') END
       ${pluginCandidate ? "AND instr(p.body, CAST('plugin_' AS BLOB)) > 0" : ""}`,
      [pageId],
    );
    return this.accountAllowed() ? (result ?? null) : null;
  }

  async readAsset(pageId: string, id: string) {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) return null;
    const authorized = () =>
      this.replica.read<{ hash: string; size: number }>(
        `SELECT a.hash, a.size FROM download_assets a JOIN download_pages p USING(page_id)
      JOIN sync_catalog c ON c.singleton = 1 AND p.generation = json_extract(c.watermark, '$.incarnation')
      WHERE p.manifest = 1 AND a.verified = 1 AND a.grant_pending = 0 AND p.page_id = ? AND a.asset_id = ?
      AND (EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || p.page_id) OR EXISTS (SELECT 1 ${readableRows} AND r.subject = p.page_id))
      AND ${readableGeneration} AND NOT EXISTS (SELECT 1 FROM sync_recovery)`,
        [pageId, id],
      );
    const [asset] = await authorized();
    if (!asset) return null;
    const path = await this.verifiedPath(asset.hash, asset.size);
    if (!path && this.accountAllowed()) {
      await this.invalidateAsset(asset.hash);
    }
    if (!path || !this.accountAllowed()) return null;
    const [stillAuthorized] = await authorized();
    return this.accountAllowed() && stillAuthorized?.hash === asset.hash ? path : null;
  }
}

const fingerprintKey = ({ size, modified, changed, inode }: FileFingerprint) => JSON.stringify([size, modified, changed, inode]);

function* saveFingerprint(tx: WriteTransaction, hash: string, fingerprint: FileFingerprint): Task<void> {
  yield* tx.run(
    { table: "download_fingerprints", key: hash },
    `INSERT INTO download_fingerprints VALUES (?, ?)
    ON CONFLICT(hash) DO UPDATE SET fingerprint = excluded.fingerprint`,
    [hash, fingerprintKey(fingerprint)],
  );
}

function reasonFor(error: unknown, file: boolean): Reason {
  if (error instanceof DownloadFailure) return error.reason;
  if (error instanceof ReplicaError) {
    if (error.code === "disk-full") return "storage";
    if (error.code === "blob-integrity") return "integrity";
  }
  if (error instanceof ConnectionError) {
    if ([403, 404, 410].includes(error.details.status ?? 0) || error.details.serverCode === "asset_unavailable") {
      return file ? "object_unavailable" : "body_unavailable";
    }
    if (error.code === "malformed") return "integrity";
  }
  return "network";
}

import { compareByOrder, SURFACE_LIMITS, type SurfaceItem, type SurfaceMutation, type SurfaceOpResult, type SurfaceScope } from "@nibloft/surface";
import { uuidv7 } from "../ids";
import { keyAfter } from "../order";
import type { CommitFailure, CommitResult, SurfaceChange, SurfaceStatus, SurfaceStore, SurfaceIntent } from "../store";
import {
  captureGesture,
  duplicateMutations,
  emptyPage,
  failGestures,
  forgetPrivateState,
  isLive,
  openScopes,
  outstanding,
  project,
  rejectedGesture,
  sameEpoch,
  sortedItems,
  storageRefused,
  type Gesture,
  type Manifest,
  type PageState,
  type Row,
} from "./model";
import { eraseFromIntent } from "./erase-intent";
import { confirmsEffect, hasExactRecovery, reapplyGesture, recoveryDifference } from "./recovery";
import { CoordinationLost, type Guard, type SurfaceStorage } from "./storage";
import { SurfaceHttpError, type SurfaceTransport } from "./transport";
import { randomId } from "../../lib/browser";
import { sharedStorageLimitReason, storageLimitReason } from "../../lib/storage-limit";
import type { RecoveryScope } from "../../team-draft-recovery/client";
import { isolatedInk } from "../../team-draft-recovery/ink-journal";

type Failure = CommitFailure["result"];
const rejected = (error: string): Failure => ({ outcome: "rejected", error });
/** A storage refusal can say which limit was reached (docs/CLIENT-POLICY.md). Older servers don't. */
function refusedByServer({ error, reason }: { error: string; reason?: unknown }): Failure {
  const limit = error === "storage_limit" ? storageLimitReason(reason) : undefined;
  return limit ? { outcome: "rejected", error, reason: limit } : rejected(error);
}
const unchanged = (state: PageState) => state;
const NO_ITEMS: readonly SurfaceItem[] = [];
const MAX_RETRY = 30_000;
const ACKNOWLEDGED_RETENTION = 30 * 24 * 60 * 60 * 1000;
const SESSION_IDLE = 3_000;
const ACK_PULL_DELAY = 250;
const encoder = new TextEncoder();
const envelopeBytes = encoder.encode('{"operations":[]}').length;
type PassAuth = { generation: number; stamp?: string; lastRequest: number };

export interface SyncOptions {
  pageId: string;
  type?: "notebook" | "whiteboard";
  accountId?: string;
  transport: SurfaceTransport;
  storage: SurfaceStorage;
  active?: () => boolean;
  inkRecovery?: { begin(): RecoveryScope | undefined; accepts(scope: RecoveryScope): boolean };
  sessionStamp?: () => string | undefined;
  sessionChanging?: () => boolean;
  stableSession?: (work: () => Promise<void>, signal: AbortSignal) => Promise<void>;
  onChange?: () => void;
  onReachLost?: () => void;
  onSessionLost?: () => void;
  instanceFence?: { read: () => string | undefined; freeze: (incarnation: string) => void; rotate: (previous: string) => void };
}

export class SyncedSurfaceStore implements SurfaceStore {
  readonly pageId: string;
  private state = emptyPage();
  private view = project(this.state, []);
  private scopeList: readonly SurfaceScope[] = [];
  private items = new Map<string, readonly SurfaceItem[]>();
  private requested = new Set<string>();
  private forceFull = new Set<string>();
  private provisional: Gesture[] = [];
  private listeners = new Set<(change: SurfaceChange) => void>();
  /** Scopes whose items had been read at the last notification. */
  private announced = new Set<string>();
  private failures = new Set<(failure: CommitFailure) => void>();
  private waiters = new Map<string, (result: CommitResult) => void>();
  private controller = new AbortController();
  private writes = Promise.resolve();
  private status: SurfaceStatus = { state: "saving", pending: 0, canEdit: false };
  private error: SurfaceStatus["error"];
  private readOnly?: SurfaceStatus["readOnlyReason"];
  private disconnected = false;
  private paused = false;
  private started = false;
  private running?: Promise<void>;
  private again = false;
  private retry = 0;
  private notBefore = 0;
  private retryAfterDeadline = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private writeTimer?: ReturnType<typeof setTimeout>;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private hintSeq = -1;
  private authChecked = false;
  private verifiedStamp?: string;
  private authGeneration = 0;
  private needsPull = true;
  private batchLimit = SURFACE_LIMITS.opsPerRequest;
  private reviewNeedsPull = false;
  private recoveryVersion = 0;

  constructor(private readonly options: SyncOptions) {
    this.pageId = options.pageId;
  }

  private get account() {
    return this.options.accountId;
  }
  private get signal() {
    return this.controller.signal;
  }

  isReady = () => !!this.state.manifest && !this.paused && !this.state.unavailable && (!this.account || this.authChecked || this.disconnected);
  getScopes = () => this.scopeList;
  getScope = (id: string) => this.view.scopes.get(id);
  getItems = (id: string) => this.items.get(id) ?? NO_ITEMS;
  getItem = (id: string) => {
    const row = this.view.items.get(id);
    return isLive(row) ? row : undefined;
  };
  isScopeLoaded = (id: string) => this.state.reads.has(id) || (!this.state.manifest?.scopes.some((scope) => scope.id === id) && this.view.scopes.has(id));
  getStatus = () => this.status;
  getRetryDeadline = () => Math.max(this.notBefore, this.state.writeAfter ?? 0);

  subscribe = (listener: (change: SurfaceChange) => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onFailure = (listener: (failure: CommitFailure) => void) => {
    this.failures.add(listener);
    return () => {
      this.failures.delete(listener);
    };
  };

  loadScope = (id: string) => {
    if (this.requested.has(id)) return;
    this.requested.add(id);
    void this.refresh();
  };

  async start() {
    this.started = true;
    await this.update(unchanged, false);
    await this.refresh();
  }

  stop = () => {
    this.started = false;
    this.controller.abort();
    clearTimeout(this.timer);
    clearTimeout(this.writeTimer);
    clearTimeout(this.ackTimer);
    for (const resolve of this.waiters.values()) resolve(rejected("closed"));
    this.waiters.clear();
  };

  suspend = () => {
    this.paused = true;
    this.error = "session";
    this.stop();
    this.publish();
  };

  setNetwork = (online: boolean) => {
    this.authGeneration++;
    this.disconnected = !online;
    this.publish();
    if (online) {
      this.notBefore = this.retryAfterDeadline;
      void this.refresh();
    }
  };

  hint = (seq: number) => {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq <= this.hintSeq) return;
    this.hintSeq = seq;
    if (seq > this.state.head) void this.refresh();
  };

  sessionChanged = () => {
    this.authGeneration++;
    void this.refresh();
  };

  peerChanged = () => {
    void this.update(unchanged, false).then(() => this.run());
  };

  getRecovery = () =>
    this.authorizedLocally() && !this.state.unavailable
      ? [...this.state.journal.values()].filter((entry) => entry.phase === "recovery" && !entry.heldForAccess && !storageRefused(entry))
      : [];

  recoveryExport = (includePending = false) => {
    const source =
      this.authorizedLocally() && !this.state.unavailable
        ? [...this.state.journal.values()].filter(
            (g) => !g.heldForAccess && ((g.phase === "recovery" && !storageRefused(g)) || (includePending && outstanding(g))),
          )
        : [];
    return {
      format: "nibloft-surface-recovery",
      version: 1,
      pageId: this.pageId,
      gestures: source.map((gesture) => {
        const items = gesture.items.filter(
          ({ before, after, privateCopy }) => !privateCopy && (before?.createdBy ?? (isLive(after) ? after.createdBy : null)) === this.account,
        );
        const ids = new Set(items.map(({ after }) => after.id));
        const mutations = gesture.operation.mutations.filter((m) =>
          m.op === "create" ? ids.has(m.item.id) : (m.op === "update" || m.op === "delete") && ids.has(m.id),
        );
        return {
          operation: { ...gesture.operation, mutations },
          items,
          intent: gesture.intent,
          uncertain: gesture.uncertain || gesture.phase === "sent",
          failure: gesture.failure?.error,
        };
      }),
    };
  };

  private recoveryView() {
    return {
      scope: this.getScope,
      scopes: this.getScopes(),
      row: (id: string) => this.view.items.get(id),
      loaded: this.isScopeLoaded,
    };
  }

  compareRecovery = (entry: Gesture) =>
    recoveryDifference(entry, {
      ...this.recoveryView(),
      scope: (id) => this.state.manifest?.scopes.find((scope) => scope.id === id),
      row: (id, scopeId) => (scopeId ? this.state.reads.get(scopeId)?.rows.get(id) : undefined),
    });

  private recoverableMutation(id: string) {
    const entry = this.state.journal.get(id);
    return this.issueEdit() &&
      !this.reviewNeedsPull &&
      entry?.phase === "recovery" &&
      !entry.heldForAccess &&
      !storageRefused(entry) &&
      this.compareRecovery(entry) !== "same"
      ? entry
      : undefined;
  }

  canReapply = (id: string) => {
    const entry = this.recoverableMutation(id);
    return !!entry && !entry.intent && reapplyGesture(entry, this.recoveryView()).length > 0;
  };

  reapply = async (id: string) => {
    const entry = this.recoverableMutation(id);
    if (!entry || entry.intent) return;
    const mutations = reapplyGesture(entry, this.recoveryView());
    if (mutations.length && (await this.commit(mutations)).outcome === "applied") await this.removeRecovery(id);
  };

  private authoredCopy(id: string) {
    const entry = this.recoverableMutation(id);
    if (!entry || !entry.items.length || entry.scopes.length) return [];
    const creates = entry.operation.mutations.every((m) => m.op === "create");
    const copyable =
      creates ||
      (entry.operation.mutations.length === 1 &&
        entry.operation.mutations[0]?.op === "update" &&
        ["text", "sticky"].includes(entry.items[0]?.before?.type ?? "") &&
        typeof entry.operation.mutations[0].payload?.text === "string");
    if (!copyable) return [];
    // A created item whose id the server has (live, or erased since) committed: a copy would duplicate it, or bring
    // back what someone deliberately erased. Copy only what is missing, and only once its sheet has been read. (A text
    // edit is copied beside the server's item on purpose.)
    const manifest = this.state.manifest;
    let unknown = false;
    const missing = entry.items.filter(({ after, scopeId }) => {
      if (!creates || !manifest?.scopes.some((scope) => scope.id === scopeId)) return true;
      const read = this.state.reads.get(scopeId);
      if (!read) unknown = true;
      return !read?.rows.has(after.id);
    });
    if (unknown) return [];
    const eligible = missing.every(
      ({ after, before, privateCopy }) =>
        !privateCopy &&
        isLive(after) &&
        after.createdBy === this.account &&
        (before === undefined || before.createdBy === this.account) &&
        (this.state.manifest?.pageType === "notebook" || this.getScope(after.scopeId)?.deletedAt === null) &&
        this.state.manifest?.itemTypes.includes(after.type),
    );
    return eligible ? missing : [];
  }

  canRetryErase = (id: string) => {
    const entry = this.recoverableMutation(id);
    return !!entry?.intent && this.isScopeLoaded(entry.intent.scopeId) && this.getScope(entry.intent.scopeId)?.deletedAt === null;
  };

  retryErase = async (id: string) => {
    if (!this.canRetryErase(id)) return;
    const intent = this.state.journal.get(id)?.intent;
    if (!intent) return;
    const operation = eraseFromIntent(this.getItems(intent.scopeId), intent);
    if (!operation || (await this.commit(operation.mutations, intent)).outcome !== "applied") return;
    await this.removeRecovery(id);
  };

  canCopyRecovery = (id: string) => this.authoredCopy(id).length > 0;

  copyRecovery = async (id: string) => {
    const mutations: SurfaceMutation[] = [];
    const last = new Map<string, string>();
    const replacements = new Map<string, string>();
    let topSheet =
      this.getScopes()
        .filter((scope) => scope.kind === "sheet" && !scope.deletedAt)
        .at(-1)?.order ?? null;
    const above = (top: string | null) => {
      try {
        return keyAfter(top);
      } catch {
        return top!;
      }
    };
    for (const { after } of this.authoredCopy(id)) {
      if (!isLive(after)) continue;
      const source = this.getScope(after.scopeId);
      let scopeId = after.scopeId;
      if (!source || source.deletedAt) {
        if (!replacements.has(scopeId)) {
          const newId = uuidv7();
          replacements.set(scopeId, newId);
          topSheet = above(topSheet);
          mutations.push({
            op: "addScope",
            scope: {
              id: newId,
              kind: "sheet",
              order: topSheet,
              height: source?.height ?? 1414.2,
              paper: source?.paper ?? { kind: "ruled", spacing: 33.33 },
            },
          });
        }
        scopeId = replacements.get(scopeId)!;
      }
      const order = above(last.get(scopeId) ?? this.getItems(scopeId).at(-1)?.order ?? null);
      last.set(scopeId, order);
      mutations.push({ op: "create", item: { id: uuidv7(), scopeId, type: after.type, payload: after.payload, order } });
    }
    if (!mutations.length || (await this.commit(mutations)).outcome !== "applied") return;
    await this.removeRecovery(id);
  };

  private removeRecovery(id: string) {
    return this.update((state) => {
      if (!this.authorizedLocally() || state.unavailable || state.journal.get(id)?.heldForAccess) return state;
      const journal = new Map(state.journal);
      journal.delete(id);
      return { ...state, journal };
    });
  }

  discardRecovery = async () => {
    if (!this.authorizedLocally()) return;
    await this.update((state) => {
      if (!this.authorizedLocally() || state.unavailable) return state;
      const journal = new Map([...state.journal].filter(([, entry]) => entry.phase !== "recovery" || entry.heldForAccess || storageRefused(entry)));
      return journal.size < state.journal.size ? { ...state, journal } : state;
    });
  };

  private canManageStorageRefusals() {
    return this.started && this.isReady() && this.issueEdit() && !this.options.sessionChanging?.();
  }

  private canRetryStorageEntry(state: PageState, entry: Gesture) {
    const manifest = state.manifest;
    return (
      !!manifest &&
      "actions" in manifest &&
      manifest.actions.edit &&
      !state.frozen &&
      sameEpoch(manifest.epoch, entry.operation) &&
      entry.touched.every((id) => {
        const scope = manifest.scopes.find((scope) => scope.id === id);
        const effect = entry.scopes.find(({ after }) => after.id === id);
        // A scope created by this gesture may still be absent. For a restore, it must still be in the trash.
        return effect && !effect.before ? !scope : !!scope && !!scope.deletedAt === !!effect?.before?.deletedAt;
      })
    );
  }

  retryStorageRefusals = async () => {
    if (!this.canManageStorageRefusals() || this.disconnected) return;
    const refused = new Map([...this.state.journal].filter(([, entry]) => storageRefused(entry)));
    if (!refused.size) return;
    const generation = this.authGeneration;
    const stamp = this.options.sessionStamp?.();
    // Recheck the page before requeueing. A deferred or unsuccessful pull leaves the drafts parked.
    await this.refresh();
    let queued = false;
    await this.update((state) => {
      if (
        !this.canManageStorageRefusals() ||
        this.needsPull ||
        this.reviewNeedsPull ||
        this.disconnected ||
        this.error ||
        this.authGeneration !== generation ||
        this.verifiedStamp !== stamp ||
        this.options.sessionStamp?.() !== stamp
      )
        return state;
      const journal = new Map(state.journal);
      for (const [id, original] of refused) {
        const current = journal.get(id);
        if (
          !current ||
          current.heldForAccess ||
          !storageRefused(current) ||
          current.attempts !== original.attempts ||
          !this.canRetryStorageEntry(state, current)
        )
          continue;
        // A refusal is definitive. Keep the operation ID and preconditions for exactly-once delivery.
        journal.set(id, { ...current, phase: "queued", failure: undefined, uncertain: false });
        queued = true;
      }
      return queued ? { ...state, journal } : state;
    });
    if (queued) await this.run();
  };

  discardStorageRefusals = async () => {
    if (!this.canManageStorageRefusals()) return;
    const refused = new Map([...this.state.journal].filter(([, entry]) => storageRefused(entry)));
    await this.update((state) => {
      if (!this.canManageStorageRefusals() || !state.manifest || !("actions" in state.manifest) || !state.manifest.actions.edit) return state;
      const journal = new Map(state.journal);
      for (const [id, original] of refused) {
        const current = journal.get(id);
        if (current && !current.heldForAccess && storageRefused(current) && current.attempts === original.attempts) journal.delete(id);
      }
      return journal.size < state.journal.size ? { ...state, journal } : state;
    });
  };

  private authorizedLocally() {
    return !this.paused && (this.options.active?.() ?? true);
  }

  private issueEdit(): boolean {
    const m = this.state.manifest;
    return (
      !!this.account &&
      !!m &&
      "actions" in m &&
      m.actions.edit &&
      !this.readOnly &&
      !this.state.frozen &&
      this.options.instanceFence?.read() !== m.epoch.incarnation &&
      this.authorizedLocally()
    );
  }

  private publish() {
    const previous = this.view;
    const hasLocalAccess = this.authorizedLocally() && !this.state.unavailable;
    const visible = hasLocalAccess && this.isReady();
    this.view = project(visible ? this.state : emptyPage(), visible ? this.provisional : []);
    const scopes = [...this.view.scopes.values()].sort(compareByOrder);
    const scopesChanged = scopes.length !== this.scopeList.length || scopes.some((scope, index) => scope !== this.scopeList[index]);
    if (scopesChanged) this.scopeList = scopes;

    const touched = new Set<string>();
    for (const [id, row] of this.view.items) {
      const old = previous.items.get(id);
      if (row === old) continue;
      if (isLive(row)) touched.add(row.scopeId);
      if (isLive(old)) touched.add(old.scopeId);
    }
    for (const [id, row] of previous.items) if (isLive(row) && !this.view.items.has(id)) touched.add(row.scopeId);
    // A scope whose read has just finished is announced even when it is empty: an editor waiting for it has no other sign.
    for (const id of this.view.scopes.keys()) {
      const loaded = this.isScopeLoaded(id);
      if (loaded === this.announced.has(id)) continue;
      if (loaded) this.announced.add(id);
      else this.announced.delete(id);
      touched.add(id);
    }
    for (const id of touched) this.items.set(id, sortedItems(this.view, id));

    const manifest = this.state.manifest;
    const actions = manifest && "actions" in manifest ? manifest.actions : undefined;
    const reason = !this.account ? "public" : (this.readOnly ?? (actions && !actions.edit ? actions.reason : undefined));
    // A gesture shown on screen but not yet in the journal is not kept anywhere yet: it is "saving", even offline.
    const unsaved = hasLocalAccess ? this.provisional.filter((g) => !this.state.journal.has(g.operation.opId)).length : 0;
    const pending = hasLocalAccess ? unsaved + [...this.state.journal.values()].filter(outstanding).length : 0;
    const recovery = this.getRecovery().length;
    const refused = this.canManageStorageRefusals() ? [...this.state.journal.values()].filter((entry) => !entry.heldForAccess && storageRefused(entry)) : [];
    const error =
      this.error ??
      this.state.unavailable ??
      (this.state.frozen || (manifest && this.options.instanceFence?.read() === manifest.epoch.incarnation) ? "rollback" : undefined);
    const status: SurfaceStatus = {
      state: reason ? "readOnly" : unsaved ? "saving" : this.disconnected ? "offline" : recovery || refused.length ? "conflict" : pending ? "saving" : "saved",
      pending,
      ready: visible,
      disconnected: this.disconnected,
      recovery,
      recoveryVersion: recovery ? this.recoveryVersion : undefined,
      storageRefused: refused.length > 0,
      storageReason: sharedStorageLimitReason(refused.map(({ failure }) => (failure?.outcome === "rejected" ? failure.reason : undefined))),
      canRetryStorage: !this.disconnected && refused.some((entry) => this.canRetryStorageEntry(this.state, entry)),
      durable: this.options.storage.durable,
      canEdit: this.isReady() && this.issueEdit(),
      readOnlyReason: reason,
      error,
    };
    if (Object.keys(status).some((key) => status[key as keyof SurfaceStatus] !== this.status[key as keyof SurfaceStatus])) this.status = status;
    for (const listener of this.listeners) listener({ scopes: scopesChanged, items: touched });
  }

  private async update(change: (state: PageState) => PageState, announce = true, guard?: Guard) {
    const next = this.writes.then(async () => {
      let changed = false;
      const previous = this.state;
      this.state = await this.options.storage.transact((state) => {
        const updated = change(state);
        changed = updated !== state;
        return updated;
      }, guard);
      if (previous !== this.state) this.recoveryVersion++;
      if (announce && changed && this.started) this.options.onChange?.();
      this.publish();
      if (this.paused) return;
      for (const [id, entry] of this.state.journal) {
        const was = previous.journal.get(id);
        if (entry.phase === "acknowledged" && entry.receipt) this.settle(id, entry.receipt);
        if (entry.phase === "recovery" && entry.failure && was?.phase !== "recovery") {
          this.settle(id, entry.failure);
          if (!entry.heldForAccess) for (const listener of this.failures) listener({ mutations: entry.operation.mutations, result: entry.failure });
        }
      }
    });
    this.writes = next.catch(() => {});
    return next;
  }

  private settle(id: string, result: CommitResult) {
    this.waiters.get(id)?.(result);
    this.waiters.delete(id);
  }

  private refuse(mutations: SurfaceMutation[], result: Failure) {
    for (const listener of this.failures) listener({ mutations, result });
    return Promise.resolve(result);
  }

  beginInkRecovery = () => this.issueEdit() ? this.options.inkRecovery?.begin() : undefined;

  commit = async (input: SurfaceMutation[], intent?: SurfaceIntent, freshInk?: RecoveryScope): Promise<CommitResult> => {
    const mutations = structuredClone(input);
    if (!this.isReady() || !this.issueEdit()) return this.refuse(mutations, rejected("read_only"));
    const manifest = this.state.manifest!;
    const duplicate = mutations.length === 1 && mutations[0]?.op === "duplicateScope" ? mutations[0] : undefined;
    const groups: SurfaceMutation[][] = [mutations];
    let privateCopies: Set<string> | undefined;
    const sourceDependencies = new Set<string>();
    if (duplicate) {
      const source = this.view.scopes.get(duplicate.sourceId);
      const read = this.state.reads.get(duplicate.sourceId);
      if (!source || source.kind !== "sheet" || source.deletedAt || source.height === null || !source.paper)
        return this.refuse(mutations, rejected("not_found"));
      if (!read || read.cursor < source.itemSeq || (duplicate.baseItemSeq !== undefined && source.itemSeq !== duplicate.baseItemSeq)) {
        this.loadScope(source.id);
        return this.refuse(mutations, rejected("scope_not_ready"));
      }
      const sourceItems = this.getItems(source.id);
      for (const entry of [...this.state.journal.values(), ...this.provisional]) {
        if (outstanding(entry) && entry.touched.includes(source.id)) sourceDependencies.add(entry.operation.opId);
      }
      for (const key of [`s:${source.id}`, ...sourceItems.map((item) => `i:${item.id}`)]) {
        const dependency = this.view.origins.get(key);
        if (dependency) sourceDependencies.add(dependency);
      }
      if (sourceItems.some(({ type }) => !manifest.itemTypes.includes(type))) return this.refuse(mutations, rejected("unsupported_item_type"));
      const { add, copies, privateCopies: privateIds } = duplicateMutations(source, [...sourceItems], duplicate, this.account!);
      privateCopies = privateIds;
      groups.length = 0;
      let group: SurfaceMutation[] = [add];
      let bytes = 512 + new TextEncoder().encode(JSON.stringify(add)).length;
      const limits = "limits" in manifest ? manifest.limits : undefined;
      for (const copy of copies) {
        const size = new TextEncoder().encode(JSON.stringify(copy)).length + 1;
        if (group.length >= (limits?.mutationsPerOperation ?? 2000) || bytes + size > (limits?.requestBytes ?? 5 * 1024 * 1024)) {
          groups.push(group);
          group = [];
          bytes = 512;
        }
        group.push(copy);
        bytes += size;
      }
      groups.push(group);
    }

    for (const mutation of mutations) {
      const scopeId =
        mutation.op === "create"
          ? mutation.item.scopeId
          : mutation.op === "update" || mutation.op === "delete"
            ? this.getItem(mutation.id)?.scopeId
            : mutation.op === "deleteScope"
              ? mutation.id
              : undefined;
      if (!scopeId) continue;
      const scope = this.view.scopes.get(scopeId);
      const pending = [...this.state.journal.values(), ...this.provisional].filter(outstanding);
      if (
        pending.some((entry) => entry.operation.mutations.some((m) => m.op === "restoreScope" && m.id === scopeId)) ||
        (mutation.op === "deleteScope" &&
          (!scope ||
            (!this.isScopeLoaded(scopeId) && scope.itemCount > 0) ||
            (this.state.reads.get(scopeId)?.cursor ?? 0) < scope.itemSeq ||
            pending.some((entry) => entry.items.some((effect) => effect.scopeId === scopeId)) ||
            // An acknowledged write not yet pulled leaves the sheet's itemSeq stale: the delete would fail as a conflict.
            [...this.state.journal.values()].some(
              (entry) => entry.phase === "acknowledged" && entry.touched.includes(scopeId) && !entry.covered?.includes(scopeId),
            )))
      ) {
        this.loadScope(scopeId);
        return this.refuse(mutations, rejected("scope_not_ready"));
      }
    }

    const entries: Gesture[] = [];
    let view = this.view;
    for (const group of groups) {
      const entry = captureGesture(this.state, view, this.account!, group, [...sourceDependencies, ...entries.map((g) => g.operation.opId)], privateCopies);
      if ("outcome" in entry) {
        const failed = rejectedGesture(this.state, this.view, this.account!, mutations, entry, intent);
        await this.update((state) => {
          const updated = { ...state, journal: new Map(state.journal).set(failed.operation.opId, failed) };
          return state.unavailable ? forgetPrivateState(updated, this.account!, state.unavailable) : updated;
        });
        return entry;
      }
      if (intent) entry.intent = structuredClone(intent);
      if (freshInk && this.account && this.options.storage.durable && this.options.inkRecovery?.accepts(freshInk) && isolatedInk(entry, this.account)) {
        entry.teamDraft = { ...freshInk, draftRef: randomId() };
      }
      entries.push(entry);
      if (groups.length > 1) view = project(this.state, [...this.provisional, ...entries]);
    }

    const results = entries.map((entry) => new Promise<CommitResult>((resolve) => this.waiters.set(entry.operation.opId, resolve)));
    this.provisional = [...this.provisional, ...entries];
    this.publish();
    await this.update((state) => {
      const journal = new Map(state.journal);
      let position = state.nextPosition ?? 0;
      for (const entry of entries) {
        const recovery =
          !state.manifest ||
          !sameEpoch(state.manifest.epoch, entry.operation) ||
          entry.dependencies.some((id) => !journal.has(id) || journal.get(id)?.phase === "recovery");
        journal.set(entry.operation.opId, {
          ...entry,
          position: ++position,
          ...(recovery ? { phase: "recovery", failure: rejected("dependency_failed") } : {}),
        });
      }
      const updated = { ...state, journal, nextPosition: position };
      return state.unavailable ? forgetPrivateState(updated, this.account!, state.unavailable) : updated;
    });
    const ids = new Set(entries.map((entry) => entry.operation.opId));
    this.provisional = this.provisional.filter((entry) => !ids.has(entry.operation.opId));
    this.publish();
    for (const id of ids) if (!this.state.journal.has(id)) this.settle(id, rejected("not_found"));
    void this.run();
    const settled = await Promise.all(results);
    return (
      settled.find((result) => result.outcome !== "applied") ?? {
        outcome: "applied",
        items: settled.flatMap((result) => (result.outcome === "applied" ? result.items : [])),
        scopes: settled.flatMap((result) => (result.outcome === "applied" ? result.scopes : [])),
      }
    );
  };

  refresh = (): Promise<void> => {
    this.needsPull = true;
    return this.run();
  };

  private run = (): Promise<void> => {
    if (!this.started || !this.authorizedLocally()) return Promise.resolve();
    const delay = this.notBefore - Date.now();
    if (delay > 0) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.run(), Math.min(delay, 2_147_483_647));
      return Promise.resolve();
    }
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.options.storage
      .exclusive(async (guard) => {
        await this.update(unchanged, false);
        try {
          const deferred = this.notBefore;
          const work = () => this.sync(guard);
          await (this.options.stableSession ? this.options.stableSession(work, this.signal) : work());
          // A pass that ended by deferring keeps its backoff growing: only a clean pass resets it.
          if (this.notBefore === deferred) this.retry = 0;
        } catch (error) {
          if (this.signal.aborted || error instanceof CoordinationLost) return;
          this.needsPull = true;
          await this.handleSyncError(error);
        }
      })
      .then((held) => {
        if (!held && this.started) {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => void this.run(), 350);
        }
      })
      .catch(() => {
        if (!this.signal.aborted) this.defer();
      })
      .finally(() => {
        this.running = undefined;
        if (this.again) {
          this.again = false;
          void this.run();
        }
      });
    return this.running;
  };

  private defer(ms?: number) {
    this.retry = Math.min(this.retry + 1, 8);
    const backoff = Math.min(MAX_RETRY, 250 * 2 ** this.retry);
    // A requested delay is honoured, but a server that keeps asking for "at once" still gets the growing backoff.
    this.notBefore = Date.now() + (ms !== undefined && Number.isFinite(ms) ? Math.max(ms, backoff) : backoff);
    this.retryAfterDeadline = ms !== undefined && Number.isFinite(ms) ? this.notBefore : 0;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), Math.min(this.notBefore - Date.now(), 2_147_483_647));
  }

  private scheduleWrite(delay: number) {
    clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => void this.refresh(), Math.min(delay, 2_147_483_647));
  }

  private async pauseWrites(delay: number) {
    const ms = Number.isFinite(delay) ? Math.max(1000, delay) : 1000;
    await this.update((state) => ({ ...state, writeAfter: Date.now() + ms }));
    this.scheduleWrite(ms);
  }

  private checkActive(verified = false) {
    this.signal.throwIfAborted();
    if (!this.authorizedLocally()) throw new SurfaceHttpError(401, "unauthorized");
    if (this.options.sessionChanging?.() || (verified && this.account && this.options.sessionStamp?.() !== this.verifiedStamp))
      throw new SurfaceHttpError(409, "session_changing", {}, 500);
  }

  private async verifyPass(auth: PassAuth, guard: Guard) {
    if (!this.account) return;
    let stamp = this.options.sessionStamp?.();
    while (auth.generation !== this.authGeneration || auth.stamp !== stamp || Date.now() - auth.lastRequest >= SESSION_IDLE) {
      await guard();
      this.checkActive();
      const generation = this.authGeneration;
      const started = Date.now();
      await this.options.transport.verify(this.account, this.signal);
      this.checkActive();
      auth.generation = generation;
      auth.stamp = stamp;
      auth.lastRequest = started;
      stamp = this.options.sessionStamp?.();
      if (auth.generation === this.authGeneration && auth.stamp === stamp) break;
    }
    this.authChecked = true;
    this.verifiedStamp = auth.stamp;
  }

  private nextBatch(): Gesture[] {
    const queued = [...this.state.journal.values()].filter(outstanding);
    const first = queued[0];
    if (!first) return [];
    if (first.batch) return queued.filter((entry) => entry.batch === first.batch);
    const manifest = this.state.manifest;
    const limits = manifest && "limits" in manifest ? manifest.limits : SURFACE_LIMITS;
    const batch: Gesture[] = [];
    let bytes = envelopeBytes;
    let mutations = 0;
    for (const entry of queued) {
      if (
        entry.batch ||
        batch.length >= Math.min(this.batchLimit, limits.opsPerRequest, SURFACE_LIMITS.opsPerRequest) ||
        (batch.length > 0 && !sameEpoch(first.operation, entry.operation))
      )
        break;
      const size = encoder.encode(JSON.stringify(entry.operation)).length + Number(batch.length > 0);
      if (
        bytes + size > Math.min(limits.requestBytes, SURFACE_LIMITS.requestBytes) ||
        mutations + entry.operation.mutations.length > Math.min(limits.mutationsPerRequest, SURFACE_LIMITS.mutationsPerRequest)
      ) {
        if (!batch.length) return [entry]; // A single oversized gesture must be recovered whole.
        break;
      }
      batch.push(entry);
      mutations += entry.operation.mutations.length;
      bytes += size;
    }
    return batch;
  }

  private async sync(guard: () => Promise<void>) {
    const auth: PassAuth = { generation: -1, lastRequest: 0 };
    // A long outbox yields the coordinator periodically so locks don't block another tab indefinitely.
    for (let sent = 0; sent <= 24; sent++) {
      if (this.needsPull || this.reviewNeedsPull) {
        this.needsPull = false;
        await this.verifyPass(auth, guard);
        // A gated or interrupted pull restarts from the committed cursor.
        if (!(await this.pull(guard))) {
          this.needsPull = true;
          continue;
        }
      }
      if (!this.issueEdit()) return;
      const batch = this.nextBatch();
      if (!batch.length) return;
      const writeDelay = (this.state.writeAfter ?? 0) - Date.now();
      if (writeDelay > 0) {
        this.scheduleWrite(writeDelay);
        return;
      }
      if (sent === 24) {
        this.again = true;
        return;
      }
      if (!(await this.send(batch, auth, guard))) return;
    }
    this.defer();
  }

  private async pull(guard: () => Promise<void>): Promise<boolean> {
    await guard();
    this.checkActive(true);
    const { data, etag } = await this.options.transport.manifest(this.state.etag, this.signal);
    this.checkActive(true);
    this.disconnected = false;
    this.error = undefined;
    this.readOnly = undefined;
    if (data) await this.installManifest(data, etag);
    else this.publish();
    const manifest = this.state.manifest;
    if (!manifest || this.state.unavailable) return true;
    if ([...this.state.journal.values()].some((entry) => entry.phase === "acknowledged" && entry.acknowledgedAt === undefined)) {
      await this.update((state) => {
        const journal = new Map(state.journal);
        for (const [id, entry] of journal) {
          if (entry.phase === "acknowledged" && entry.acknowledgedAt === undefined) journal.set(id, { ...entry, acknowledgedAt: Date.now(), covered: [] });
        }
        return { ...state, journal };
      });
    }
    const wanted = new Set([...this.requested, ...this.state.reads.keys(), ...this.forceFull]);
    for (const entry of this.state.journal.values()) {
      if (outstanding(entry) || (entry.phase === "acknowledged" && entry.covered?.length !== entry.touched.length))
        for (const id of entry.touched) if (!entry.covered?.includes(id)) wanted.add(id);
    }
    // Recovery is compared with, and copied against, the current server state of the sheets it touches.
    for (const entry of this.state.journal.values()) {
      if (entry.phase === "recovery" && !entry.heldForAccess) for (const id of entry.touched) wanted.add(id);
    }
    if (manifest.pageType === "whiteboard") for (const scope of openScopes(manifest)) wanted.add(scope.id);

    for (const scope of openScopes(manifest)) {
      if (!wanted.has(scope.id)) continue;
      const previous = this.state.reads.get(scope.id);
      const refreshAck = [...this.state.journal.values()].some(
        (entry) => entry.phase === "acknowledged" && entry.touched.includes(scope.id) && !entry.covered?.includes(scope.id),
      );
      if (!refreshAck && !this.forceFull.has(scope.id) && previous && previous.cursor >= manifest.lowWater && previous.cursor >= scope.itemSeq) continue;
      let since = previous && previous.cursor >= manifest.lowWater && !this.forceFull.has(scope.id) ? previous.cursor : undefined;
      if (this.state.frozen && since !== undefined && since > manifest.seq) since = undefined;
      try {
        await this.readScope(scope.id, manifest, since, guard);
      } catch (error) {
        if (!(error instanceof SurfaceHttpError)) throw error;
        if (error.code === "resync_required") {
          if (error.details.reason === "cursor_ahead") await this.freeze(manifest.epoch.incarnation);
          if (error.details.reason === "cursor_expired" || error.details.reason === "cursor_ahead") this.forceFull.add(scope.id);
          // Restart with a fresh manifest and discard any staged pages.
          return false;
        }
        if (error.status === 404) {
          await guard();
          this.checkActive(true);
          const latest = await this.options.transport.manifest(undefined, this.signal);
          this.checkActive(true);
          if (latest.data) await this.installManifest(latest.data, latest.etag);
          if (!this.state.manifest?.scopes.some((s) => s.id === scope.id)) return false;
          throw new SurfaceHttpError(409, "surface_body_unavailable");
        }
        throw error;
      }
    }
    await this.maintainJournal(guard);
    if (this.reviewNeedsPull) this.recoveryVersion++;
    this.reviewNeedsPull = false;
    this.publish();
    return true;
  }

  private async maintainJournal(guard: Guard) {
    const expiredBefore = Date.now() - ACKNOWLEDGED_RETENTION;
    const eligible = (state: PageState, entry: Gesture) =>
      entry.phase === "recovery"
        ? !entry.heldForAccess && !storageRefused(entry) && hasExactRecovery(entry, state)
        : this.options.storage.durable &&
          entry.phase === "acknowledged" &&
          !entry.uncertain &&
          !entry.failure &&
          entry.acknowledgedAt !== undefined &&
          entry.acknowledgedAt < expiredBefore &&
          entry.touched.length > 0 &&
          entry.touched.every((id) => entry.confirmed?.includes(id));
    const candidate = (state: PageState) =>
      state.manifest &&
      !state.frozen &&
      this.options.instanceFence?.read() !== state.manifest.epoch.incarnation &&
      [...state.journal.values()].some((entry) => eligible(state, entry));
    if (!candidate(this.state)) return;
    await guard();
    this.checkActive();
    await this.update(
      (state) => {
        if (!this.authorizedLocally() || this.signal.aborted || !candidate(state)) return state;
        const dependencies = new Set([...state.journal.values(), ...this.provisional].filter(outstanding).flatMap((entry) => entry.dependencies));
        const journal = new Map(state.journal);
        for (const [id, entry] of journal) if (!dependencies.has(id) && eligible(state, entry)) journal.delete(id);
        return journal.size < state.journal.size ? { ...state, journal } : state;
      },
      true,
      this.options.storage.durable ? guard : undefined,
    );
  }

  private async installManifest(manifest: Manifest, etag?: string) {
    if (
      manifest.schemaVersion !== 1 ||
      manifest.pageId !== this.pageId ||
      (manifest.pageType !== "notebook" && manifest.pageType !== "whiteboard") ||
      (this.options.type !== undefined && manifest.pageType !== this.options.type) ||
      !!this.account !== "actions" in manifest
    ) {
      await this.update((state) => forgetPrivateState(state, this.account ?? "", "version"));
      return;
    }
    const previous = this.state.manifest;
    const frozen = this.options.instanceFence?.read() ?? this.state.frozen;
    if (frozen && frozen !== manifest.epoch.incarnation) this.options.instanceFence?.rotate(frozen);
    if (
      !this.state.frozen &&
      (frozen === manifest.epoch.incarnation ||
        (previous?.epoch.incarnation === manifest.epoch.incarnation &&
          (manifest.seq < this.state.head || manifest.epoch.generation < previous.epoch.generation)))
    )
      await this.freeze(manifest.epoch.incarnation);

    await this.update((state) => {
      const changedEpoch = !!state.manifest && !sameEpoch(state.manifest.epoch, manifest.epoch);
      const rollback = state.frozen === manifest.epoch.incarnation && state.manifest && manifest.seq < state.head;
      const present = new Set(openScopes(manifest).map((scope) => scope.id));
      let next = { ...state, manifest, etag, unavailable: undefined, head: changedEpoch || rollback ? manifest.seq : Math.max(state.head, manifest.seq) };
      if (changedEpoch || rollback) {
        for (const id of state.reads.keys()) if (present.has(id)) this.requested.add(id);
        next = { ...next, reads: new Map(), writeAfter: undefined };
        next = { ...next, journal: failGestures(next, next.journal.keys(), rejected(rollback ? "base_ahead" : "stale_epoch"), true).journal };
        this.hintSeq = -1;
      }
      if (next.frozen && next.frozen !== manifest.epoch.incarnation) next.frozen = undefined;
      if ([...next.reads.keys()].some((id) => !present.has(id))) {
        next.reads = new Map([...next.reads].filter(([id]) => present.has(id)));
      }
      let journal = next.journal;
      for (const [id, entry] of journal) {
        if (entry.heldForAccess && "actions" in manifest && manifest.actions.edit) {
          if (journal === next.journal) journal = new Map(journal);
          journal.set(id, { ...entry, heldForAccess: undefined });
        }
        if (entry.phase !== "acknowledged" || entry.covered?.length === entry.touched.length) continue;
        const covered = [...new Set([...(entry.covered ?? []), ...entry.touched.filter((scopeId) => !present.has(scopeId))])];
        if (covered.length === (entry.covered?.length ?? 0)) continue;
        if (journal === next.journal) journal = new Map(journal);
        journal.set(id, { ...entry, covered });
      }
      next.journal = journal;
      if ("actions" in manifest && !manifest.actions.edit && manifest.actions.reason !== "locked") {
        next = {
          ...next,
          journal: failGestures(
            next,
            [...next.journal].filter(([, g]) => outstanding(g)).map(([id]) => id),
            rejected(manifest.actions.reason),
          ).journal,
        };
      }
      return next;
    });
  }

  private async readScope(id: string, manifest: Manifest, since: number | undefined, guard: () => Promise<void>) {
    const scope = manifest.scopes.find((scope) => scope.id === id)!;
    const rows = new Map<string, Row>(since === undefined ? undefined : this.state.reads.get(id)?.rows);
    let query =
      since === undefined
        ? new URLSearchParams()
        : new URLSearchParams({ since: String(since), epoch: `${manifest.epoch.incarnation}.${manifest.epoch.generation}` });
    let cursor: number;
    while (true) {
      await guard();
      this.checkActive(true);
      const page = await this.options.transport.items(id, query, this.signal);
      this.checkActive(true);
      if (!sameEpoch(page.epoch, manifest.epoch) || page.scopeId !== id) throw new SurfaceHttpError(410, "resync_required", { reason: "epoch_changed" });
      for (const row of [...page.items, ...page.deleted.map((deleted) => ({ ...deleted, scopeId: id }))])
        if ((rows.get(row.id)?.rev ?? 0) <= row.rev) rows.set(row.id, row);
      if (page.next === null) {
        cursor = page.cursor;
        break;
      }
      query = new URLSearchParams({ next: page.next });
    }
    await guard();
    this.checkActive(true);
    await this.update(
      (state) => {
        if (!state.manifest || !sameEpoch(state.manifest.epoch, manifest.epoch) || !state.manifest.scopes.some((scope) => scope.id === id)) return state;
        const current = state.reads.get(id);
        if (current && current.cursor > cursor) return state;
        const reads = new Map(state.reads).set(id, { cursor, rows });
        let journal = state.journal;
        for (const [opId, entry] of journal) {
          if (entry.phase !== "acknowledged" || !entry.touched.includes(id)) continue;
          const confirmed = confirmsEffect(entry, scope, rows);
          const wasConfirmed = entry.confirmed?.includes(id) ?? false;
          const covered = entry.covered?.includes(id) ?? false;
          if (covered && confirmed === wasConfirmed) continue;
          if (journal === state.journal) journal = new Map(journal);
          journal.set(opId, {
            ...entry,
            covered: covered ? entry.covered : [...(entry.covered ?? []), id],
            confirmed: confirmed ? [...new Set([...(entry.confirmed ?? []), id])] : entry.confirmed?.filter((scopeId) => scopeId !== id),
          });
        }
        return { ...state, head: Math.max(state.head, cursor), reads, journal };
      },
      true,
      this.options.storage.durable ? guard : undefined,
    );
    this.forceFull.delete(id);
  }

  private async send(batch: Gesture[], auth: PassAuth, guard: Guard): Promise<boolean> {
    const operations = batch.map(({ operation }) => operation);
    const first = batch[0];
    const batchId = first.batch ?? randomId();
    await this.verifyPass(auth, guard);
    await guard();
    this.checkActive();
    await this.update((state) => {
      if (
        !batch.every(({ operation }) => {
          const entry = state.journal.get(operation.opId);
          return entry && outstanding(entry);
        })
      )
        return state;
      const journal = new Map(state.journal);
      for (const { opId } of operations) {
        const current = journal.get(opId)!;
        journal.set(opId, { ...current, phase: "sent", batch: batchId, attempts: (current.attempts ?? 0) + 1 });
      }
      return { ...state, journal };
    });
    await guard();
    this.checkActive();
    if (!this.issueEdit() || !operations.every(({ opId }) => this.state.journal.get(opId)?.batch === batchId)) return false;

    const resetBatch = (state: PageState, clearFrozen = false) => {
      const journal = new Map(state.journal);
      for (const entry of batch) {
        const id = entry.operation.opId;
        if (journal.get(id)?.batch === batchId) journal.set(id, clearFrozen ? { ...entry, batch: undefined } : entry);
      }
      return { ...state, journal };
    };

    let results: SurfaceOpResult[];
    let dispatched = false;
    let answered = false;
    try {
      // Check again after local transactions in case focus or the session changed while preparing the request.
      while (true) {
        await this.verifyPass(auth, guard);
        this.checkActive();
        if (auth.generation === this.authGeneration && auth.stamp === this.options.sessionStamp?.()) break;
      }
      if (!this.issueEdit()) {
        await this.update(resetBatch);
        return false;
      }
      auth.lastRequest = Date.now();
      dispatched = true;
      ({ results } = await this.options.transport.send(operations, this.signal));
      answered = true;
      this.checkActive();
      if (results.length !== operations.length || results.some((result, index) => result.opId !== operations[index].opId))
        throw new SurfaceHttpError(500, "invalid_write_response");
    } catch (error) {
      if (this.signal.aborted || error instanceof CoordinationLost) throw error;
      await guard();
      if (!dispatched) {
        await this.update(resetBatch);
        throw error;
      }
      // The server answered, but this tab can no longer record it (for example a sign-out began): the batch may have
      // been applied, so it stays sent and is retried as it is.
      if (answered) throw error;
      if (!(error instanceof SurfaceHttpError)) throw error;
      if (error.status === 413 && batch.length > 1) {
        this.batchLimit = Math.min(this.batchLimit, Math.ceil(batch.length / 2));
        await this.update((state) => resetBatch(state, true));
        return true;
      }
      if ([400, 413, 415].includes(error.status) || error.code === "bad_origin") {
        this.reviewNeedsPull = true;
        await this.update((state) =>
          failGestures(
            resetBatch(state),
            operations.map(({ opId }) => opId),
            rejected(error.code),
          ),
        );
        return true;
      }
      if ([401, 403, 404, 423, 429].includes(error.status)) await this.update(resetBatch);
      if (error.status === 423 || error.status === 403) {
        this.readOnly = error.status === 423 ? "locked" : error.code === "token_read_only" ? "read_only_token" : "role";
        if (error.status === 403) {
          await this.update((state) =>
            failGestures(
              state,
              [...state.journal].filter(([, entry]) => outstanding(entry)).map(([id]) => id),
              rejected(error.code),
            ),
          );
        }
        this.needsPull = true;
        this.publish();
        this.defer();
        return false;
      }
      throw error;
    }

    await guard();
    this.checkActive();
    const failure = results.find((result) => result.outcome !== "applied");
    const throttled = failure?.outcome === "conflict" && failure.error === "limit_exceeded" && failure.limit === "receiptsPerPage" && failure.retryAt;
    this.disconnected = false;
    this.error = undefined;
    if (failure && !throttled && failure.outcome !== "skipped") {
      this.reviewNeedsPull = true;
      if (failure.error === "rebase_required") {
        for (const scope of batch.find(({ operation }) => operation.opId === failure.opId)!.touched) this.forceFull.add(scope);
      }
    }
    await this.update((state) => {
      let next = resetBatch(state, true);
      for (const result of results) {
        if (result.outcome !== "applied") break;
        const entry = next.journal.get(result.opId);
        if (!entry || !outstanding(entry)) continue;
        const receipt = { outcome: "applied" as const, items: result.items, scopes: result.scopes };
        next.journal.set(result.opId, { ...entry, phase: "acknowledged", receipt, acknowledgedAt: Date.now(), covered: [] });
      }
      if (failure && !throttled && failure.outcome !== "skipped" && failure.error !== "base_ahead") {
        const reason: Failure =
          failure.outcome === "conflict"
            ? { outcome: "conflict", error: failure.error, conflicts: failure.conflicts, limit: failure.error === "limit_exceeded" ? failure.limit : undefined }
            : refusedByServer(failure);
        next = failGestures(next, [failure.opId], reason);
      }
      return next;
    });

    if (results[0]?.outcome === "applied") {
      // Reconcile the acknowledged overlays together, or sooner on a newer hint. Never infer a page cursor.
      clearTimeout(this.ackTimer);
      this.ackTimer = setTimeout(() => void this.refresh(), ACK_PULL_DELAY);
    }
    if (!failure) return true;
    if (failure.outcome === "skipped") {
      this.needsPull = true;
      this.defer();
      return false;
    }
    if (failure.error === "base_ahead") await this.freeze(first.operation.incarnation);
    if (throttled) {
      await this.pauseWrites(Date.parse(throttled) - Date.now());
      return false;
    }
    return true;
  }

  private freeze(incarnation: string) {
    this.options.instanceFence?.freeze(incarnation);
    return this.update((state) => {
      for (const id of state.reads.keys()) this.requested.add(id);
      return {
        ...failGestures(state, state.journal.keys(), rejected("base_ahead"), true),
        frozen: incarnation,
        reads: new Map(),
        head: 0,
        etag: undefined,
      };
    });
  }

  private async loseReach() {
    await this.update((state) => forgetPrivateState(state, this.account ?? "", "access"));
    this.options.onReachLost?.();
  }

  private async handleSyncError(error: unknown) {
    if (error instanceof SurfaceHttpError) {
      if (error.status === 404 || (error.status === 410 && error.code === "link_expired") || (!this.account && error.status === 401)) {
        await this.loseReach();
        return;
      }
      if (error.status === 401) {
        this.suspend();
        this.options.onSessionLost?.();
        return;
      }
      if (error.code === "unsupported_page_type") {
        await this.update((state) => forgetPrivateState(state, this.account ?? "", "version"));
        this.options.onReachLost?.();
        return;
      }
      if (error.code === "session_changing") {
        this.defer(error.retryAfter);
        return;
      }
      if (error.status === 0 || [502, 504].includes(error.status)) this.disconnected = true;
      else this.error = error.status === 429 ? "rate_limit" : "server";
      this.defer(error.retryAfter);
    } else {
      this.disconnected = true;
      this.defer();
    }
    this.publish();
  }
}

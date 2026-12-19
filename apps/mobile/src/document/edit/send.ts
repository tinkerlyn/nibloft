import { applyUpdate, Doc } from "yjs";
import { mobileApiPrefix, type ConnectionClient, type RequestOptions } from "../../connection/client";
import { ConnectionError, isTerminal } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { readableRows } from "../../downloads/store";
import { mobileDocumentSnapshotSchema, mobileDocumentUpdatesResultSchema } from "../../reuse/contracts";
import { renumberLocalDocumentUpdate, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { base64url, readCatalogState } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";
import {
  acknowledgeDocumentEdits,
  deleteOrphanedEdits,
  markDispatched,
  mergeUndispatched,
  orphanedEdits,
  prependDocumentEdit,
  readHeadBlock,
  readPendingRows,
  renumberDocumentEdit,
  setHeadBlock,
  type Block,
  type PendingRow,
} from "./journal";

/** Server limits: 16 updates and 256 KiB of decoded updates per request. */
const ROWS_PER_REQUEST = 16;
const BATCH_LIMIT = 256 * 1024;
/** The server charges one write unit per started 512 KiB of Document and update bytes, at most 32, and allows 32 a minute per session. */
const UNIT_BYTES = 512 * 1024;
const MAX_UNITS = 32;
const UNITS_PER_MINUTE = 24;
const MINUTE = 60_000;
const EDIT_DELAY = 2_000;
const OLDEST_DELAY = 10_000;
const CHECKPOINT_DELAY = 5_000;
const DEPENDENCY_ATTEMPTS = 3;

export type SendUpdates = (
  id: string,
  generation: string,
  updates: readonly { id: string; update: string }[],
  beforeSend: NonNullable<RequestOptions["beforeSend"]>,
) => Promise<void>;
export type DocumentSnapshot = { update: Uint8Array; stateVector: Uint8Array };
export type DocumentUpdateWire = {
  /** Resolves only when the server applied or replayed every update of the request. */
  send: SendUpdates;
  /** The server's full state, used to check expired rows and to repair missing dependencies. */
  snapshot?: (id: string, generation: string) => Promise<DocumentSnapshot>;
};
export type SendContext = {
  wire: DocumentUpdateWire;
  online: () => boolean;
  /** Asks the catalog to refresh, after the server reports a missing page or a new restore generation. */
  refresh?: () => Promise<unknown>;
  /** Replaces `online` for the send that runs when the app moves to the background. */
  backgroundOnline?: () => boolean;
};
/**
 * Supplied by the editing session: the server state its document holds that `server` lacks (remote items only),
 * as one Yjs update, or nothing. The sender journals it as a row ahead of the pending rows.
 */
export type DependencyRepair = (pageId: string, server: DocumentSnapshot) => Promise<Uint8Array | undefined> | Uint8Array | undefined;

/** A page created on this iPad keeps its refusal in `document_drafts`; `DocumentDrafts` supplies these rules. */
export type DraftState = { session: string; generation: string; writable: boolean; blocked: Block | null; blockedCatalog: string | null };
export type DraftPolicy = {
  /** Undefined when the page has no unretired draft. */
  read(tx: ReadTransaction, pageId: string): Task<DraftState | undefined>;
  block(tx: WriteTransaction, pageId: string, draft: DraftState, block: Block | null, catalog: string | null): Task<void>;
};

type Timers = { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
type Mode = "now" | "scheduled";
type Outcome = "again" | "done" | "stop";
type Prepared = { wait: number } | { plan: Plan; rows: PendingRow[]; units: number };

type Plan = {
  draft?: DraftState;
  session: string;
  generation: string;
  stamp: string;
  writable: boolean;
  blocked: Block | null;
  blockedCatalog: string | null;
  /** The page's unacknowledged local rows from the head, while their session and generation match the catalog. */
  sendable: PendingRow[];
  size: number;
};

type PageState = {
  limit: number;
  isolate: number;
  renumbered: Set<string>;
  dependencies: number;
  generation: number;
  soft: number;
  softUntil: number;
  hardUntil: number;
  due: number;
  firstEdit?: number;
  /** Counts `edited` calls, so a pass clears the schedule only when no edit arrived while it ran. */
  edits: number;
  replans: number;
};

class ContextChanged extends Error {
  constructor() {
    super("The document sync context changed.");
  }
}

/** Tables whose commits can change whether a prepared request may still be dispatched. */
const authority = new Set([
  "document_drafts",
  "document_edits",
  "document_heads",
  "document_updates",
  "sync_catalog",
  "sync_outbox",
  "sync_frames",
  "sync_recovery",
  "database_frames",
  "database_selections",
]);

/** Milliseconds encoded in a UUIDv7. */
export function uuidTime(id: string): number {
  return Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16);
}

function decode(value: string) {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

/** Edit rights without a lock on an ordinary Document page or row body. */
function* writableDocument(tx: ReadTransaction, pageId: string): Task<boolean> {
  const [page] = yield* tx.all<{ writable: number }>(
    `SELECT frame->>'role' IN ('full','editor') AND coalesce(frame->>'locked',0) = 0 AND frame->>'kind' <> 'database'
       AND coalesce(frame->>'pageType','document') = 'document' AS writable
     FROM sync_frames WHERE key = 'page:' || ?`,
    [pageId],
  );
  if (page) return !!page.writable;
  const [row] = yield* tx.all<{ writable: number }>(
    `SELECT db.frame->>'role' IN ('full','editor') AND coalesce(r.body->>'$.row.locked',0) = 0
       AND coalesce(r.body->>'$.row.pageType','document') = 'document' AS writable
     ${readableRows} AND r.subject = ? LIMIT 1`,
    [pageId],
  );
  return !!row?.writable;
}

function* readPlan(tx: ReadTransaction, pageId: string, policy: DraftPolicy): Task<Plan | undefined> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) return;
  const { session } = catalog;
  const generation = catalog.watermark.incarnation;
  const draft = yield* policy.read(tx, pageId);
  const head = draft ? draft : yield* readHeadBlock(tx, pageId);
  const writable = draft ? draft.writable : yield* writableDocument(tx, pageId);
  const sendable: PendingRow[] = [];
  for (const row of yield* readPendingRows(tx, pageId)) {
    // Draft rows have no journal row and use the draft's context. Rows of another session or generation wait for
    // reconciliation, and every later row waits behind them.
    const context = row.edit ? row : draft;
    if (context?.session !== session || context.generation !== generation) break;
    sendable.push(row);
  }
  const [measured] = yield* tx.all<{ size: number }>(
    `SELECT coalesce((SELECT max(length(body)) FROM download_pages WHERE page_id = ?), 0)
       + coalesce((SELECT sum(length(bytes)) FROM document_updates WHERE page_id = ?), 0) AS size`,
    [pageId, pageId],
  );
  return {
    draft,
    session,
    generation,
    stamp: JSON.stringify(catalog.watermark),
    writable,
    blocked: head.blocked,
    blockedCatalog: head.blockedCatalog,
    sendable,
    size: measured?.size ?? 0,
  };
}

/** The catalog session and generation, and the page's edit rights, without its rows. */
function* readAuthority(tx: ReadTransaction, pageId: string, policy: DraftPolicy) {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) return;
  const draft = yield* policy.read(tx, pageId);
  return {
    session: catalog.session,
    generation: catalog.watermark.incarnation,
    writable: draft ? draft.writable : yield* writableDocument(tx, pageId),
  };
}

const sameContext = (current: Plan | undefined, plan: Plan): current is Plan =>
  !!current && current.session === plan.session && current.generation === plan.generation;

/** Sends the account's unacknowledged local Document rows, drafts and editor rows alike, each exactly once. */
export class DocumentSender {
  private pages = new Map<string, PageState>();
  private spent: { at: number; units: number }[] = [];
  private waitUntil = 0;
  private running?: Promise<void>;
  private again?: { context: SendContext; mode: Mode };
  private attached?: { context: SendContext; timers: Timers };
  private timer?: { handle: unknown; at: number };
  private repairs = new Map<string, DependencyRepair>();

  constructor(
    private replica: Replica,
    private options: {
      available: () => boolean;
      supported: () => boolean;
      newId: () => string;
      policy: DraftPolicy;
      now?: () => number;
      unitsPerMinute?: number;
    },
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private state(id: string): PageState {
    let state = this.pages.get(id);
    if (!state) {
      state = {
        limit: ROWS_PER_REQUEST,
        isolate: 0,
        renumbered: new Set(),
        dependencies: 0,
        generation: 0,
        soft: 0,
        softUntil: 0,
        hardUntil: 0,
        due: Infinity,
        edits: 0,
        replans: 0,
      };
      this.pages.set(id, state);
    }
    return state;
  }

  /** Enables scheduled sends with this context. */
  attach(context: SendContext, timers: Timers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as never) }) {
    this.attached = { context, timers };
    this.arm();
    return () => {
      if (this.attached?.context !== context) return;
      if (this.timer) timers.clearTimeout(this.timer.handle);
      this.timer = undefined;
      this.attached = undefined;
    };
  }

  /** The session supplies the server state that the server lost, for `document_dependencies_missing`. */
  setRepair(pageId: string, repair: DependencyRepair | undefined) {
    if (repair) this.repairs.set(pageId, repair);
    else this.repairs.delete(pageId);
  }

  /** Schedules a send 2 seconds after the last edit or 10 seconds after the oldest unsent edit, whichever comes first. */
  edited(pageIds: readonly string[]) {
    const now = this.now();
    for (const id of pageIds) {
      const state = this.state(id);
      state.firstEdit ??= now;
      state.edits++;
      state.due = Math.min(now + EDIT_DELAY, state.firstEdit + OLDEST_DELAY);
    }
    this.arm();
  }

  /** Forgets retries and halving for a page, after Retry or Discard. */
  reset(id: string) {
    this.pages.delete(id);
  }

  /** Clears a page's block. A clock refusal renumbers its rows when the iPad's clock has moved back since. */
  async retry(id: string) {
    const { policy, available, newId } = this.options;
    const now = this.now();
    await this.replica.write(function* (tx) {
      const plan = yield* readPlan(tx, id, policy);
      if (!plan?.blocked) return;
      guardCommit(tx, () => {
        if (!available()) throw new ConnectionError("cancelled");
      });
      if (plan.blocked === "clock") yield* renumberAfterClockChange(tx, id, plan, now, newId);
      yield* setBlock(tx, id, plan, null, null, policy);
    });
    this.reset(id);
  }

  /** Sends every page whose rows may be sent now. Concurrent calls join the running pass and run it once more. */
  flush(context: SendContext | undefined = this.attached?.context, mode: Mode = "now"): Promise<void> {
    if (!context) return Promise.resolve();
    this.again = { context, mode: this.again?.mode === "now" ? "now" : mode };
    this.running ??= (async () => {
      while (this.again) {
        const next = this.again;
        this.again = undefined;
        await this.pass(next.context, next.mode);
      }
    })().finally(() => {
      this.running = undefined;
      this.arm();
    });
    return this.running;
  }

  /** Waits until no pass is running, including one a timer started. */
  async settled(): Promise<void> {
    while (this.running) await this.running.catch(() => undefined);
  }

  /** Sends at once while the app moves to the background. */
  background() {
    const context = this.attached?.context;
    if (!context) return Promise.resolve();
    return this.flush({ ...context, online: context.backgroundOnline ?? context.online });
  }

  private arm() {
    const attached = this.attached;
    if (!attached) return;
    let at = Infinity;
    for (const state of this.pages.values()) {
      if (state.due < Infinity) at = Math.min(at, Math.max(state.due, state.softUntil, state.hardUntil, this.waitUntil));
    }
    if (this.timer && this.timer.at <= at) return;
    if (this.timer) attached.timers.clearTimeout(this.timer.handle);
    this.timer = undefined;
    if (at === Infinity || this.running || (at <= this.now() && !this.ready(attached.context))) return;
    const handle = attached.timers.setTimeout(() => {
      this.timer = undefined;
      void this.flush(attached.context, "scheduled").catch(() => undefined);
    }, Math.max(0, at - this.now()));
    this.timer = { handle, at };
  }

  private ready(context: SendContext) {
    return this.options.supported() && context.online() && this.options.available() && this.now() >= this.waitUntil;
  }

  private async pass(context: SendContext, mode: Mode) {
    if (!this.ready(context)) return;
    // One read lists the pages in order of their oldest row, and a row without a page when journal rows lost their
    // update to a purge elsewhere.
    const pages = await this.replica.read<{ page_id: string | null }>(
      `SELECT page_id FROM (
         SELECT page_id, min(sequence) AS first FROM document_updates WHERE origin = 'local' AND acknowledged = 0 GROUP BY page_id
         UNION ALL SELECT NULL, -1 WHERE EXISTS (${orphanedEdits})
       ) ORDER BY first`,
    );
    if (pages[0]?.page_id === null) {
      await this.replica.write(function* (tx) {
        yield* deleteOrphanedEdits(tx);
      });
    }
    const pending = new Set(pages.flatMap(({ page_id }) => (page_id === null ? [] : [page_id])));
    for (const [id, state] of this.pages) {
      if (!pending.has(id) && state.due === Infinity) this.pages.delete(id);
    }
    for (const id of pending) {
      if (!this.ready(context)) return;
      const state = this.state(id);
      const now = this.now();
      if (state.hardUntil > now) continue;
      if (mode === "scheduled" && (state.due > now || state.softUntil > now)) continue;
      state.replans = 0;
      let outcome: Outcome;
      try {
        outcome = await this.sendPage(id, state, context);
      } catch {
        // A replica or snapshot failure leaves every row as it was.
        this.backoff(state);
        continue;
      }
      if (outcome === "stop") return;
    }
  }

  private backoff(state: PageState) {
    state.soft++;
    state.softUntil = this.now() + Math.min(MINUTE, 2_000 * 2 ** (state.soft - 1));
    state.due = state.softUntil;
  }

  private budget(units: number): number {
    const now = this.now();
    const limit = this.options.unitsPerMinute ?? UNITS_PER_MINUTE;
    this.spent = this.spent.filter(({ at }) => at > now - MINUTE);
    let total = this.spent.reduce((sum, { units }) => sum + units, 0);
    if (!total || total + units <= limit) return 0;
    for (const { at, units: used } of this.spent) {
      total -= used;
      if (!total || total + units <= limit) return at + MINUTE;
    }
    return now + MINUTE;
  }

  private async sendPage(id: string, state: PageState, context: SendContext): Promise<Outcome> {
    const settled = (edits: number) => {
      if (state.edits !== edits) return;
      state.firstEdit = undefined;
      state.due = Infinity;
    };
    for (let round = 0; round < 64; round++) {
      if (!this.ready(context)) return "stop";
      const edits = state.edits;
      const prepared = await this.prepare(id, state);
      if (!prepared) {
        settled(edits);
        return "done";
      }
      if ("wait" in prepared) {
        state.due = prepared.wait;
        return "done";
      }
      const { plan, rows, units } = prepared;
      const operationIds = rows.map(({ operationId }) => operationId);
      this.spent.push({ at: this.now(), units });
      try {
        await context.wire.send(
          id,
          plan.generation,
          rows.map(({ operationId, bytes }) => ({ id: operationId, update: base64url(bytes) })),
          () => this.replica.prepareDispatch(this.dispatchCheck(id, plan, operationIds, context), authority),
        );
      } catch (error) {
        const outcome = await this.refused(id, state, plan, rows, error, context);
        if (outcome === "again") continue;
        // A block or a stop without a wait leaves the page to the next explicit flush, not to the timer.
        if (state.due <= this.now()) state.due = Infinity;
        return outcome;
      }
      try {
        await this.acknowledge(id, plan, operationIds);
      } catch (error) {
        // The server applied the rows. They stay unacknowledged here and their replay acknowledges them later.
        if (error instanceof ContextChanged) return "done";
        throw error;
      }
      state.soft = 0;
      state.softUntil = 0;
      state.dependencies = 0;
      state.generation = 0;
      if (state.isolate) state.isolate--;
      if (rows.length === plan.sendable.length) {
        // Rows journaled after the plan keep the send their edit scheduled.
        settled(edits);
        return "done";
      }
    }
    return "done";
  }

  /**
   * Chooses the next request from the head. When a block must clear, rows must merge or a row must be marked
   * dispatched, the choice is made again in one write that does all of it; draft rows and rows already marked only
   * need a read.
   */
  private async prepare(id: string, state: PageState): Promise<Prepared | undefined> {
    const { policy, newId, available } = this.options;
    const now = this.now();
    const budget = (units: number) => this.budget(units);
    const choose = (plan: Plan) => {
      const limit = state.isolate ? 1 : state.limit;
      const rows: PendingRow[] = [];
      let size = 0;
      for (const row of plan.sendable) {
        if (rows.length >= limit || (rows.length && size + row.bytes.length > BATCH_LIMIT)) break;
        rows.push(row);
        size += row.bytes.length;
      }
      return { rows, units: Math.min(MAX_UNITS, Math.max(1, Math.ceil(plan.size / UNIT_BYTES))) };
    };
    const read = await this.replica.readSnapshot(function* (tx): Task<Prepared | "write" | undefined> {
      const plan = yield* readPlan(tx, id, policy);
      if (!plan?.sendable.length) return;
      if (plan.blocked) return clears(plan, now) ? "write" : undefined;
      if (!plan.writable) return;
      const { rows, units } = choose(plan);
      const wait = budget(units);
      if (wait > now) return { wait };
      return plan.sendable.some((row) => row.edit && !row.dispatched) ? "write" : { plan, rows, units };
    });
    if (read !== "write") return read;
    return this.replica.write(function* (tx): Task<Prepared | undefined> {
      let plan = yield* readPlan(tx, id, policy);
      if (!plan?.sendable.length) return;
      if (plan.blocked) {
        if (!(yield* unblock(tx, id, plan, now, newId, policy))) return;
        plan = yield* readPlan(tx, id, policy);
        if (!plan?.sendable.length || plan.blocked) return;
      }
      if (!plan.writable) return;
      const wait = budget(choose(plan).units);
      if (wait > now) return { wait };
      guardCommit(tx, () => {
        if (!available()) throw new ConnectionError("cancelled");
      });
      if (!state.isolate && (yield* mergeUndispatched(tx, id, newId))) plan = (yield* readPlan(tx, id, policy))!;
      const { rows, units } = choose(plan);
      yield* markDispatched(
        tx,
        id,
        rows.filter((row) => row.edit && !row.dispatched).map(({ operationId }) => operationId),
      );
      return { plan, rows, units };
    });
  }

  private dispatchCheck(id: string, plan: Plan, operationIds: readonly string[], context: SendContext) {
    const { policy, available } = this.options;
    return function* (tx: ReadTransaction): Task<() => undefined> {
      const current = yield* readPlan(tx, id, policy);
      if (!sameContext(current, plan) || current.blocked || !current.writable || operationIds.some((operation, i) => current.sendable[i]?.operationId !== operation)) {
        throw new ContextChanged();
      }
      return () => {
        if (!context.online() || !available()) throw new ContextChanged();
      };
    };
  }

  /** Rechecks the catalog session, generation and grant in the acknowledging write. */
  private acknowledge(id: string, plan: Plan, operationIds: readonly string[]) {
    const { policy, available } = this.options;
    return this.replica.write(function* (tx) {
      const current = yield* readAuthority(tx, id, policy);
      guardCommit(tx, () => {
        if (!available() || current?.session !== plan.session || current.generation !== plan.generation || !current.writable) {
          throw new ContextChanged();
        }
      });
      yield* acknowledgeDocumentEdits(tx, id, operationIds);
    });
  }

  private block(id: string, plan: Plan, block: Block, context: SendContext, refresh = false): Promise<Outcome> {
    const { policy, available } = this.options;
    return this.replica
      .write(function* (tx) {
        const current = yield* readPlan(tx, id, policy);
        if (!sameContext(current, plan)) return;
        guardCommit(tx, () => {
          if (!available()) throw new ConnectionError("cancelled");
        });
        yield* setBlock(tx, id, current, block, current.stamp, policy);
      })
      .then(async () => {
        if (refresh) await context.refresh?.().catch(() => undefined);
        return "done" as const;
      });
  }

  /** Changes the head rows of a refused request in one committed write, if they are still the head. */
  private amend(id: string, plan: Plan, rows: readonly PendingRow[], work: (tx: WriteTransaction) => Task<void>) {
    const { policy, available } = this.options;
    return this.replica.write(function* (tx) {
      const current = yield* readPlan(tx, id, policy);
      guardCommit(tx, () => {
        if (!available()) throw new ConnectionError("cancelled");
      });
      if (!sameContext(current, plan) || !current.writable || rows.some((row, i) => current.sendable[i]?.operationId !== row.operationId)) {
        throw new ContextChanged();
      }
      yield* work(tx);
    });
  }

  private async refused(id: string, state: PageState, plan: Plan, rows: PendingRow[], error: unknown, context: SendContext): Promise<Outcome> {
    if (error instanceof ContextChanged) {
      if (++state.replans <= 3) return "again";
      this.backoff(state);
      return "done";
    }
    if (!(error instanceof ConnectionError)) {
      // An invalid or lost reply. The rows may have been applied: send the same IDs and bytes again later.
      this.backoff(state);
      return "done";
    }
    const { status = 0, serverCode, retryAfterMs } = error.details;
    const now = this.now();
    if (isTerminal(error) || status === 401 || ["cancelled", "signed_out", "upgrade_required", "server_identity_changed", "credential_rejected", "unauthorized", "outside_issuer"].includes(error.code)) {
      return "stop";
    }
    if (error.code === "offline" || error.code === "timeout" || error.code === "tls") {
      this.backoff(state);
      return "stop";
    }
    if (status === 429 || error.code === "throttled") {
      this.waitUntil = now + (retryAfterMs ?? MINUTE);
      state.due = this.waitUntil;
      return "stop";
    }
    if (status === 503 && serverCode === "catalog_checkpoint_unavailable") {
      // The batch can have committed before the failure. The same IDs recover its receipts.
      this.waitUntil = now + Math.max(CHECKPOINT_DELAY, retryAfterMs ?? 0);
      state.due = this.waitUntil;
      return "stop";
    }
    if (status >= 500 || error.code === "server_error") {
      this.backoff(state);
      return "stop";
    }
    if (status === 404 || error.code === "gone" || serverCode === "unsupported_page_type") return this.block(id, plan, "gone", context, true);
    if (status === 423 || error.code === "locked") return this.block(id, plan, "locked", context);
    if (error.code === "forbidden") return this.block(id, plan, "forbidden", context);
    const [head] = rows;
    switch (serverCode) {
      case "mobile_generation_changed":
        // Every row stays as it is. Reconciling them against the new generation is the restore step's work.
        state.generation++;
        state.hardUntil = now + Math.min(MINUTE, 5_000 * 2 ** (state.generation - 1));
        state.due = state.hardUntil;
        await context.refresh?.().catch(() => undefined);
        return "stop";
      case "invalid_input":
        return this.block(id, plan, "rejected", context);
      case "invalid_document_update":
        if (rows.length > 1) return this.isolate(state, rows);
        return this.block(id, plan, "rejected", context);
      case "document_clock_skew":
        if (rows.length > 1) return this.isolate(state, rows);
        return this.block(id, plan, "clock", context);
      case "document_update_id_reused": {
        if (rows.length > 1) return this.isolate(state, rows);
        if (!head || state.renumbered.has(head.operationId)) return this.block(id, plan, "rejected", context);
        // A refused batch changes nothing, and the server holds these bytes under no ID of this page.
        const operationId = this.options.newId();
        await this.amend(id, plan, rows, (tx) => renumber(tx, id, head, operationId));
        state.renumbered.add(operationId);
        return "again";
      }
      case "document_update_expired":
        return this.expired(id, plan, rows, context);
      case "document_dependencies_missing":
        return this.dependencies(id, state, plan, context);
      case "document_too_large":
        return this.block(id, plan, "too-large", context);
    }
    if (status === 413) {
      if (rows.length > 1) {
        state.limit = Math.max(1, Math.floor(rows.length / 2));
        return "again";
      }
      return this.block(id, plan, "too-large", context);
    }
    if (status >= 400) return this.block(id, plan, "rejected", context);
    this.backoff(state);
    return "done";
  }

  /** Sends the refused request's rows one at a time from the head, so the refusal names one row. */
  private isolate(state: PageState, rows: readonly PendingRow[]): Outcome {
    state.isolate = rows.length;
    return "again";
  }

  /** Acknowledges rows whose items and deletions the server already holds; the others get new IDs. */
  private async expired(id: string, plan: Plan, rows: PendingRow[], context: SendContext): Promise<Outcome> {
    if (!context.wire.snapshot) return this.block(id, plan, "rejected", context);
    const server = await context.wire.snapshot(id, plan.generation);
    const contained: string[] = [];
    const missing: PendingRow[] = [];
    const doc = new Doc();
    try {
      applyUpdate(doc, server.update);
      let changed = false;
      doc.on("update", () => {
        changed = true;
      });
      for (const row of rows) {
        changed = false;
        applyUpdate(doc, row.bytes);
        if (changed || doc.store.pendingStructs || doc.store.pendingDs) missing.push(row);
        else contained.push(row.operationId);
      }
    } finally {
      doc.destroy();
    }
    const renumbered = missing.map((row) => ({ row, operationId: this.options.newId() }));
    await this.amend(id, plan, rows, function* (tx) {
      yield* acknowledgeDocumentEdits(tx, id, contained);
      for (const { row, operationId } of renumbered) yield* renumber(tx, id, row, operationId);
    });
    return "again";
  }

  private async dependencies(id: string, state: PageState, plan: Plan, context: SendContext): Promise<Outcome> {
    state.dependencies++;
    if (state.dependencies >= DEPENDENCY_ATTEMPTS) return this.block(id, plan, "dependencies", context);
    const repair = this.repairs.get(id);
    if (repair && context.wire.snapshot) {
      const update = await repair(id, await context.wire.snapshot(id, plan.generation));
      if (update?.length) {
        const entry = { pageId: id, session: plan.session, generation: plan.generation, update, typed: "", operationId: this.options.newId() };
        await this.amend(id, plan, [], (tx) => prependDocumentEdit(tx, entry));
        return "again";
      }
    }
    state.hardUntil = this.now() + Math.min(MINUTE, 5_000 * 2 ** (state.dependencies - 1));
    state.due = state.hardUntil;
    await context.refresh?.().catch(() => undefined);
    return "done";
  }
}

function* renumber(tx: WriteTransaction, pageId: string, row: PendingRow, operationId: string): Task<void> {
  if (row.edit) yield* renumberDocumentEdit(tx, pageId, row.operationId, operationId);
  else yield* renumberLocalDocumentUpdate(tx, pageId, row.operationId, operationId);
}

function* setBlock(tx: WriteTransaction, pageId: string, plan: Plan, block: Block | null, catalog: string | null, policy: DraftPolicy): Task<void> {
  if (plan.draft) yield* policy.block(tx, pageId, plan.draft, block, catalog);
  else yield* setHeadBlock(tx, pageId, plan.generation, block, catalog);
}

/**
 * The server refused the head row as written with a future clock, so no row from the head on has reached it.
 * Once the iPad's clock reads earlier than the head row's ID, the clock has been corrected: give the rows new IDs.
 */
function* renumberAfterClockChange(tx: WriteTransaction, pageId: string, plan: Plan, now: number, newId: () => string): Task<boolean> {
  const [head] = plan.sendable;
  if (!head || now >= uuidTime(head.operationId)) return false;
  for (const row of plan.sendable) yield* renumber(tx, pageId, row, newId());
  return true;
}

/** Whether a block's condition has passed: a newer catalog that grants edit rights, or a corrected clock. */
function clears(plan: Plan, now: number): boolean {
  switch (plan.blocked) {
    case "locked":
    case "forbidden":
    case "gone":
      // Retry the same IDs once a newer catalog grants edit rights again.
      return plan.writable && plan.stamp !== plan.blockedCatalog;
    case "clock":
      return !!plan.sendable[0] && now < uuidTime(plan.sendable[0].operationId);
    default:
      return false;
  }
}

function* unblock(tx: WriteTransaction, pageId: string, plan: Plan, now: number, newId: () => string, policy: DraftPolicy): Task<boolean> {
  if (!clears(plan, now)) return false;
  if (plan.blocked === "clock") yield* renumberAfterClockChange(tx, pageId, plan, now, newId);
  yield* setBlock(tx, pageId, plan, null, null, policy);
  return true;
}

/** The Document update route of the mobile API, with its receipt checks. */
export function documentUpdateWire(connection: Pick<ConnectionClient, "pinAccount">, identity: AccountIdentity): DocumentUpdateWire {
  return {
    async send(id, incarnation, updates, beforeSend) {
      const account = await connection.pinAccount(identity);
      const response = await account.request(`${mobileApiPrefix}/documents/updates`, { method: "POST", body: { id, incarnation, updates }, beforeSend });
      const data = mobileDocumentUpdatesResultSchema.parse(response.notModified ? null : response.data);
      if (data.incarnation !== incarnation || data.outcomes.length !== updates.length || data.outcomes.some(({ id }, index) => id !== updates[index]?.id)) {
        throw new Error("Invalid Document receipt.");
      }
    },
    async snapshot(id, incarnation) {
      const account = await connection.pinAccount(identity);
      const response = await account.request(`${mobileApiPrefix}/documents/snapshot?${new URLSearchParams({ id, incarnation })}`);
      const snapshot = mobileDocumentSnapshotSchema.parse(response.notModified ? null : response.data);
      if (snapshot.id !== id || snapshot.incarnation !== incarnation) throw new Error("Invalid Document snapshot.");
      return { update: decode(snapshot.update), stateVector: decode(snapshot.stateVector) };
    },
  };
}

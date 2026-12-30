import { confirmsPersonalOrigin, documentDeadlineGuard, documentEditHolds, documentEditsHeld, fenceRefusedDocument, supportsDocumentHolds, visibleDocumentEdits } from "../../policy/document-access";
import { applyUpdate, createID, decodeUpdate, diffUpdate, Doc, encodeStateVector, isDeleted, mergeUpdates, type Transaction } from "yjs";
import { mobileApiPrefix, type ConnectionClient, type RequestOptions } from "../../connection/client";
import { ConnectionError, isTerminal } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { readableDocument } from "../../downloads/store";
import { MOBILE_DOCUMENT_VECTOR_LIMIT as VECTOR_LIMIT, mobileDocumentSnapshotSchema, mobileDocumentUpdatesResultSchema } from "../../reuse/contracts";
import { DOCUMENT_FIELD, DOCUMENT_REPAIR_ORIGIN, writtenBy, type Written } from "../../reuse/document";
import { appendDocumentUpdate, renumberLocalDocumentUpdate, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { base64url, finishFilePurges, purgeHeldDocumentCaches, readCatalogState, readFrames } from "../../sync/catalog";
import { recoveryLocked } from "../../sync/outbox";
import {
  endDocumentBody,
  knownServerState,
  moveTypedToRecovery,
  reconcileDocumentRows,
  reconcilingRecovers,
  recoverUnplaceableRows,
  renumberDraftText,
  serverStateFirst,
  storedBeyond,
} from "./access";
import {
  acknowledgeDocumentEdits,
  appendDocumentEdit,
  deleteOrphanedEdits,
  markDispatched,
  mergeUndispatched,
  orphanedEdits,
  prependDocumentEdit,
  readHeadBlock,
  readPendingRows,
  readRecords,
  renumberDocumentEdit,
  setHeadBlock,
  UPDATE_LIMIT,
  type Block,
  type JournalEntry,
  type PendingRow,
} from "./journal";
import { recoverPlaceless, storedServerState } from "./bodies";
import { adds, covers, mayMove, openInOrder, openTracked, pending, readStoredRows, serverSnapshot } from "./moves";
import { readPageAccess } from "./pageAccess";
import { emptyRecord, recordOf, recordsAfterNaming } from "./record";
import { namingGuard, planNames, type BatchRow, type NamingPlan } from "./strict";

/** Server limits: 16 updates and 256 KiB of decoded updates per request. */
const ROWS_PER_REQUEST = 16;
const BATCH_LIMIT = 256 * 1024;
/** After timeouts a page's byte cap halves down to this. Rows merged from then on stay under the cap. */
const SLOW_FLOOR = 16 * 1024;
/** The server charges one write unit per started 512 KiB of Document and update bytes, at most 32, and allows 32 a minute per session. */
const UNIT_BYTES = 512 * 1024;
const MAX_UNITS = 32;
const UNITS_PER_MINUTE = 24;
/** The snapshot and updates routes share 30 requests a minute per device session. */
export const DOCUMENT_REQUESTS_PER_MINUTE = 30;
/**
 * The sender makes a request only while fewer than 20 were made in the last minute by anyone but the editing session,
 * and fewer than 30 in all. The editing session makes at most 10 a minute itself (`SESSION_REQUESTS`), so its change
 * probes (one every 10 seconds) and the snapshots they call for never take the sender's 20.
 */
export const SENDER_REQUESTS_PER_MINUTE = 20;
/** The source the editing session records its requests under in the `DocumentRequestBudget`. */
export const SESSION_REQUESTS = "session";
const MINUTE = 60_000;
const EDIT_DELAY = 2_000;
const OLDEST_DELAY = 10_000;
const CHECKPOINT_DELAY = 5_000;
const DEPENDENCY_ATTEMPTS = 3;
/**
 * The limits of strict sends, which the README states under "Strict updates" ("What goes strict" and "Fallbacks"):
 * the refusal in a row that falls back, the write units the rounds' strict requests may take (half the sender's 24),
 * and the rows of a strict request (room for the round's repair row and naming row within the server's 16).
 */
const STRICT_REFUSALS = 3;
const STRICT_UNITS = 12;
const STRICT_ROWS = ROWS_PER_REQUEST - 2;
/** A row refused for clock skew is sent again after 30 seconds, doubling up to 5 minutes. */
const CLOCK_DELAY = 30_000;
const CLOCK_MAX = 5 * MINUTE;
/** A wall clock that moved by more than this against the monotonic clock was changed. */
const CLOCK_CHANGE = 2_000;

/** Milliseconds from a clock that never moves back, for waits, schedules and budgets. */
export const monotonic = () => performance.now();

/** `strict`: the server refuses the batch if it would hide content it does not name (the server's README, "Strict updates"). */
export type SendUpdates = (
  id: string,
  generation: string,
  updates: readonly { id: string; update: string }[],
  beforeSend: NonNullable<RequestOptions["beforeSend"]>,
  strict?: boolean,
) => Promise<void>;
export type DocumentSnapshot = { update: Uint8Array; stateVector: Uint8Array };
export type DocumentUpdateWire = {
  /** Resolves only when the server applied or replayed every update of the request. */
  send: SendUpdates;
  /**
   * The server's full state, used to check expired rows and to repair missing dependencies; with `stateVector`, what it
   * holds beyond that (its delete set stays whole), as the read before a send asks. `moves`: it is that read, without
   * which the edits leave too.
   */
  snapshot?: (
    id: string, generation: string, stateVector?: Uint8Array, beforeSend?: NonNullable<RequestOptions["beforeSend"]>, moves?: true,
  ) => Promise<DocumentSnapshot>;
};
export type SendContext = {
  wire: DocumentUpdateWire;
  online: () => boolean;
  /** Asks the catalog to refresh, after the server reports a missing page or a new restore generation. */
  refresh?: () => Promise<unknown>;
  /** Replaces `online` for the send that runs when the app moves to the background. */
  backgroundOnline?: () => boolean;
  /** Whether the server's discovery, as last read, advertises strict Document updates. */
  strict?: () => boolean;
  /** Reads the server's discovery again, after it refused a strict request's field as `invalid_input`. */
  refreshDiscovery?: () => Promise<unknown>;
};
/**
 * Supplied by the editing session: the server state its document holds that `server` lacks (remote items only),
 * as one Yjs update, or nothing. The sender journals it as a row ahead of the pending rows.
 */
export type DependencyRepair = (pageId: string, server: DocumentSnapshot) => Promise<Uint8Array | undefined> | Uint8Array | undefined;
/**
 * Supplied by the editing session while it has the page open: before the page's rows leave, it reads the server's
 * state with `read` when its document holds a move or typing another replica may have written into or moved away (the
 * README, "Edits that move text"), stores it, repairs against it and resolves once the repair's row is journaled.
 * `read` rejects when the request budget makes the page wait; the hook lets that and transport errors through.
 */
export type MoveRepair = (
  pageId: string,
  read: (generation: string, stateVector?: Uint8Array) => Promise<DocumentSnapshot>,
  options?: MoveRepairOptions,
) => Promise<DocumentSnapshot | void>;
/**
 * The repair of the page's moves could not be written, so the page's rows wait: sent without it, a join or a split takes
 * what another device wrote into its text from everyone, and no later read brings it back (the README, "Storing a read",
 * step 5). `cause`: the failed write, or the failure of the read that would have made the repair again.
 */
export class RepairUnstored extends Error {
  constructor(cause?: unknown) {
    super("The repair of the page's moves is not stored.", { cause });
    this.name = "RepairUnstored";
  }
}

/**
 * `strict`: the page's next request is strict, so the read is only for an own move of text the server holds
 * (`MoveTracker.heldMoveUnsettled`): strict mode refuses the rest. `full`: a strict send was refused; the server's full
 * state is read whatever the moves, stored and repaired against, and returned. `behind`: the request is not strict and a
 * newer body of the page waits (`newerBodyWaits`): the read is made whatever the rows hold.
 */
export type MoveRepairOptions = { strict?: boolean; full?: boolean; behind?: boolean };

/** Why a batch went without `strict` (`DocumentSender.strictCounts`). */
export type StrictFallback = "refusals" | "units" | "unaccounted" | "guard" | "size" | "read" | "invalid";
/** What the sender did with strict sends since it started, for tests and measurements. */
export type StrictCounts = {
  /** Strict requests sent. */
  strict: number;
  /** `409 document_update_hides_content` answers. */
  refusals: number;
  /** Reads, repairs and naming plans after a refusal. */
  rounds: number;
  /** Rounds that journaled a naming row, and rounds that moved typing to the recovery text. */
  named: number;
  recovered: number;
  /** Strict requests the server refused as `invalid_input`: strict mode ended until the sender is attached again. */
  discovery: number;
  /** Batches sent without `strict`, by reason. */
  fallbacks: Record<StrictFallback, number>;
};
const noCounts = (): StrictCounts => ({
  strict: 0,
  refusals: 0,
  rounds: 0,
  named: 0,
  recovered: 0,
  discovery: 0,
  fallbacks: { refusals: 0, units: 0, unaccounted: 0, guard: 0, size: 0, read: 0, invalid: 0 },
});

/** A page created on this iPad keeps its refusal in `document_drafts`; `DocumentDrafts` supplies these rules. */
export type DraftState = { session: string; generation: string; writable: boolean; blocked: Block | null; blockedCatalog: string | null };
export type DraftPolicy = {
  /** Undefined when the page has no unretired draft. */
  read(tx: ReadTransaction, pageId: string): Task<DraftState | undefined>;
  block(tx: WriteTransaction, pageId: string, draft: DraftState, block: Block | null, catalog: string | null): Task<void>;
  /** Called before a request with these rows is handed on: from then on they keep their IDs and bytes. */
  leaving?(pageId: string, operationIds: readonly string[]): void;
};

/**
 * The 30 requests a minute that the Document snapshot and updates routes share per device session, recorded as each
 * request leaves. The sender records its updates and snapshots and waits for its share of the minute. The download wire
 * records the snapshots of open pages and waits only for the server's 429; what it reads in bulk, and its change
 * probes, have allowances of their own. The editing session records its requests under `SESSION_REQUESTS`, its change
 * probes too, and waits while its share is full; they do not count against the sender's share.
 */
export class DocumentRequestBudget {
  private made: { at: number; source?: string }[] = [];

  constructor(
    private clock: () => number = monotonic,
    readonly limit = DOCUMENT_REQUESTS_PER_MINUTE,
  ) {}

  /**
   * The monotonic time from which one more request keeps the last minute within `share` requests; 0 if it does now.
   * Requests recorded under `except` are not counted.
   */
  next(share = this.limit, except?: string): number {
    const now = this.clock();
    this.made = this.made.filter(({ at }) => at > now - MINUTE);
    const counted = except === undefined ? this.made : this.made.filter(({ source }) => source !== except);
    const allowed = Math.max(1, Math.min(share, this.limit));
    return counted.length < allowed ? 0 : counted[counted.length - allowed]!.at + MINUTE;
  }

  /** Records one request as it leaves, under `source` if given. */
  take(source?: string) {
    this.made.push({ at: this.clock(), source });
  }
}

type Timers = { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
type Mode = "now" | "scheduled";
/** `failed`: the page's own request failed in transport (5xx, timeout, lost reply). `stop`: the pass ends. */
type Outcome = "again" | "done" | "failed" | "stop";
type Prepared = { wait: number } | { plan: Plan; rows: PendingRow[]; units: number; strict: boolean };

type Plan = {
  currentAccess?: () => boolean;
  draft?: DraftState;
  session: string;
  generation: string;
  stamp: string;
  writable: boolean;
  blocked: Block | null;
  blockedCatalog: string | null;
  /** A row that is read through its database alone, which doesn't say whether it is locked (`PageAccess.listed`). */
  unlisted: boolean;
  /** The page's unacknowledged local rows from the head, while their session and generation match the catalog. */
  sendable: PendingRow[];
  size: number;
};

type PlanAccess = Pick<Plan, "session" | "generation" | "stamp" | "currentAccess">;

type PageState = {
  /** Rows per request after `413 payload_too_large`; stays until Retry, Discard or nothing is left to send. */
  split: number;
  /** Rows and bytes per request after timeouts; they stay until Retry, Discard or nothing is left to send. */
  slowRows: number;
  slowBytes: number;
  isolate: number;
  renumbered: Set<string>;
  dependencies: number;
  /** The catalog session and restore generation whose requests `dependencies`, `hidden` and `hiddenUnits` count. */
  counted?: string;
  generation: number;
  /** Transient failures in a row; the next attempt waits 0, 2, 4 … 60 seconds. */
  soft: number;
  softUntil: number;
  hardUntil: number;
  /** Clock refusals since the page last went through, the next retry, and the wall clock's offset at the refusal. */
  clock: number;
  clockUntil: number;
  clockOffset: number;
  /** When the write units and the account's requests allow the page's next request; it never comes sooner. */
  budgetUntil: number;
  due: number;
  firstEdit?: number;
  /** Counts `edited` calls, so a pass clears the schedule only when no edit arrived while it ran. */
  edits: number;
  replans: number;
  /** The head row whose `gone` block a newer catalog cleared. A second `404` for it keeps the block until Retry. */
  goneRetried?: string;
  /** `423 locked` for a row whose lock the iPad isn't told of: its rows go again from then on, or when it is opened. */
  lockedUntil?: number;
  /** Strict requests refused for hidden content in a row, and the write units they took. */
  hidden: number;
  hiddenUnits: number;
  /** The rows of the last refused strict request, while a round for it is to come or under way. */
  refused?: string[];
  /** The round waits for the request budget, or its read failed: it runs before the page's next request. */
  roundDue: boolean;
  /** The last row a round planned for: the next strict request carries every row through it, or the batch falls back. */
  through?: string;
  /** Rows through this one go without `strict`: a fallback, or the plain retry after `invalid_document_update`. */
  plainThrough?: string;
  /**
   * A strict request went plain without a round's read (`invalid_input`, `invalid_document_update`, or a fallback for
   * `units`): the plain read rule runs before the rows go, as it would have before a plain request.
   */
  plainRead?: boolean;
};

class ContextChanged extends Error {
  constructor() {
    super("The document sync context changed.");
  }
}

/** The request budget holds a read before a send: the page comes back when it allows one. */
class SnapshotWait extends Error {
  constructor() {
    super("The snapshot waits for the request budget.");
  }
}

/** Tables whose commits can change whether a prepared request may still be dispatched. */
const authority = new Set([
  documentEditHolds,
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

/**
 * What the sender does with each refusal of the update route.
 *
 * - `stop`: the pass ends and the rows stay; the account flow handles the session.
 * - `gone`, `locked`, `forbidden`: block until a newer catalog grants edit rights again (see `clears`). A `locked` row
 *   that the catalog doesn't list is tried again after `LOCK_RETRY`, and when it is opened (`opened`).
 * - `rejected`, `too-large`: the content is refused; block until Retry or Discard.
 * - `unsupported`: the page is no longer a Document. Access ends for editor rows; a draft blocks as `rejected`.
 * - `generation`: wait 5 seconds, doubling, and refresh the catalog; the rows wait for the restore step.
 * - `invalid`, `id-reused`, `clock`: resend the rows one at a time from the head, then act on the one refused row.
 * - `hidden`: a strict request would hide content; read, repair, name what the iPad accounts for and send again (see
 *   `hides`), or fall back to a plain send.
 * - `expired`, `dependencies`: compare with a snapshot (see `expired` and `dependencies`).
 * - `split`: halve the rows per request; one row that is still too large blocks as `too-large`.
 * - `smaller`: halve the rows per request; one row is retried with backoff and never blocks.
 * - `throttled`, `checkpoint`: wait for every page and end the pass.
 * - `unreachable`: the connection is down for every page; end the pass.
 * - `slow`: a timeout; the page's next request carries half the rows and bytes, after a backoff.
 * - `transient`: retry the same IDs and bytes with backoff.
 */
type Action =
  | "stop"
  | "gone"
  | "locked"
  | "forbidden"
  | "rejected"
  | "unsupported"
  | "too-large"
  | "generation"
  | "invalid"
  | "id-reused"
  | "clock"
  | "expired"
  | "dependencies"
  | "hidden"
  | "split"
  | "smaller"
  | "throttled"
  | "checkpoint"
  | "unreachable"
  | "slow"
  | "transient";

/**
 * Answers that refuse nothing the rows hold: the end of the pass, a wait (`429`, the checkpoint's `503`, clock skew), a
 * timeout, an unreachable server, a `5xx` or another transport error, and a `413` without the server's code. They leave
 * an editor page's count of refusals for missing dependencies as it is, so such answers between the refusals cannot
 * keep a page from its third.
 */
const KEEPS_DEPENDENCY_COUNT = new Set<Action>(["stop", "throttled", "checkpoint", "clock", "unreachable", "slow", "transient", "smaller"]);

/**
 * The server's table of refusals ("Refusals and limits" in apps/server/src/mobile/documents/README.md), in its order,
 * keyed by HTTP status and error code. Only these responses can block a page.
 */
export const UPDATE_REFUSALS: Readonly<Record<string, Action>> = {
  "401 session_revoked": "stop",
  "404 not_found": "gone",
  "423 locked": "locked",
  "409 unsupported_page_type": "unsupported",
  "409 mobile_generation_changed": "generation",
  "400 invalid_input": "rejected",
  "400 invalid_document_update": "invalid",
  "409 document_dependencies_missing": "dependencies",
  "409 document_update_hides_content": "hidden",
  "409 document_update_id_reused": "id-reused",
  "409 document_update_expired": "expired",
  "409 document_clock_skew": "clock",
  "413 payload_too_large": "split",
  "413 document_too_large": "too-large",
  "429 too_many_requests": "throttled",
  "503 catalog_checkpoint_unavailable": "checkpoint",
};

const STOP_CODES = new Set(["cancelled", "signed_out", "upgrade_required", "server_identity_changed", "credential_rejected", "unauthorized", "outside_issuer"]);

/** Classifies a failed request: the server's table first, then the connection layer's codes. */
export function classifyRefusal(error: ConnectionError): Action {
  const { status, serverCode } = error.details;
  const listed = UPDATE_REFUSALS[`${status} ${serverCode ?? error.code}`];
  if (listed) return listed;
  // Not in the route's table.
  if (isTerminal(error) || status === 401 || STOP_CODES.has(error.code)) return "stop";
  if (status === 429 || error.code === "throttled") return "throttled";
  // A 403, or a lock the connection layer reports without the server's code: edit rights, as the drafts always had.
  if (error.code === "forbidden" || error.code === "locked") return error.code;
  if (error.code === "offline" || error.code === "tls") return "unreachable";
  if (error.code === "timeout") return "slow";
  // A 413 without the server's code, from a proxy for example.
  if (status === 413) return "smaller";
  return "transient";
}

/** Whether a read that failed this way can succeed later: rows that need it wait for it. `stop` ends the pass itself. */
function readsLater(error: unknown): boolean {
  if (!(error instanceof ConnectionError)) return false;
  return ["throttled", "unreachable", "slow", "transient"].includes(classifyRefusal(error));
}

/**
 * The iPad knows of a newer version of the page than the one it stored: its download is on the way, or the write that
 * was to store it with the repair it calls for failed, or the app ended in it. Stored knowledge (`wanted_version`), so it
 * outlasts the session and the app. Until that body is stored, the page's own rows can only be told from what another
 * device deleted or joined away by reading the server.
 */
function* newerBodyWaits(tx: ReadTransaction, pageId: string): Task<boolean> {
  const found = yield* tx.all("SELECT 1 FROM download_pages WHERE page_id = ? AND version IS NOT NULL AND wanted_version IS NOT NULL AND wanted_version <> version", [
    pageId,
  ]);
  return found.length > 0;
}

/** Milliseconds encoded in a UUIDv7. */
export function uuidTime(id: string): number {
  return Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16);
}

function decode(value: string) {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

/** A row that its catalog doesn't list: nobody tells the iPad when its lock goes, so the sender tries after this long. */
const LOCK_RETRY = 10 * MINUTE;

/** Edit rights without a lock on an ordinary Document page or row body. */
function* writableDocument(tx: ReadTransaction, pageId: string): Task<boolean> {
  const access = yield* readPageAccess(tx, pageId);
  return !!access?.document && access.writable;
}

/** An ordinary Document page or row body the catalog lets this account read. */
function* readableDocumentPage(tx: ReadTransaction, pageId: string): Task<boolean> {
  return !!(yield* readPageAccess(tx, pageId))?.document;
}

function* readPlan(tx: ReadTransaction, pageId: string, policy: DraftPolicy): Task<Plan | undefined> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, pageId))) return;
  const { session } = catalog;
  const generation = catalog.watermark.incarnation;
  const draft = yield* policy.read(tx, pageId);
  const head = draft ? draft : yield* readHeadBlock(tx, pageId);
  const access = draft ? undefined : yield* readPageAccess(tx, pageId);
  const writable = draft ? draft.writable : !!access?.document && access.writable;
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
    unlisted: access?.listed === false,
    sendable,
    size: measured?.size ?? 0,
  };
}

/** The catalog session and generation, the page's edit rights and its block, without its rows. */
function* readAuthority(tx: ReadTransaction, pageId: string, policy: DraftPolicy) {
  const catalog = yield* readCatalogState(tx);
  if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, pageId))) return;
  const draft = yield* policy.read(tx, pageId);
  return {
    session: catalog.session,
    generation: catalog.watermark.incarnation,
    writable: draft ? draft.writable : yield* writableDocument(tx, pageId),
    blocked: draft ? draft.blocked : (yield* readHeadBlock(tx, pageId)).blocked,
  };
}

const sameContext = (current: Plan | undefined, plan: PlanAccess): current is Plan =>
  plan.currentAccess?.() !== false && !!current && current.session === plan.session && current.generation === plan.generation;

/** A stored `clock` only tells the reader why the page waits; the sender keeps sending it. */
const isBlocked = (plan: Plan) => plan.blocked !== null && plan.blocked !== "clock";

/** Sends the account's unacknowledged local Document rows, drafts and editor rows alike, each exactly once. */
export class DocumentSender {
  /** The account's share of the Document routes' requests, which the editing session draws from too. */
  readonly requests: DocumentRequestBudget;
  private pages = new Map<string, PageState>();
  private spent: { at: number; units: number }[] = [];
  private waitUntil = 0;
  private running?: Promise<void>;
  private again?: { context: SendContext; mode: Mode };
  private attached?: { context: SendContext; timers: Timers };
  private timer?: { handle: unknown; at: number };
  private repairs = new Map<string, DependencyRepair>();
  private moveRepairs = new Map<string, { repair: MoveRepair; unstored: () => boolean }>();
  /** Set when attached: the first scheduled pass looks for rows that an earlier launch left. */
  private discover = false;
  /** The page that made the last request. The next pass starts after it. */
  private last?: string;
  /** Pages the server refused as no Document (`409 unsupported_page_type`), with the catalog they were refused in. */
  private unsupported = new Map<string, string>();
  /** The server refused a strict request's field as `invalid_input`: no strict request until the sender is attached again. */
  private strictOff = false;
  private counts = noCounts();

  constructor(
    private replica: Replica,
    private options: {
      available: () => boolean;
      supported: () => boolean;
      newId: () => string;
      policy: DraftPolicy;
      /** Wall-clock time, compared with the time in a row's UUIDv7 after a clock refusal. */
      now?: () => number;
      /** A clock that never moves back, for waits, schedules and budgets. */
      monotonic?: () => number;
      unitsPerMinute?: number;
      requests?: DocumentRequestBudget;
    },
  ) {
    this.requests = options.requests ?? new DocumentRequestBudget(options.monotonic);
  }

  private wall() {
    return (this.options.now ?? Date.now)();
  }

  /** The sender's monotonic clock, which its sessions share (`MOVE_READ_FRESH_MS`). */
  mono() {
    return (this.options.monotonic ?? monotonic)();
  }

  private state(id: string): PageState {
    let state = this.pages.get(id);
    if (!state) {
      state = {
        split: ROWS_PER_REQUEST,
        slowRows: ROWS_PER_REQUEST,
        slowBytes: BATCH_LIMIT,
        isolate: 0,
        renumbered: new Set(),
        dependencies: 0,
        generation: 0,
        soft: 0,
        softUntil: 0,
        hardUntil: 0,
        clock: 0,
        clockUntil: 0,
        clockOffset: 0,
        budgetUntil: 0,
        due: Infinity,
        edits: 0,
        replans: 0,
        hidden: 0,
        hiddenUnits: 0,
        roundDue: false,
      };
      this.pages.set(id, state);
    }
    return state;
  }

  /** Enables scheduled sends with this context, starting with a pass for rows an earlier launch left. */
  attach(context: SendContext, timers: Timers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as never) }) {
    this.attached = { context, timers };
    const stop = this.replica.subscribe(({ changes }) => {
      if (!changes.some(({ table }) => table === documentEditHolds)) return;
      this.discover = true;
      this.arm();
    });
    this.discover = true;
    this.strictOff = false;
    this.arm();
    return () => {
      stop();
      if (this.attached?.context !== context) return;
      if (this.timer) timers.clearTimeout(this.timer.handle);
      this.timer = undefined;
      this.attached = undefined;
    };
  }

  /**
   * The catalog (its watermark, as JSON) in which the server refused the page's editor rows as no Document, if it did
   * since this sender started. While the catalog is still that one, the page must not take edits.
   */
  unsupportedIn(pageId: string): string | undefined {
    return this.unsupported.get(pageId);
  }

  /** What the sender did with strict sends since it started: a copy. */
  strictCounts(): StrictCounts {
    return { ...this.counts, fallbacks: { ...this.counts.fallbacks } };
  }

  /** The session supplies the server state that the server lost, for `document_dependencies_missing`. */
  setRepair(pageId: string, repair: DependencyRepair | undefined) {
    if (repair) this.repairs.set(pageId, repair);
    else this.repairs.delete(pageId);
  }

  /**
   * The open session does the repair before a send to its page (`MoveRepair`); without one, the sender does. `unstored`:
   * a repair the session made waits for its write, or that write failed. No row of the page leaves meanwhile.
   */
  setMoveRepair(pageId: string, repair: MoveRepair | undefined, unstored: () => boolean = () => false) {
    if (repair) this.moveRepairs.set(pageId, { repair, unstored });
    else this.moveRepairs.delete(pageId);
  }

  /** Schedules a send 2 seconds after the last edit or 10 seconds after the oldest unsent edit, whichever comes first. */
  edited(pageIds: readonly string[]) {
    const now = this.mono();
    for (const id of pageIds) {
      const state = this.state(id);
      state.firstEdit ??= now;
      state.edits++;
      state.due = Math.min(now + EDIT_DELAY, state.firstEdit + OLDEST_DELAY);
    }
    this.arm();
  }

  /** Forgets retries, waits and halving for a page, after Retry or Discard. */
  reset(id: string) {
    this.pages.delete(id);
  }

  /**
   * Ends the transient backoffs and clock waits of every page, when the app returns to the foreground or the
   * connection returns. `Retry-After`, the checkpoint delay and the waits after a restore generation or missing
   * dependencies stay.
   */
  resume() {
    const now = this.mono();
    for (const state of this.pages.values()) {
      if (state.softUntil > now || state.clockUntil > now) state.due = Math.min(state.due, now);
      state.softUntil = 0;
      state.clockUntil = 0;
    }
    this.arm();
  }

  /**
   * Ends one page's transient backoff: what it waited for, a repair its session could not store (`RepairUnstored`), can
   * be made now that the session closed, was retried or stored a read.
   */
  resumePage(id: string) {
    const state = this.pages.get(id);
    const now = this.mono();
    if (!state || state.softUntil <= now) return;
    state.softUntil = 0;
    state.due = Math.min(state.due, now);
    this.arm();
  }

  /** Somebody opened the page: what was refused because it was locked is tried again now, if only the server knows of the lock. */
  opened(id: string) {
    const state = this.pages.get(id);
    if (state?.lockedUntil === undefined) return;
    state.lockedUntil = undefined;
    state.due = state.budgetUntil = this.mono();
    this.arm();
  }

  /** Clears a page's block and waits; its rows are sent again under the same IDs. */
  async retry(id: string) {
    const { policy, available } = this.options;
    await this.replica.write(function* (tx) {
      const plan = yield* readPlan(tx, id, policy);
      if (!plan?.blocked) return;
      guardCommit(tx, () => {
        if (!available()) throw new ConnectionError("cancelled");
      });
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
    const now = this.mono();
    let at = this.discover ? now : Infinity;
    for (const state of this.pages.values()) {
      if (state.due < Infinity) at = Math.min(at, this.earliest(state, now));
    }
    if (at < Infinity) at = Math.max(at, this.waitUntil);
    if (this.timer && this.timer.at <= at) return;
    if (this.timer) attached.timers.clearTimeout(this.timer.handle);
    this.timer = undefined;
    if (at === Infinity || this.running || (at <= now && !this.ready(attached.context))) return;
    const handle = attached.timers.setTimeout(() => {
      this.timer = undefined;
      void this.flush(attached.context, "scheduled").catch(() => undefined);
    }, Math.max(0, at - now));
    this.timer = { handle, at };
  }

  /**
   * When a pass can next send the page: its schedule, held back by every wait the pass would skip it for. An edit
   * moves the schedule to 2 seconds later, but never into a wait, so that no pass starts that can only skip the page.
   */
  private earliest(state: PageState, now: number) {
    return Math.max(state.due, state.softUntil, state.hardUntil, state.budgetUntil, this.clockWaiting(state, now) ? state.clockUntil : 0);
  }

  private ready(context: SendContext) {
    try {
      return this.options.supported() && context.online() && this.options.available() && this.mono() >= this.waitUntil;
    } catch {
      // A capability or connection check that fails counts as not ready, so that `attach`, `edited` and `resume`, which
      // run after a save or a journal write commits, never throw. The next trigger checks again.
      return false;
    }
  }

  /** Whether a clock refusal still holds the page: its wait has not passed and the wall clock has not been changed. */
  private clockWaiting(state: PageState, now: number) {
    return state.clockUntil > now && Math.abs(this.wall() - now - state.clockOffset) < CLOCK_CHANGE;
  }

  private async pass(context: SendContext, mode: Mode) {
    if (!this.ready(context)) return;
    // One read lists the pages in order of their oldest row, and a row without a page when journal rows lost their
    // update to a purge elsewhere.
    // The edits each page had before the read. A page the read finds without rows, and with no edit since, has nothing
    // left to send: its rows were sent, discarded or became recovery text. A journal write that commits after the read
    // counts as an edit, so its page keeps the schedule `edited` gave it.
    const edits = new Map([...this.pages].map(([id, state]) => [id, state.edits]));
    const pages = await this.replica.readSnapshot(function* (tx) {
      const visible = (yield* supportsDocumentHolds(tx)) ? visibleDocumentEdits("document_updates.page_id") : "1";
      return yield* tx.all<{ page_id: string | null }>(
      `SELECT page_id FROM (
         SELECT page_id, min(sequence) AS first FROM document_updates WHERE origin = 'local' AND acknowledged = 0 AND ${visible} GROUP BY page_id
         UNION ALL SELECT NULL, -1 WHERE EXISTS (${orphanedEdits})
       ) ORDER BY first`,
      );
    });
    this.discover = false;
    if (pages[0]?.page_id === null) {
      await this.replica.write(function* (tx) {
        yield* deleteOrphanedEdits(tx);
      });
    }
    const ids = pages.flatMap(({ page_id }) => (page_id === null ? [] : [page_id]));
    const pending = new Set(ids);
    for (const [id, state] of this.pages) {
      if (!pending.has(id) && (state.due === Infinity || edits.get(id) === state.edits)) this.pages.delete(id);
    }
    // Start after the page that made the last request, so that a page whose failure ends passes is never always first.
    const after = this.last === undefined ? -1 : ids.indexOf(this.last);
    const order = after < 0 ? ids : [...ids.slice(after + 1), ...ids.slice(0, after + 1)];
    let failures = 0;
    for (const id of order) {
      if (!this.ready(context)) return;
      const known = this.pages.has(id);
      const state = this.state(id);
      const now = this.mono();
      // Rows without a schedule, left by an earlier launch or written elsewhere, are due at once.
      if (!known) state.due = now;
      if (state.hardUntil > now || state.softUntil > now || state.budgetUntil > now || this.clockWaiting(state, now)) continue;
      if (mode === "scheduled" && state.due > now) continue;
      state.replans = 0;
      let outcome: Outcome;
      try {
        outcome = await this.sendPage(id, state, context);
      } catch (error) {
        outcome = this.thrown(state, error);
      }
      if (outcome === "stop") return;
      // A failure that belongs to one page lets the pass go on. Two pages in a row that fail in transport show that
      // the server or the link is down for every page.
      failures = outcome === "failed" ? failures + 1 : 0;
      if (failures >= 2) return;
    }
  }

  /**
   * An error from outside the update request: the page's rows or context changed while a refusal was handled, the
   * snapshot route failed, or the replica did.
   */
  private thrown(state: PageState, error: unknown): Outcome {
    // A Discard or a catalog change under the refusal: the next pass reads the page again. Nothing failed.
    if (error instanceof ContextChanged) return "done";
    if (error instanceof RepairUnstored) {
      if (error.cause instanceof ConnectionError) return this.thrown(state, error.cause);
      // The page's own, not the server's or the link's: the pass goes on.
      this.backoff(state);
      return "done";
    }
    if (error instanceof ConnectionError) {
      const action = classifyRefusal(error);
      if (action === "stop") return "stop";
      if (action === "throttled") {
        // The snapshot route shares the session's request limit with the update route: every page waits.
        this.waitUntil = this.mono() + (error.details.retryAfterMs ?? MINUTE);
        state.due = this.waitUntil;
        return "stop";
      }
      if (action === "unreachable") {
        this.backoff(state);
        return "stop";
      }
    }
    // Any other snapshot or replica failure leaves every row as it was.
    this.backoff(state);
    return "failed";
  }

  private backoff(state: PageState) {
    state.soft++;
    // The first retry may follow at once, as for a lost reply; then 2, 4 … 60 seconds.
    state.softUntil = this.mono() + (state.soft === 1 ? 0 : Math.min(MINUTE, 2_000 * 2 ** (state.soft - 2)));
    state.due = state.softUntil;
  }

  /** The monotonic time from which a request of `units` write units fits the minute's units, or 0. */
  private unitWait(units: number): number {
    const now = this.mono();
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
    let changed = false;
    const stop = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => table === documentEditHolds && (key === undefined || key === id))) changed = true;
    });
    try {
      return await this.sendCurrentPage(id, state, context, () => !changed);
    } finally {
      stop();
    }
  }

  /**
   * Whether the policy lets anything of the page leave now. At launch and after the connection changed it does not until
   * the account's next sync has read the policy again, which flushes the sender when it is done: the rows wait for that.
   * Trying a read meanwhile would never let it leave, and would use up the requests the page needs then.
   */
  private sendable(id: string): Promise<boolean> {
    const replica = this.replica;
    return replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      return !catalog || (yield* documentDeadlineGuard(tx, replica, id, catalog.session))();
    });
  }

  private async sendCurrentPage(id: string, state: PageState, context: SendContext, currentAccess: () => boolean): Promise<Outcome> {
    const settled = (edits: number) => {
      if (state.edits !== edits) return;
      state.firstEdit = undefined;
      state.due = Infinity;
    };
    const { edits } = state;
    if (!(await this.sendable(id))) {
      settled(edits);
      return "done";
    }
    const reconciled = await this.reconcile(id, state, context, currentAccess);
    if (reconciled) return reconciled;
    const moved = await this.repairMoves(id, state, context, currentAccess);
    if (moved) return moved;
    for (let round = 0; round < 64; round++) {
      if (!this.ready(context) || !currentAccess()) return "stop";
      if (state.roundDue) {
        // A round after a refusal waited for the request budget, or its read failed.
        const outcome = await this.strictRound(id, state, context, currentAccess);
        if (outcome !== "again") return outcome;
      }
      if (state.plainRead) {
        // The rows were planned for a strict request, whose read rule is narrower: read as before a plain one.
        state.plainRead = false;
        const moved = await this.repairMoves(id, state, context, currentAccess);
        if (moved) return moved;
      }
      const edits = state.edits;
      const prepared = await this.prepare(id, state, context);
      if (!prepared) {
        settled(edits);
        return "done";
      }
      if ("wait" in prepared) {
        state.due = state.budgetUntil = prepared.wait;
        return "done";
      }
      const { plan, rows, units, strict } = prepared;
      plan.currentAccess = currentAccess;
      // A round's rows and its naming row travel in one request, or the batch goes without `strict`.
      if (strict && state.through && !rows.some(({ operationId }) => operationId === state.through) && plan.sendable.some(({ operationId }) => operationId === state.through)) {
        await this.fallBack(id, state, "size", state.through);
        continue;
      }
      const operationIds = rows.map(({ operationId }) => operationId);
      this.last = id;
      this.options.policy.leaving?.(id, operationIds);
      try {
        await context.wire.send(
          id,
          plan.generation,
          rows.map(({ operationId, bytes }) => ({ id: operationId, update: base64url(bytes) })),
          async () => {
            const guard = await this.replica.prepareDispatch(this.dispatchCheck(id, plan, operationIds, context), authority);
            // Charged as the request leaves, after its last check.
            return <T>(start: () => Promise<T>) =>
              guard(() => {
                this.requests.take();
                this.spent.push({ at: this.mono(), units });
                if (strict) this.counts.strict++;
                return start();
              });
          },
          strict,
        );
      } catch (error) {
        if (!currentAccess()) return "done";
        const outcome = await this.refused(id, state, plan, rows, error, context, strict, units);
        if (outcome === "again") continue;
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
      state.clock = 0;
      state.clockUntil = 0;
      state.refused = undefined;
      if (strict || (state.plainThrough && operationIds.includes(state.plainThrough))) {
        state.hidden = 0;
        state.hiddenUnits = 0;
      }
      if (state.through && operationIds.includes(state.through)) state.through = undefined;
      if (state.plainThrough && operationIds.includes(state.plainThrough)) state.plainThrough = undefined;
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
   * Editor rows of an earlier restore generation or catalog session, and the rows of a draft of an earlier catalog
   * session, are neither sent nor merged until this has run.
   * Once what the iPad knows the server holds of the page in the current generation is at hand (`knownServerState`:
   * the downloaded body, with the remote and acknowledged rows when only the session changed), or else a snapshot
   * from the server, `reconcileDocumentRows` decides in one write which rows are sent again under new IDs, which the
   * server already holds and which become recovery text. A stored copy that cannot place every row is replaced by a
   * snapshot first, so that rows become recovery text only when the server's own copy cannot place them. The server
   * keeps receipts per session and restore generation, so none of its receipts can name a row of the earlier ones.
   * A draft of an earlier catalog session in this restore generation is reconciled the same way and joins this session
   * in that write. Returns an outcome when the page must wait.
   */
  private async reconcile(id: string, state: PageState, context: SendContext, currentAccess: () => boolean): Promise<Outcome | undefined> {
    const { policy, newId, available } = this.options;
    const replica = this.replica;
    const found = await this.replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id))) return;
      const target = { session: catalog.session, generation: catalog.watermark.incarnation };
      // A page created on this iPad keeps the drafts' lifecycle while its draft is of this session; a page the catalog
      // no longer shows is the purge's.
      const draft = yield* policy.read(tx, id);
      if (draft?.session === target.session || !(yield* readableDocumentPage(tx, id))) return;
      // A draft of another restore generation is never sent; the catalog's write moves it to this session.
      if (draft && draft.generation !== target.generation) return;
      const rows = yield* readPendingRows(tx, id);
      if (!draft && !rows.some((row) => row.edit && (row.session !== target.session || row.generation !== target.generation))) return;
      const [downloaded] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [id]);
      const stored = downloaded && (yield* knownServerState(tx, id, downloaded.body, target));
      const listed = (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = 'page:' || ?", [id])).length > 0;
      return { target, stamp: JSON.stringify(catalog.watermark), stored, listed, places: !!stored && !(yield* reconcilingRecovers(tx, id, stored, target)) };
    });
    if (!found) return;
    const { target, stored } = found;
    let base = found.places ? stored : undefined;
    if (!base) {
      if (context.wire.snapshot) {
        if (!this.snapshotAllowed(state)) return "done";
        try {
          base = (await this.readSnapshotForPlan(id, { ...target, stamp: found.stamp, currentAccess }, context)).update;
        } catch (error) {
          // As on the update route, a new restore generation or a page the server no longer has refreshes the catalog;
          // the page then backs off (`thrown`) with every row kept. A database row's body is not the catalog's: its
          // database's next source batch says whether the row is gone, so it only backs off.
          const action = error instanceof ConnectionError && classifyRefusal(error);
          if (action === "generation" || (action === "gone" && found.listed)) await context.refresh?.().catch(() => undefined);
          throw error;
        }
      } else if (stored) base = stored;
      else {
        state.due = Infinity;
        return "done";
      }
    }
    const update = base;
    const own = base === stored;
    await this.replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!currentAccess() || !catalog || catalog.reset || catalog.session !== target.session || catalog.watermark.incarnation !== target.generation || (yield* recoveryLocked(tx)) || (yield* documentEditsHeld(tx, id))) {
        throw new ContextChanged();
      }
      const deadline = yield* documentDeadlineGuard(tx, replica, id, catalog.session);
      guardCommit(tx, () => {
        if (!available() || !deadline()) throw new ContextChanged();
      });
      // Within this session and generation the base stays a part of the server's copy, whatever changed since the read.
      yield* reconcileDocumentRows(tx, id, update, target, newId, own);
      // Typing whose place is gone on that base becomes recovery text (the README, "A body stored under unsent rows").
      yield* recoverPlaceless(tx, replica, id, update, newId);
    });
    return undefined;
  }

  /**
   * Before the page's rows leave, once per send: when they hold a move another replica may have written into (a join, a
   * split that moves text) or typing into a text node a browser may merge away, the server's state is read and the
   * moves are repaired against it first (the README, "Edits that move text"). The open session repairs its own document
   * (`MoveRepair`); without one, `repairStored` builds the same document from the replica. A change of context ends the
   * attempt, and the request budget makes the page wait (the outcome returned). A repair that was made and could not be
   * stored keeps the rows until it is (`RepairUnstored`). Any other failure, of the read or the repair, lets the rows go
   * as they are: the update route's answer, a refusal included, decides as it did before.
   *
   * While a newer body of the page waits (`newerBodyWaits`), a request that is not strict reads first whatever its rows
   * hold, and the rows wait for a read that can succeed later: such a server takes typing into a line it no longer shows,
   * and nobody sees that typing again. A strict server refuses it, and the round after that keeps it.
   */
  private async repairMoves(id: string, state: PageState, context: SendContext, currentAccess: () => boolean): Promise<Outcome | undefined> {
    const snapshot = context.wire.snapshot;
    if (!snapshot) return;
    let waiting = false;
    const read = async (generation: string, stateVector?: Uint8Array) => {
      if (!this.snapshotAllowed(state)) {
        waiting = true;
        throw new SnapshotWait();
      }
      const plan = await this.replica.readSnapshot((tx) => readPlan(tx, id, this.options.policy));
      if (!plan || plan.generation !== generation) throw new ContextChanged();
      return this.readSnapshotForPlan(id, { ...plan, currentAccess }, context, { vector: stateVector, moves: true });
    };
    // Before a strict request the read is only for own moves of text the server holds (`MoveRepairOptions`). A row sent
    // before and never acknowledged (a lost reply, a failed request) may be on the server without the tracker knowing:
    // the plain rule reads for it.
    const unconfirmed = async () => (await this.replica.readSnapshot((tx) => readPendingRows(tx, id))).some((row) => row.edit && row.dispatched);
    const strict = !!context.strict?.() && !this.strictOff && !state.plainThrough && !(await unconfirmed());
    const behind = !strict && (await this.replica.readSnapshot((tx) => newerBodyWaits(tx, id)));
    try {
      const session = this.moveRepairs.get(id);
      await (session ? session.repair(id, read, { strict, behind }) : this.repairStored(id, read, currentAccess, { strict, behind }));
    } catch (error) {
      if (waiting) return "done";
      if (error instanceof ContextChanged || error instanceof RepairUnstored) throw error;
      if (error instanceof ConnectionError && classifyRefusal(error) === "stop") throw error;
      if (behind && readsLater(error)) throw new RepairUnstored(error);
    }
    return undefined;
  }

  /**
   * The repair before a send while no session has the page open, on the document a session would build from the
   * replica. When it reads, what the server holds beyond the replica and the repair are stored in one write, as a
   * remote row and an editor row with no typed text, provided the page's rows did not change meanwhile and no session
   * opened the page. A page created on this iPad has no other replica's edits until it is sent, so it is left out. With
   * `behind`, the same write turns typing whose place the server no longer has into recovery text, as the newer body
   * would have (`followBody`). With no stored body, one read of the server's full state stands in for it when a row moves
   * text.
   */
  private async repairStored(
    id: string, read: (generation: string, stateVector?: Uint8Array) => Promise<DocumentSnapshot>, currentAccess: () => boolean, options: MoveRepairOptions = {},
  ) {
    const { policy, newId, available } = this.options;
    const { strict = false, full = false, behind = false } = options;
    const always = full || behind;
    const found = await this.replica.readSnapshot(function* (tx) {
      const plan = yield* readPlan(tx, id, policy);
      if (!plan?.sendable.length || plan.draft || !plan.writable || isBlocked(plan)) return;
      const rows = yield* readStoredRows(tx, id);
      const [downloaded] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [id]);
      // Decided from the rows first: the document is built only when an unsent row may move text or need a read. With no
      // stored body the build itself takes a read, so only a row that moves text is worth one; typing goes without.
      const moves = (only: boolean) => rows.some((row) => row.origin === "local" && !row.acknowledged && !row.server && mayMove(row.bytes, only));
      if (downloaded ? !always && !moves(strict) : !full && !moves(true)) return;
      return { plan, body: downloaded?.body, rows };
    });
    if (!found || this.moveRepairs.has(id)) return;
    const { plan, rows } = found;
    plan.currentAccess = currentAccess;
    // The stored body goes when the page's edits are locked (the README, "Access lost, edits locked"). Unlocked, they are
    // opened on what the server holds now, as a session opens them on the body it downloads again.
    const base = found.body ? undefined : await read(plan.generation);
    const { doc, tracker, known, broken, aside } = openTracked(found.body ?? base?.update, rows);
    try {
      // Rows set aside can be half of a move: nothing is repaired on such a document, as in the session (`torn`).
      if (broken || !known || pending(doc) || aside.length) return;
      if (!always && !(strict ? tracker.heldMoveUnsettled(known) : tracker.unsettled(known))) return;
      const vector = encodeStateVector(doc);
      const snapshot = base ?? (await read(plan.generation, !full && vector.length <= VECTOR_LIMIT ? vector : undefined));
      // Stored as what the document lacks of the reply, whether the server answered with all it holds or the rest.
      const update = diffUpdate(snapshot.update, vector);
      const server = serverSnapshot(update, snapshot.stateVector);
      const store = adds(doc, update);
      // What the server holds now, as the session tells the tracker before it applies a read.
      tracker.serverHolds(server.sv);
      applyUpdate(doc, update);
      if (pending(doc)) return;
      const repaired: Uint8Array[] = [];
      const writes: (Written | undefined)[] = [];
      const updated = (bytes: Uint8Array, origin: unknown) => {
        if (origin === DOCUMENT_REPAIR_ORIGIN) repaired.push(bytes);
      };
      const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
      const told = (transaction: Transaction) => {
        if (transaction.origin === DOCUMENT_REPAIR_ORIGIN) writes.push(writtenBy(fragment, transaction));
      };
      doc.on("afterTransaction", told);
      doc.on("update", updated);
      try {
        // Own copies go only for what this reply says, and not when it shows that the server lost something, as in the session.
        tracker.repair(server, covers(server, known) ? server : null);
      } finally {
        doc.off("afterTransaction", told);
        doc.off("update", updated);
      }
      const repair = repaired.length ? mergeUpdates(repaired) : undefined;
      const record = recordOf(doc, writes, "", "repair");
      const recovers = behind && !(repair && repair.length > UPDATE_LIMIT);
      // Larger than a row: not repaired (the README, "Edits that move text").
      if ((!store && !repair && !recovers) || (repair && repair.length > UPDATE_LIMIT)) return;
      const sequences = rows.map(({ sequence }) => sequence);
      const remote = newId();
      const operationId = newId();
      const sessions = this.moveRepairs;
      const replica = this.replica;
      const written = replica.write(function* (tx) {
        const current = yield* readPlan(tx, id, policy);
        const now = yield* tx.all<{ sequence: number }>("SELECT sequence FROM document_updates WHERE page_id = ? ORDER BY sequence", [id]);
        if (!sameContext(current, plan) || !current.writable || now.length !== sequences.length || now.some(({ sequence }, i) => sequence !== sequences[i])) {
          throw new ContextChanged();
        }
        const deadline = yield* documentDeadlineGuard(tx, replica, id, plan.session);
        guardCommit(tx, () => {
          if (!available() || !deadline() || sessions.has(id)) throw new ContextChanged();
        });
        if (store) yield* appendDocumentUpdate(tx, { pageId: id, operationId: remote, bytes: update, origin: "remote" });
        if (repair)
          yield* appendDocumentEdit(tx, { pageId: id, session: plan.session, generation: plan.generation, update: repair, typed: "", record, operationId });
        if (!recovers) return;
        const held = yield* storedServerState(tx, id, plan);
        if (held) yield* recoverPlaceless(tx, replica, id, held, newId, undefined, found.body);
      });
      await written.catch((error: unknown) => {
        throw (repair || recovers) && !(error instanceof ConnectionError || error instanceof ContextChanged) ? new RepairUnstored(error) : error;
      });
    } finally {
      tracker.destroy();
      doc.destroy();
    }
  }

  /**
   * The page is no longer a Document: its editor rows become recovery text, and the catalog refresh does the rest.
   * Until the catalog changes, `unsupportedIn` names the catalog the server refused the page in, so that the editing
   * session does not take edits the server refuses again.
   */
  private async endAccess(id: string, state: PageState, plan: Plan, context: SendContext): Promise<Outcome> {
    const { policy, available } = this.options;
    const replica = this.replica;
    const ended = await this.replica.write(function* (tx) {
      const current = yield* readPlan(tx, id, policy);
      if (!sameContext(current, plan) || current.stamp !== plan.stamp) return;
      const deadline = yield* documentDeadlineGuard(tx, replica, id, plan.session);
      guardCommit(tx, () => {
        if (!available() || !deadline()) throw new ContextChanged();
      });
      yield* endDocumentBody(tx, id, yield* confirmsPersonalOrigin(tx, replica, id, plan));
      return true;
    });
    if (ended) this.unsupported.set(id, plan.stamp);
    this.reset(id);
    await context.refresh?.().catch(() => undefined);
    return "done";
  }

  /**
   * Chooses the next request from the head. When a block must clear, rows must merge or a row must be marked
   * dispatched, the choice is made again in one write that does all of it; draft rows and rows already marked only
   * need a read.
   */
  private async prepare(id: string, state: PageState, context: SendContext): Promise<Prepared | undefined> {
    const { policy, newId, available } = this.options;
    const replica = this.replica;
    const now = this.mono();
    const wait = (units: number) => Math.max(this.unitWait(units), this.requestWait());
    const unstored = () => !!this.moveRepairs.get(id)?.unstored();
    const choose = (plan: Plan) => {
      const strict = this.strictFor(plan, state, context);
      // A page waiting on the clock sends its head row alone, so that a refusal names that row.
      const rowLimit = strict && !state.through ? STRICT_ROWS : ROWS_PER_REQUEST;
      const limit = state.isolate || plan.blocked === "clock" ? 1 : Math.min(state.split, state.slowRows, rowLimit);
      const rows: PendingRow[] = [];
      let size = 0;
      for (const row of plan.sendable) {
        if (rows.length >= limit || (rows.length && size + row.bytes.length > Math.min(BATCH_LIMIT, state.slowBytes))) break;
        rows.push(row);
        size += row.bytes.length;
        // A fallback covers its batch only: the rows after it are strict again.
        if (!strict && row.operationId === state.plainThrough) break;
      }
      return { rows, units: Math.min(MAX_UNITS, Math.max(1, Math.ceil(plan.size / UNIT_BYTES))), strict };
    };
    const read = await this.replica.readSnapshot(function* (tx): Task<Prepared | "write" | undefined> {
      const plan = yield* readPlan(tx, id, policy);
      if (!plan?.sendable.length) return;
      if (isBlocked(plan)) {
        if (clears(plan, state.lockedUntil, now)) return "write";
        return plan.blocked === "locked" && plan.unlisted && plan.writable && state.lockedUntil ? { wait: state.lockedUntil } : undefined;
      }
      if (!plan.writable) return;
      // The block ended and the session has not made its repair again yet (`repairBeforeSend`).
      if (unstored()) throw new RepairUnstored();
      const until = wait(choose(plan).units);
      if (until > now) return { wait: until };
      return plan.sendable.some((row) => row.edit && !row.dispatched) ? "write" : { plan, ...choose(plan) };
    });
    if (read !== "write") return read;
    return this.replica.write(function* (tx): Task<Prepared | undefined> {
      let plan = yield* readPlan(tx, id, policy);
      if (!plan?.sendable.length) return;
      const deadline = yield* documentDeadlineGuard(tx, replica, id, plan.session);
      if (!deadline()) return;
      if (isBlocked(plan)) {
        if (!clears(plan, state.lockedUntil, now)) return;
        guardCommit(tx, () => { if (!available() || !deadline()) throw new ContextChanged(); });
        if (plan.blocked === "gone") state.goneRetried = plan.sendable[0]!.operationId;
        state.lockedUntil = undefined;
        yield* setBlock(tx, id, plan, null, null, policy);
        plan = yield* readPlan(tx, id, policy);
        if (!plan?.sendable.length || isBlocked(plan)) return;
        // The block's end is stored; the rows go once the session, editable again, has stored its repair.
        if (unstored()) return { wait: now };
      }
      if (!plan.writable) return;
      const until = wait(choose(plan).units);
      if (until > now) return { wait: until };
      guardCommit(tx, () => {
        if (!available() || !deadline()) throw new ContextChanged();
      });
      // The rows a round or a fallback ends at keep their IDs (`through`, `plainThrough`).
      const keep = new Set([state.through, state.plainThrough].filter((operationId): operationId is string => !!operationId));
      if (!state.isolate && (yield* mergeUndispatched(tx, id, newId, Math.min(UPDATE_LIMIT, state.slowBytes), keep))) plan = (yield* readPlan(tx, id, policy))!;
      const { rows, units, strict } = choose(plan);
      yield* markDispatched(
        tx,
        id,
        rows.filter((row) => row.edit && !row.dispatched).map(({ operationId }) => operationId),
      );
      return { plan, rows, units, strict };
    });
  }

  /**
   * Whether the page's next request is strict: the server advertises strict updates and did not refuse the field since
   * the sender was attached, the page is an editor page, and no fallback covers its next rows.
   */
  private strictFor(plan: Plan, state: PageState, context: SendContext): boolean {
    if (plan.draft || this.strictOff || !context.strict?.()) return false;
    if (state.plainThrough && plan.sendable.some(({ operationId }) => operationId === state.plainThrough)) return false;
    state.plainThrough = undefined;
    return true;
  }

  private dispatchCheck(id: string, plan: Plan, operationIds: readonly string[], context: SendContext) {
    const { policy, available } = this.options;
    const replica = this.replica;
    const unstored = () => !!this.moveRepairs.get(id)?.unstored();
    return function* (tx: ReadTransaction): Task<() => undefined> {
      const current = yield* readPlan(tx, id, policy);
      if (!sameContext(current, plan) || isBlocked(current) || !current.writable || operationIds.some((operation, i) => current.sendable[i]?.operationId !== operation)) {
        throw new ContextChanged();
      }
      const deadline = yield* documentDeadlineGuard(tx, replica, id, plan.session);
      return () => {
        if (!context.online() || !available() || !deadline() || unstored()) throw new ContextChanged();
      };
    };
  }

  /** Rechecks the catalog session, generation and grant in the acknowledging write. */
  private acknowledge(id: string, plan: Plan, operationIds: readonly string[]) {
    const { policy, available } = this.options;
    const replica = this.replica;
    return this.replica.write(function* (tx) {
      const current = yield* readAuthority(tx, id, policy);
      const deadline = yield* documentDeadlineGuard(tx, replica, id, plan.session);
      guardCommit(tx, () => {
        if (!available() || !deadline() || plan.currentAccess?.() === false || current?.session !== plan.session || current.generation !== plan.generation || !current.writable) {
          throw new ContextChanged();
        }
      });
      yield* acknowledgeDocumentEdits(tx, id, operationIds);
      // A request went through, so the clocks agree again.
      if (current?.blocked === "clock") yield* setBlock(tx, id, plan, null, null, policy);
    });
  }

  /**
   * Stores a block, or the `clock` wait the reader shows, for the page's current context, while the refused rows are
   * still the first the page has to send. Rows that became recovery text, were discarded or were sent meanwhile leave
   * nothing to block: a reply that arrives after access ended writes no head for the page.
   */
  private block(id: string, state: PageState, plan: Plan, block: Block, context: SendContext, options: { refresh?: boolean; untilRetry?: boolean } = {}): Promise<Outcome> {
    const { policy, available } = this.options;
    if (block !== "clock") state.due = Infinity;
    const head = plan.sendable[0]?.operationId;
    return this.replica
      .write(function* (tx) {
        const current = yield* readPlan(tx, id, policy);
        if (!sameContext(current, plan) || !head || current.sendable[0]?.operationId !== head) return;
        guardCommit(tx, () => {
          if (!available()) throw new ConnectionError("cancelled");
        });
        yield* setBlock(tx, id, current, block, options.untilRetry ? null : current.stamp, policy);
      })
      .then(async () => {
        if (options.refresh) await context.refresh?.().catch(() => undefined);
        return "done" as const;
      });
  }

  /**
   * Changes the head rows of a refused request in one committed write, if they are still the head with the typed text
   * they had: a body write that took typing out of them meanwhile (`recoverPlaceless`) makes the caller plan again.
   */
  private amend(id: string, plan: Plan, rows: readonly PendingRow[], work: (tx: WriteTransaction) => Task<void>) {
    const { policy, available } = this.options;
    const replica = this.replica;
    return this.replica.write(function* (tx) {
      const current = yield* readPlan(tx, id, policy);
      const deadline = yield* documentDeadlineGuard(tx, replica, id, plan.session);
      guardCommit(tx, () => {
        if (!available() || !deadline()) throw new ContextChanged();
      });
      if (
        !sameContext(current, plan) ||
        !current.writable ||
        rows.some((row, i) => current.sendable[i]?.operationId !== row.operationId || current.sendable[i]?.typed !== row.typed)
      ) {
        throw new ContextChanged();
      }
      yield* work(tx);
    });
  }

  /** The monotonic time from which the sender's share and the account's 30 allow one more request, or 0. */
  private requestWait() {
    return Math.max(this.requests.next(SENDER_REQUESTS_PER_MINUTE, SESSION_REQUESTS), this.requests.next());
  }

  /** Waits for the request budget before a snapshot; false when the page must come back later, and not sooner. */
  private snapshotAllowed(state: PageState) {
    const next = this.requestWait();
    if (next > this.mono()) {
      state.due = state.budgetUntil = next;
      return false;
    }
    this.requests.take();
    return true;
  }

  /**
   * Every read of the page's server state for the sender: only while the plan's session, generation, access and policy
   * deadline hold as the request leaves. The answer counts while access does. A link that drops after it arrived
   * changes nothing: what is done with it is checked again as it is written. `moves` as for `DocumentUpdateWire`.
   */
  private async readSnapshotForPlan(id: string, plan: PlanAccess, context: SendContext, { vector, moves }: { vector?: Uint8Array; moves?: true } = {}) {
    const { policy, available } = this.options;
    const replica = this.replica;
    const current = () => {
      if (plan.currentAccess?.() === false || !available()) throw new ContextChanged();
    };
    const check = () => {
      current();
      if (!context.online()) throw new ContextChanged();
    };
    check();
    try {
      const snapshot = await context.wire.snapshot!(id, plan.generation, vector, () =>
        replica.prepareDispatch(function* (tx) {
          if (!sameContext(yield* readPlan(tx, id, policy), plan)) throw new ContextChanged();
          const deadline = yield* documentDeadlineGuard(tx, replica, id, plan.session, false);
          return () => {
            check();
            if (!deadline()) throw new ContextChanged();
          };
        }, authority), moves,
      );
      current();
      return snapshot;
    } catch (error) {
      if (error instanceof ConnectionError && ["gone", "forbidden"].includes(classifyRefusal(error)) && await this.holdRefusedPage(id, plan)) {
        this.reset(id);
        await context.refresh?.().catch(() => undefined);
        throw new ContextChanged();
      }
      throw error;
    }
  }

  private async holdRefusedPage(id: string, plan: PlanAccess) {
    const { policy, available } = this.options;
    const now = this.wall();
    const held = await this.replica.write(function* (tx) {
      const current = yield* readPlan(tx, id, policy);
      if (!available() || !sameContext(current, plan) || current.stamp !== plan.stamp) throw new ContextChanged();
      if (!(yield* fenceRefusedDocument(tx, id, yield* readFrames(tx), plan.generation))) return false;
      yield* purgeHeldDocumentCaches(tx, [id], now);
      return true;
    });
    if (held) await finishFilePurges(this.replica);
    return held;
  }

  private async refused(id: string, state: PageState, plan: Plan, rows: PendingRow[], error: unknown, context: SendContext, strict = false, units = 1): Promise<Outcome> {
    if (error instanceof ContextChanged) {
      if (++state.replans <= 3) return "again";
      this.backoff(state);
      return "done";
    }
    if (!(error instanceof ConnectionError)) {
      // An invalid or lost reply. The rows may have been applied: send the same IDs and bytes again later.
      this.backoff(state);
      return "failed";
    }
    const { retryAfterMs } = error.details;
    const now = this.mono();
    const [head] = rows;
    const action = classifyRefusal(error);
    if (["gone", "forbidden"].includes(action) && await this.holdRefusedPage(id, plan)) {
      this.reset(id);
      await context.refresh?.().catch(() => undefined);
      return "done";
    }
    if (strict && action === "rejected" && (error.details.serverCode ?? error.code) === "invalid_input") {
      // A server that advertised strict updates and does not take the field: plain requests until the sender is
      // attached again (a relaunch or an account switch), and discovery is read again. The same rows go at once.
      this.strictOff = true;
      state.plainRead = true;
      this.counts.discovery++;
      await context.refreshDiscovery?.().catch(() => undefined);
      return "again";
    }
    if (strict && action === "invalid") {
      // The server answers a failure of its strict check like bytes it cannot apply: the same rows go once without
      // `strict`. Bytes that are broken are refused again and take the usual path, without `strict` too.
      this.counts.fallbacks.invalid++;
      state.plainThrough = rows[rows.length - 1]!.operationId;
      state.plainRead = true;
      return "again";
    }
    // Refusals of an earlier catalog session or restore generation count for nothing: signed in again, the rows start
    // over, with the rounds' time for another replica to send back what the server lost.
    const counted = JSON.stringify([plan.session, plan.generation]);
    if (state.counted !== counted) {
      state.counted = counted;
      state.dependencies = 0;
      state.hidden = 0;
      state.hiddenUnits = 0;
    }
    // An editor page counts refusals for missing dependencies in a row (`dependencies`): another refusal starts the
    // count again, a wait or a transport error leaves it. A draft keeps its count.
    if (action !== "dependencies" && !plan.draft && !KEEPS_DEPENDENCY_COUNT.has(action)) state.dependencies = 0;
    // Strict refusals for hidden content count the same way.
    if (action !== "hidden" && !KEEPS_DEPENDENCY_COUNT.has(action)) {
      state.hidden = 0;
      state.hiddenUnits = 0;
    }
    switch (action) {
      case "stop":
        return "stop";
      case "unreachable":
        this.backoff(state);
        return "stop";
      case "throttled":
        this.waitUntil = now + (retryAfterMs ?? MINUTE);
        state.due = this.waitUntil;
        return "stop";
      case "checkpoint":
        // The batch can have committed before the failure. The same IDs recover its receipts.
        this.waitUntil = now + Math.max(CHECKPOINT_DELAY, retryAfterMs ?? 0);
        state.due = this.waitUntil;
        return "stop";
      case "slow": {
        // The request may be too large for the link: the next one carries half the rows and half the bytes, and rows
        // merged from now on stay under the byte cap. The caps never grow back while the page has rows to send, so a
        // slow link does not time out on every other request. A single row keeps its ID and bytes and is sent again as
        // it is.
        const size = rows.reduce((sum, { bytes }) => sum + bytes.length, 0);
        if (rows.length > 1) state.slowRows = Math.min(state.slowRows, Math.floor(rows.length / 2));
        state.slowBytes = Math.max(SLOW_FLOOR, Math.min(state.slowBytes, Math.floor(size / 2)));
        this.backoff(state);
        return "failed";
      }
      case "transient":
        this.backoff(state);
        return "failed";
      case "gone":
        // The catalog refreshes; if the page stays writable, an editor page sends again once (see `clears`).
        return this.block(id, state, plan, "gone", context, { refresh: true, untilRetry: !!head && state.goneRetried === head.operationId });
      case "locked":
        return this.block(id, state, plan, "locked", context).then((outcome) => {
          if (plan.unlisted) state.due = state.budgetUntil = state.lockedUntil = this.mono() + LOCK_RETRY;
          return outcome;
        });
      case "forbidden":
        return this.block(id, state, plan, "forbidden", context);
      case "rejected":
        return this.block(id, state, plan, "rejected", context);
      case "unsupported":
        // A page created on this iPad keeps the drafts' rule. For an editor page access ends: its rows become recovery
        // text, since the server can never accept them, and the catalog refresh removes the rest of the Document.
        if (plan.draft) return this.block(id, state, plan, "rejected", context);
        return this.endAccess(id, state, plan, context);
      case "too-large":
        return this.block(id, state, plan, "too-large", context);
      case "generation":
        // Every row stays as it is. Reconciling them against the new generation is the restore step's work, and the
        // generation is the account's, so the pass ends.
        state.generation++;
        state.hardUntil = now + Math.min(MINUTE, 5_000 * 2 ** (state.generation - 1));
        state.due = state.hardUntil;
        await context.refresh?.().catch(() => undefined);
        return "stop";
      case "invalid":
        if (rows.length > 1) return this.isolate(state, rows);
        return this.block(id, state, plan, "rejected", context);
      case "id-reused": {
        if (rows.length > 1) return this.isolate(state, rows);
        if (!head || state.renumbered.has(head.operationId)) return this.block(id, state, plan, "rejected", context);
        // The server holds a receipt that binds this ID to other bytes or another page, so it holds none for this row
        // under this ID, and the refused request changed nothing.
        const operationId = this.options.newId();
        await this.amend(id, plan, rows, (tx) => renumber(tx, id, head, operationId));
        state.renumbered.add(operationId);
        return "again";
      }
      case "clock":
        if (rows.length > 1) return this.isolate(state, rows);
        return this.clock(id, state, plan, head!, context);
      case "expired":
        return this.expired(id, state, plan, rows, context);
      case "dependencies":
        return this.dependencies(id, state, plan, context);
      case "hidden":
        // Only a strict request can be refused for hidden content.
        if (!strict) {
          this.backoff(state);
          return "failed";
        }
        return this.hides(id, state, rows, units, context, plan.currentAccess ?? (() => true));
      case "split":
        if (rows.length > 1) {
          state.split = Math.max(1, Math.floor(rows.length / 2));
          return "again";
        }
        return this.block(id, state, plan, "too-large", context);
      case "smaller":
        if (rows.length > 1) {
          state.split = Math.max(1, Math.floor(rows.length / 2));
          return "again";
        }
        this.backoff(state);
        return "done";
    }
  }

  /**
   * `409 document_update_hides_content`: the batch would hide content its delete sets do not name. Nothing was
   * committed. At `STRICT_REFUSALS`, or past `STRICT_UNITS`, the rows fall back (`fallBack`; the README, "Fallbacks");
   * otherwise a round reads, repairs and names (`strictRound`).
   */
  private async hides(id: string, state: PageState, rows: readonly PendingRow[], units: number, context: SendContext, currentAccess: () => boolean): Promise<Outcome> {
    this.counts.refusals++;
    state.hidden++;
    state.hiddenUnits += units;
    state.refused = rows.map(({ operationId }) => operationId);
    if (state.hidden >= STRICT_REFUSALS) return this.fallBack(id, state, "refusals");
    if (state.hiddenUnits + units > STRICT_UNITS) {
      // No round has read for these rows when the first refusal already falls back.
      if (state.hidden === 1) state.plainRead = true;
      return this.fallBack(id, state, "units");
    }
    if (!context.wire.snapshot) return this.fallBack(id, state, "read");
    return this.strictRound(id, state, context, currentAccess);
  }

  /**
   * The page's rows through `last` (by default, every row journaled now) go without `strict`, as before strict mode:
   * what nothing accounted for is lost there, as on a server without strict updates. Counted by reason.
   */
  private async fallBack(id: string, state: PageState, reason: StrictFallback, last?: string): Promise<Outcome> {
    this.counts.fallbacks[reason]++;
    state.roundDue = false;
    state.refused = undefined;
    state.through = undefined;
    state.plainThrough = last ?? (await this.replica.readSnapshot((tx) => readPendingRows(tx, id))).at(-1)?.operationId;
    return "again";
  }

  /**
   * A round after a strict refusal (the README, "Strict updates"). The server's full state is read once; the open
   * session stores and applies it and journals the tracker's repair (`MoveRepair` with `full`), or `repairStored` does
   * both on the replica. Then the naming plan (strict.ts, `planNames`) runs on every row the page now has to send, in a
   * document built from the replica in sequence order (`openInOrder`), and one write (`amend`, which ends the round if
   * the refused rows are no longer the head or the page's context changed) moves the typing it recovers out of its rows
   * into the recovery text and journals the naming row. The rows go again at once, the naming row last, unchanged
   * otherwise; or, when the plan leaves a unit unaccounted or its guard refuses, without `strict`. The read takes the
   * same access checks as every other one (`readSnapshotForPlan`): a refusal that ends access locks the page's rows
   * as they are, with all their typing in them, and nothing of the round is written.
   */
  private async strictRound(id: string, state: PageState, context: SendContext, currentAccess: () => boolean): Promise<Outcome> {
    const refused = state.refused;
    if (!context.wire.snapshot || !refused) {
      state.roundDue = false;
      return "again";
    }
    state.roundDue = true;
    if (!this.snapshotAllowed(state)) return "done";
    this.counts.rounds++;
    const { policy, newId } = this.options;
    const start = await this.replica.readSnapshot((tx) => readPlan(tx, id, policy));
    if (!start || start.draft || refused.some((operationId, i) => start.sendable[i]?.operationId !== operationId)) {
      state.roundDue = false;
      state.refused = undefined;
      return "done";
    }
    let snapshot: DocumentSnapshot | undefined;
    const read = async (generation: string) => {
      if (generation !== start.generation) throw new ContextChanged();
      return (snapshot ??= await this.readSnapshotForPlan(id, { ...start, currentAccess }, context));
    };
    const session = this.moveRepairs.get(id);
    let applied: DocumentSnapshot | void = undefined;
    try {
      applied = await (session ? session.repair(id, read, { full: true }) : this.repairStored(id, read, currentAccess, { full: true }));
    } catch (error) {
      // A failed read, or a repair the replica did not take, ends the pass with the round still due; a repair that failed
      // only leaves less to name.
      if (error instanceof ConnectionError || error instanceof ContextChanged || error instanceof RepairUnstored) throw error;
    }
    if (session && !applied && this.moveRepairs.get(id) === session) {
      // The open editor did not take the read (it could not store it, or it was not open for edits): it still shows the
      // typing this round would move into the recovery text, which would then show twice until the next pull. The round
      // writes nothing and the rows go strict again; the server's next refusal starts another round, and this one counts
      // toward the limit (the README, "Fallbacks").
      state.roundDue = false;
      state.refused = undefined;
      return "again";
    }
    const server = snapshot ?? (await read(start.generation));
    state.roundDue = false;
    const found = await this.replica.readSnapshot(function* (tx) {
      const plan = yield* readPlan(tx, id, policy);
      if (!sameContext(plan, start) || plan.draft || !plan.writable || refused.some((operationId, i) => plan.sendable[i]?.operationId !== operationId)) return;
      const [downloaded] = yield* tx.all<{ body: Uint8Array }>(`SELECT p.body ${readableDocument}`, [id]);
      return { plan, stored: yield* readStoredRows(tx, id), body: downloaded?.body };
    });
    if (!found) {
      state.refused = undefined;
      return "done";
    }
    const { plan } = found;
    plan.currentAccess = currentAccess;
    // A row is this iPad's own while the journal marks it an editor row that carries no server state. The mark lasts as
    // long as the row is unacknowledged, which every row of the batch is.
    const batch: BatchRow[] = plan.sendable.map(({ operationId, bytes, typed, edit, server: carries }) => ({ operationId, bytes, typed, own: edit && !carries }));
    let naming: NamingPlan | undefined;
    const { doc, tracker, broken } = openInOrder(found.body ?? server.update, found.stored);
    try {
      if (!broken) naming = planNames({ server: server.update, rows: batch, doc, copiedFrom: (unit) => tracker.copiedFrom(unit) });
    } catch {
      naming = undefined;
    } finally {
      tracker.destroy();
      doc.destroy();
    }
    if (!naming) return this.fallBack(id, state, "unaccounted");
    // The guard, again on the rows as they go: a naming row may name only units the batch's own rows inserted that the
    // server's state with the batch shows deleted. Otherwise nothing is written.
    if (naming.guard || namingGuard({ server: server.update, rows: batch, named: naming.named })) return this.fallBack(id, state, "guard");
    const plannedNames = naming;
    const nameId = naming.names ? newId() : undefined;
    if (nameId || naming.recovered || naming.typed.size) {
      const replica = this.replica;
      const deletions = decodeUpdate(server.update).ds;
      await this.amend(id, plan, plan.sendable, function* (tx) {
        const personal = yield* confirmsPersonalOrigin(tx, replica, id, plan);
        const records = recordsAfterNaming(yield* readRecords(tx, id), plannedNames, ({ client, clock }) => isDeleted(deletions, createID(client, clock)));
        yield* moveTypedToRecovery(tx, id, records.rows, plannedNames.recovered, { personal });
        if (nameId) {
          const target = { pageId: id, session: plan.session, generation: plan.generation };
          yield* appendDocumentEdit(tx, { ...target, update: plannedNames.names!, typed: "", record: records.naming, operationId: nameId });
        }
      });
      if (nameId) this.counts.named++;
      if (naming.recovered) this.counts.recovered++;
    }
    const last = nameId ?? plan.sendable[plan.sendable.length - 1]?.operationId;
    // Rows that need what the read lacks go strict all the same: the server answers for missing dependencies first.
    if (!naming.pending && (naming.unaccounted.length || !naming.taken)) return this.fallBack(id, state, "unaccounted", last);
    state.through = last;
    return "again";
  }

  /** Sends the refused request's rows one at a time from the head, so the refusal names one row. */
  private isolate(state: PageState, rows: readonly PendingRow[]): Outcome {
    state.isolate = rows.length;
    return "again";
  }

  /**
   * The server refused the head row, sent alone, because its ID's time is more than five minutes ahead of the
   * server's clock. The server looks up receipts before it checks the clock, so it holds none for this row under
   * this ID. When the iPad's clock now reads earlier than that time, it has been moved back since the ID was made: a
   * new ID is earlier and may be accepted. Otherwise a new ID would be no earlier, so the row keeps its ID and is sent
   * again later. Rows that were never dispatched never reached the server and may take new IDs at any time.
   */
  private async clock(id: string, state: PageState, plan: Plan, head: PendingRow, context: SendContext): Promise<Outcome> {
    const wall = this.wall();
    const { newId } = this.options;
    const replacement = uuidTime(head.operationId) > wall ? newId() : undefined;
    if (replacement && uuidTime(replacement) < uuidTime(head.operationId)) {
      const later = plan.sendable.slice(1).filter((row) => row.edit && !row.dispatched && uuidTime(row.operationId) > wall);
      const renumbered = [{ row: head, operationId: replacement }, ...later.map((row) => ({ row, operationId: newId() }))];
      await this.amend(id, plan, [head], function* (tx) {
        for (const { row, operationId } of renumbered) yield* renumber(tx, id, row, operationId);
      });
      return "again";
    }
    const now = this.mono();
    state.clock++;
    state.clockUntil = now + Math.min(CLOCK_MAX, CLOCK_DELAY * 2 ** (state.clock - 1));
    state.clockOffset = wall - now;
    state.due = state.clockUntil;
    if (plan.blocked !== "clock") await this.block(id, state, plan, "clock", context);
    return "done";
  }

  /**
   * Acknowledges rows whose items and deletions the server already holds; the others get new IDs. A receipt exists
   * only for bytes the server holds, and Yjs never forgets an item it integrated, so a row that changes the snapshot
   * was never applied under any ID.
   */
  private async expired(id: string, state: PageState, plan: Plan, rows: PendingRow[], context: SendContext): Promise<Outcome> {
    if (!context.wire.snapshot) return this.block(id, state, plan, "rejected", context);
    if (!this.snapshotAllowed(state)) return "done";
    const server = await this.readSnapshotForPlan(id, plan, context);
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

  /**
   * `document_dependencies_missing` for an editor page. Every round takes a fresh snapshot, and the repair is what the
   * iPad's stored copy holds beyond it (`storedBeyond`: through the editing session's `repair`, which adds the bodies
   * only it still holds, or directly when no editor is open), leaving out what dispatched server-state rows carry: they
   * are sent again with their IDs. In one write, the repair, if any, is journaled and the server-state rows are sorted
   * out with it, all ahead of the person's rows (`serverStateFirst`). A round in which neither changed anything and
   * that is the third refusal in a row places the rows (`recoverUnplaceableRows`): typed rows nothing can place become
   * recovery text, and the page blocks as `dependencies` only when every row places. A round that changed anything
   * starts the count again, as an accepted send, another refusal, a new catalog session and a restore generation do; a
   * wait or a transport error leaves it (`KEEPS_DEPENDENCY_COUNT`). Every round waits before the rows go again,
   * whatever it did, so another replica has time to send back what the server lost before this one places the rows
   * without it. Without a snapshot route nothing is placed: server-state rows only move, and the third refusal blocks.
   * A page created on this iPad keeps the drafts' path (`draftDependencies`).
   */
  private async dependencies(id: string, state: PageState, plan: Plan, context: SendContext): Promise<Outcome> {
    if (plan.draft) return this.draftDependencies(id, state, plan, context);
    const route = context.wire.snapshot;
    if (route && !this.snapshotAllowed(state)) return "done";
    state.dependencies++;
    if (!route && state.dependencies >= DEPENDENCY_ATTEMPTS) return this.block(id, state, plan, "dependencies", context);
    const target = { session: plan.session, generation: plan.generation };
    let base: Uint8Array | undefined;
    let entry: (JournalEntry & { operationId: string }) | undefined;
    let repaired: { operationId: string; server: Uint8Array } | undefined;
    if (route) {
      const server = await this.readSnapshotForPlan(id, plan, context);
      const repair = this.repairs.get(id);
      const found = await this.replica.readSnapshot(function* (tx) {
        const rows = yield* readPendingRows(tx, id);
        const replayed = rows.flatMap((row) => (row.edit && row.server && row.dispatched && row.session === target.session && row.generation === target.generation ? [row.bytes] : []));
        const known = replayed.length ? mergeUpdates([server.update, ...replayed]) : server.update;
        // With the editor closed, the same as its repair: what the stored copy holds beyond the server and the rows.
        return { known, stored: repair ? undefined : yield* storedBeyond(tx, id, known) };
      });
      const update = repair ? await repair(id, { ...server, update: found.known }) : found.stored;
      base = update?.length ? mergeUpdates([server.update, update]) : server.update;
      // A new row that has never been sent, ahead of the rows. The rows behind it keep their IDs.
      if (update?.length) {
        entry = { ...target, pageId: id, update, typed: "", record: emptyRecord("server"), operationId: this.options.newId() };
        repaired = { operationId: entry.operationId, server: server.update };
      }
    }
    const placing = !!base && state.dependencies >= DEPENDENCY_ATTEMPTS;
    const replica = this.replica;
    let changed = false;
    await this.amend(id, plan, [], function* (tx) {
      if (entry) yield* prependDocumentEdit(tx, entry);
      changed = (yield* serverStateFirst(tx, id, target, base, repaired)) || !!entry;
      if (placing && !changed) {
        changed = yield* recoverUnplaceableRows(tx, id, base!, target, yield* confirmsPersonalOrigin(tx, replica, id, target));
      }
    });
    if (placing && !changed) return this.block(id, state, plan, "dependencies", context);
    if (changed) state.dependencies = 0;
    state.hardUntil = this.mono() + Math.min(MINUTE, 5_000 * 2 ** (Math.max(1, state.dependencies) - 1));
    state.due = state.hardUntil;
    await context.refresh?.().catch(() => undefined);
    return "done";
  }

  /**
   * `document_dependencies_missing` for a page created on this iPad. With an editing session's repair, the first two
   * refusals fetch a snapshot and journal what the session holds beyond it ahead of the rows, which are sent again at
   * once; without one they wait. The third blocks as `dependencies`.
   */
  private async draftDependencies(id: string, state: PageState, plan: Plan, context: SendContext): Promise<Outcome> {
    const repair = this.repairs.get(id);
    const repairable = !!repair && !!context.wire.snapshot && state.dependencies + 1 < DEPENDENCY_ATTEMPTS;
    if (repairable && !this.snapshotAllowed(state)) return "done";
    state.dependencies++;
    if (state.dependencies >= DEPENDENCY_ATTEMPTS) return this.block(id, state, plan, "dependencies", context);
    if (repairable) {
      const update = await repair(id, await this.readSnapshotForPlan(id, plan, context));
      if (update?.length) {
        // A new row that has never been sent, ahead of the rows. The rows behind it keep their IDs.
        const target = { pageId: id, session: plan.session, generation: plan.generation };
        const entry = { ...target, update, typed: "", record: emptyRecord("server"), operationId: this.options.newId() };
        await this.amend(id, plan, [], (tx) => prependDocumentEdit(tx, entry));
        return "again";
      }
    }
    state.hardUntil = this.mono() + Math.min(MINUTE, 5_000 * 2 ** (state.dependencies - 1));
    state.due = state.hardUntil;
    await context.refresh?.().catch(() => undefined);
    return "done";
  }
}


/**
 * Gives a row a new ID. A row that was ever dispatched keeps its ID until acknowledged, except after a refusal of that
 * row that proves the server holds no receipt for it under that ID: `document_update_id_reused` or
 * `document_clock_skew` of the row sent alone, or `document_update_expired` when a snapshot lacks the row's content.
 */
function* renumber(tx: WriteTransaction, pageId: string, row: PendingRow, operationId: string): Task<void> {
  if (row.edit) yield* renumberDocumentEdit(tx, pageId, row.operationId, operationId);
  else {
    yield* renumberLocalDocumentUpdate(tx, pageId, row.operationId, operationId);
    yield* renumberDraftText(tx, pageId, row.operationId, operationId);
  }
}

function* setBlock(tx: WriteTransaction, pageId: string, plan: Plan, block: Block | null, catalog: string | null, policy: DraftPolicy): Task<void> {
  if (plan.draft) yield* policy.block(tx, pageId, plan.draft, block, catalog);
  else yield* setHeadBlock(tx, pageId, plan.generation, block, catalog);
}

/** Whether a block's condition has passed. Other blocks last until Retry or Discard. */
function clears(plan: Plan, lockedUntil: number | undefined, now: number): boolean {
  switch (plan.blocked) {
    case "locked":
      // A newer catalog says nothing about the lock of a row it doesn't list.
      if (plan.unlisted) return plan.writable && now >= (lockedUntil ?? 0);
    // falls through
    case "forbidden":
      // Send the same IDs once a newer catalog grants edit rights again.
      return plan.writable && plan.stamp !== plan.blockedCatalog;
    case "gone":
      // The same for an editor page, once: a block stored without a catalog came from a second `404` for the same
      // row. A page created on this iPad keeps `gone` until Retry, as it always has.
      return !plan.draft && plan.blockedCatalog !== null && plan.writable && plan.stamp !== plan.blockedCatalog;
    default:
      return false;
  }
}

/** The Document update route of the mobile API, with its receipt checks. */
export function documentUpdateWire(connection: Pick<ConnectionClient, "pinAccount">, identity: AccountIdentity): DocumentUpdateWire {
  return {
    async send(id, incarnation, updates, beforeSend, strict) {
      const account = await connection.pinAccount(identity);
      const body = strict ? { id, incarnation, strict: true, updates } : { id, incarnation, updates };
      const response = await account.request(`${mobileApiPrefix}/documents/updates`, { method: "POST", body, beforeSend });
      const data = mobileDocumentUpdatesResultSchema.parse(response.notModified ? null : response.data);
      if (data.incarnation !== incarnation || data.outcomes.length !== updates.length || data.outcomes.some(({ id }, index) => id !== updates[index]?.id)) {
        throw new Error("Invalid Document receipt.");
      }
    },
    async snapshot(id, incarnation, stateVector, beforeSend) {
      const account = await connection.pinAccount(identity);
      const query = new URLSearchParams({ id, incarnation });
      if (stateVector) query.set("stateVector", base64url(stateVector));
      const response = await account.request(`${mobileApiPrefix}/documents/snapshot?${query}`, { beforeSend });
      const snapshot = mobileDocumentSnapshotSchema.parse(response.notModified ? null : response.data);
      if (snapshot.id !== id || snapshot.incarnation !== incarnation) throw new Error("Invalid Document snapshot.");
      return { update: decode(snapshot.update), stateVector: decode(snapshot.stateVector) };
    },
  };
}

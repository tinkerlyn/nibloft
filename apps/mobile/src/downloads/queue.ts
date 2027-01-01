import { documentDeadlineGuard, documentEditHolds, documentEditsHeld, fenceRefusedDocument, readHeldDocuments } from "../policy/document-access";
import { canDisplayPdf, pdfCanvases, rememberPdf } from "../ink/sync/fileCheckpoint";
import { inkGrant, inkInvalidated } from "../ink/sync/cache";
import { cellDraftRetention } from "../database/draftRetention";
import { dispatchedRows, followBody } from "../document/edit/bodies";
import { readShownDocument, ShownCache, type ShownDocument } from "../document/edit/shown";
import { indexableDocument } from "../search/document";
import { finishSearchPurges, indexStoredDocument } from "../search/indexing";
import { ConnectionError } from "../connection/errors";
import { MOBILE_ASSET_MANIFEST_BATCH_MAX, MOBILE_DOCUMENT_SNAPSHOTS_MAX } from "../reuse/contracts";
import { finishFilePurges, purgeHeldDocumentCaches, readCatalogState, readFrames } from "../sync/catalog";
import { ReplicaError, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../storage";
import type { FileFingerprint } from "../storage/driver";
import { guardCommit, Queue } from "../storage/transaction";
import {
  bodyKind,
  matchesPdf,
  defaultBudget,
  freeSpaceFloor,
  downloadView,
  emptyView,
  noRetry,
  planDownloads,
  refreshAfter,
  type BodyKind,
  type DownloadPage,
  type DownloadView,
  type FetchJob,
  type Pause,
  type Reason,
  type Readiness,
  type Selection,
  type Settings,
} from "./model";
import { PdfChanged } from "./pdf";
import { attachmentGrantKey, downloadOwner, removeAsset, removePage, removePages } from "./purge";
import { coversDue, refreshCoverManifests } from "./covers";
import { settingsSource } from "./settingsSource";
import { Gathering, isPassing, LaneClosed, Lanes, type Lane } from "./lanes";
import { ReaderScopes, type ReadFailure } from "./readers";
import { dirtyPages, retentionTables, unsentDocuments } from "./retention";
import {
  completeCopy,
  DownloadFenced,
  downloadGate,
  ensurePage,
  fence,
  hasDownloadTarget,
  missingPdf,
  documentBodySelection,
  readableRows,
  readData,
  readableGeneration,
  reconcileDormantPins,
  seedVisits,
  type DownloadData,
} from "./store";
import { DownloadFailure, NotInBulk, type AssetIdentity, type Body, type BodyRequest, type DownloadWire } from "./wire";

const dispatchTables = new Set(["download_pins", "sync_catalog", "sync_frames", "sync_recovery", "database_frames", "database_selections"]);
const refreshTables = new Set([...dispatchTables, "download_pages"]);

// A page can still be selected after a move or a replacement of the source
// that authorized the original response. Don't carry a result across grants.
function sameTarget(data: DownloadData, live: DownloadData, id: string) {
  if (data === live) return true;
  const before = data.catalog.get(id);
  const after = live.catalog.get(id);
  return (
    !!before &&
    !!after &&
    data.session === live.session &&
    data.generation === live.generation &&
    bodyKind(before) === bodyKind(after) &&
    !live.restrictedSurfaces?.has(id) &&
    data.projectionGrants.get(id) === live.projectionGrants.get(id) &&
    before.kind === after.kind &&
    (before.kind !== "database" || JSON.stringify(before) === JSON.stringify(after)) &&
    (before.kind !== "row" || (before.parentId === after.parentId && before.workspaceId === after.workspaceId))
  );
}

// A Document's body, or a refusal of it, answers for the place, role and version the page had when it was asked, and a
// refusal can lock unsent edits. Its files don't: the manifest and each range are authorized again as they are sent, and
// a pin of the page itself keeps them through a move.
function sameDocumentTarget(data: DownloadData, live: DownloadData, id: string) {
  if (data === live) return true;
  if (!sameTarget(data, live, id)) return false;
  const before = data.catalog.get(id)!;
  const after = live.catalog.get(id)!;
  return (
    bodyKind(before) !== "document" ||
    (before.workspaceId === after.workspaceId && before.parentId === after.parentId && before.role === after.role && before.editVersion === after.editVersion)
  );
}

const sameJobTarget = (job: FetchJob, data: DownloadData, live: DownloadData) =>
  (job.kind === "body" ? sameDocumentTarget : sameTarget)(data, live, job.page.id);

function sameRefreshTarget(data: DownloadData, live: DownloadData, id: string) {
  const before = data.stored.get(id);
  const after = live.stored.get(id);
  return (
    !!before &&
    !!after &&
    before.generation === after.generation &&
    before.kind === after.kind &&
    before.version === after.version &&
    before.checkedAt === after.checkedAt &&
    before.wantedVersion === after.wantedVersion &&
    before.manifestDue === after.manifestDue &&
    sameDocumentTarget(data, live, id)
  );
}

const currentAsset = `NOT (${missingPdf})
  AND (p.kind <> 'file' OR p.version NOT GLOB 'pdf:*' OR a.asset_id IS NOT p.required_assets->>0 OR a.hash = substr(p.version,5,64))`;

const concurrency = 3;
const metadataBatchSize = 48;
/** How long a page that somebody opens waits for a bulk request on its way, before that is given up. */
const readerPatience = 3_000;
/** The background jobs that go together in one request, and how many fit. */
const together = { texts: MOBILE_DOCUMENT_SNAPSHOTS_MAX, lists: MOBILE_ASSET_MANIFEST_BATCH_MAX } as const;
const chunkSize = 1024 * 1024;
const retryBase = 1_000;
const maxBackoff = 5 * 60_000;
const selectionTables = new Set([...dispatchTables, "download_settings", "ink_access"]);
const auditInterval = 7 * 24 * 60 * 60_000;
type Network = "online" | "offline";
/** A Document's downloaded body. */
export type FetchedBody = { bytes: Uint8Array; version: string };
type MetadataWrite = {
  signal: AbortSignal;
  key: string;
  job: Exclude<FetchJob, { kind: "asset" }>;
  /** `applied`: the write is an editing session's, which stores what follows from `body` itself (`EditingHold.store`). */
  write: (tx: WriteTransaction, applied?: boolean) => Task<void>;
  body?: FetchedBody;
};
/**
 * An open page whose update rows changed. `changed`: since the last plan. `unsent`: it had rows still to be sent then, so
 * that more of them ask for nothing. `askedAt`: when the check last asked for is, or was, due.
 */
type WrittenPage = { changed: boolean; unsent: boolean; askedAt: number };
/** Typing makes the queue check an open page for a newer body once in this time at most. */
const writtenCheckAfter = 10_000;

/** An editing session that holds a page (`holdForEditing`). */
export type EditingHold = {
  /** Whether a newer body is stored through `store`: the session has read the page, and stores what it calls for. */
  applies: () => boolean;
  /**
   * Stores a newer body in one write with everything that follows from it: `write` is the queue's part, and returns
   * whether it stored the body. Resolves with that, or with undefined when the session did not apply the body: the queue
   * asks again. Rejects as the queue's own write would.
   */
  store: (body: FetchedBody, write: (tx: WriteTransaction) => Task<boolean>) => Promise<boolean | undefined>;
};
function propertyTarget(job: FetchJob, data: DownloadData, live: DownloadData, plan: ReturnType<typeof planDownloads>) {
  if (job.kind !== "properties") return true;
  const {
    databaseId,
    page: { id },
  } = job;
  const parent = live.catalog.get(databaseId);
  return (
    plan.individual.has(id) &&
    !(plan.roots.has(databaseId) && live.parentRowProperties?.has(id)) &&
    (!live.rowProperties?.has(id) || !!data.rowProperties?.has(id)) &&
    live.catalog.get(id)?.role === data.catalog.get(id)?.role &&
    parent?.kind === "database" &&
    parent.role === data.catalog.get(databaseId)?.role &&
    parent.workspaceId === data.catalog.get(databaseId)?.workspaceId
  );
}

/** What a bulk request brings for one page: a body or a list of files, by the lane. */
type Bulk = { lane: keyof typeof together; gathering: Gathering<BodyRequest, Body | AssetIdentity[]> };

const needsPin = (job: FetchJob) => job.kind === "body" && job.refresh;
class MissingAdapter extends DownloadFailure {}
type Progress = { pageId: string; assetId?: string; bytes: number };
type Geometry = { delta: number; remaining: number };
export type DownloadServices = {
  wire: DownloadWire;
  now: () => number;
  freeBytes: () => Promise<number>;
  randomId: () => string;
  /**
   * Operation IDs (UUIDv7) for the rows a body write journals under a Document's unsent editor rows (`followBody`).
   * Without it, such a body is stored as it comes, and the editing session's build recovers what it hides.
   */
  newId?: () => string;
  network: () => Network;
  account: () => boolean;
  fingerprint?: (path: string) => Promise<FileFingerprint>;
  digest: (path: string) => Promise<{ hash: string; size: number }>;
};

// Include every input to the live grant and effective pin, including a
// projected row or a dependency inherited from a downloaded document.
const inkSelectionTables = new Set([
  "sync_catalog",
  "sync_recovery",
  "sync_frames",
  "database_frames",
  "database_selections",
  "download_settings",
  "download_pins",
  "download_pages",
  "ink_access",
]);

export type InkReadGuard = {
  readonly explicit: boolean;
  readonly closed: Promise<void>;
  isCurrent(): boolean;
  current(): void;
  beforeSend: (() => ReturnType<Replica["prepareDispatch"]>) & { checkAtDispatch: () => void };
  commit(tx: WriteTransaction): Task<void>;
  close(): void;
};

/**
 * The page a change to `download_pages` is about: its key names the page, or the page whose body became unavailable
 * (`unavailable:` and the ID). Undefined for a change to several pages or to none in particular.
 */
function downloadedPage(key: string | undefined): string | undefined {
  if (key?.startsWith("unavailable:")) return key.slice("unavailable:".length);
  return key === "unavailable" || key?.startsWith(attachmentGrantKey) ? undefined : key;
}

export class DownloadQueue {
  private view = emptyView;
  private listeners = new Set<() => void>();
  private running?: Promise<void>;
  private pending = false;
  private stopped = false;
  private detach: () => void;
  private readonly canvases: ReturnType<typeof pdfCanvases>;
  private readonly drafts: ReturnType<typeof cellDraftRetention>;
  private timer?: ReturnType<typeof setTimeout>;
  private abort?: AbortController;
  private data?: DownloadData;
  private defaultBudgetBytes?: number;
  private budget?: number;
  private seed = true;
  private hasSurfaceDownload = true;
  private dismissedCopies = new Set<string>();
  private pageJobs = new Map<string, Set<AbortController>>();
  private readers = new ReaderScopes((released) => {
    if (released && !this.plan?.pinned.has(released)) {
      for (const controller of this.pageJobs.get(released) ?? []) controller.abort();
    }
    this.readersChanged?.();
    this.invalid = true;
    this.wake();
  });

  private reconcileAfter = -Infinity;
  private refreshDue = new Map<string, number>();
  /** Open pages whose update rows changed while the reader showed them (`checkWritten`). */
  private written = new Map<string, WrittenPage>();
  /** Pages an editing session holds, with the number of holds: their routine refresh is the session's. */
  private editing = new Map<string, number>();
  /** Per held page, its sessions (`holdForEditing`): a newer body is stored through one that applies it itself. */
  private holds = new Map<string, Set<EditingHold>>();
  /** The layered reads of pages with editor rows (`readShownDocument`), dropped as their rows, body or access change. */
  private readonly shown = new ShownCache();
  private invalid = true;
  private recheckingProjection = false;
  private selectionRevision = 0;
  private projectionRevocation = 0;
  private plannedRevision = -1;
  private publishedRevision = -1;
  private lastPlanChange = 0;
  private inkInterruption = 0;
  private revoked = new Set<string>();
  private pendingAttachmentGrants = new Set<string>();
  private revocationCount = 0;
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
  private readonly lanes: Lanes;
  /** When the first of the jobs that wait for their lane can go on. */
  private laneOpens = Infinity;
  /** Pages a bulk answer can't carry: they are asked for by themselves. */
  private readonly notInBulk = new Set<string>();
  /** While a bulk request is on its way: somebody opened a page or closed one. */
  private readersChanged?: () => void;
  private reconnected = false;
  private statusListeners = new Set<() => void>();
  private documentAccessVersions = new Map<string, number>();
  /** How often a page's body was fetched again under the version it had (`readAgain`): its name alone does not tell them apart. */
  private readonly fetchedAgain = new Map<string, number>();
  /**
   * Pages last read with their unsent rows, or without them while the catalog awaits a grant check. A reader reads the
   * first again as a check begins, and the second as a catalog is written.
   */
  private readonly unsentRead = new Map<string, "shown" | "withheld">();

  documentAccessVersion(pageId: string) {
    return this.documentAccessVersions.get(pageId) ?? 0;
  }

  constructor(
    private readonly replica: Replica,
    private readonly services: DownloadServices,
  ) {
    this.lanes = new Lanes(services.now);
    this.drafts = cellDraftRetention(replica);
    this.canvases = pdfCanvases(replica);
    const retentionChanged = () => {
      this.invalid = true;
      this.wake();
    };
    const detachDrafts = this.drafts.subscribe(retentionChanged);
    const detachCanvases = this.canvases.subscribe(retentionChanged);
    const detachReplica = replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => table === "database_selections" && (!key || key.startsWith('["unavailable",')))) this.projectionRevocation++;
      const frames = changes.some(({ table }) => table === "sync_frames");
      if (frames) this.seed = true;
      let documentAccessChanged = false;
      for (const { table, key } of changes) {
        if (table === "document_updates" && key && this.readers.current.get(key) === "auto") {
          const page = this.written.get(key);
          if (page) page.changed = true;
          else this.written.set(key, { changed: true, unsent: false, askedAt: -Infinity });
        }
        if (table === documentEditHolds && key) {
          this.documentAccessVersions.set(key, this.documentAccessVersion(key) + 1);
          documentAccessChanged = true;
        }
        if (table === "sync_catalog") {
          const checking = key === "reset";
          if (checking) this.shown.drop();
          for (const [page, unsent] of this.unsentRead) {
            if (checking !== (unsent === "shown")) continue;
            this.unsentRead.delete(page);
            this.documentAccessVersions.set(page, this.documentAccessVersion(page) + 1);
            documentAccessChanged = true;
          }
        }
        // A layered read holds page text: it goes with the rows or body it came from, and with the page's access.
        if (table === "document_updates" || table === "document_edits" || table === documentEditHolds) this.shown.drop(key);
        else if (table === "download_pages") this.shown.drop(downloadedPage(key));
        else if (table === "download_settings" && key?.startsWith("grant:")) this.shown.drop(key.slice("grant:".length));
      }
      if (documentAccessChanged) for (const listener of this.listeners) listener();
      const covers = changes.flatMap(({ table, key }) => ((table === "sidebar_revisions" || table === "database_page_files") && key ? [key] : []));
      if (covers.length) void this.coverChanged(covers);
      // Remember revocations even when the page returns before a worker can
      // commit. Retire the purged copy from the published snapshot immediately.
      const lost = new Set<string>();
      const previousPending = this.pendingAttachmentGrants.size;
      for (const { table, key } of changes) {
        if (table === "download_pages" && key?.startsWith(attachmentGrantKey)) {
          for (const id of JSON.parse(key.slice(attachmentGrantKey.length)) as string[]) this.pendingAttachmentGrants.add(id);
        }
        if (table !== "download_settings" || !key?.startsWith("grant:")) continue;
        const id = key.slice("grant:".length);
        lost.add(id);
        this.revoked.add(id);
        this.refreshDue.delete(id);
        this.revocationCount++;
        this.selectionRevision++;
      }
      let retired = this.retireCopies(lost) || this.pendingAttachmentGrants.size !== previousPending;
      // A PDF identity can change while an unrelated transfer delays the next
      // planning snapshot. Retire the old match until SQLite confirms it again.
      const identities = changes.filter(({ table }) => table === "file_ink_reads");
      const identityChanged = identities.length > 0 && (this.view.supportedBodies.has("file") || this.supportsBody("file"));
      if (identityChanged) {
        for (const page of this.data?.stored.values() ?? []) {
          if (!page.fileIdentityMatches || !identities.some(({ key }) => !key || key === page.id)) continue;
          page.fileIdentityMatches = false;
          retired = true;
        }
      }
      // Notifications run in commit order before the next writer starts.
      // Byte progress and owner bookkeeping cannot change selection. Avoid
      // rereading the account on every asset or batch of a large space pin.
      const planChanged =
        frames ||
        changes.some(
          ({ table }) =>
            table === "download_pins" ||
            table === "database_frames" ||
            table === "database_selections" ||
            table === documentEditHolds ||
            table === "ink_access" ||
            (table === "download_pages" && (this.plan?.required.size || this.plan?.fetch.length === 0)),
        );
      if (planChanged || changes.some(({ table }) => table === "sync_catalog")) this.selectionRevision++;
      if (planChanged) this.lastPlanChange = this.selectionRevision;
      const reset = changes.some(({ table, key }) => table === "download_settings" && key === "reset");
      if (
        changes.some(
          ({ table, key }) =>
            table === "sync_recovery" ||
            (table === "sync_catalog" && key === "reset") ||
            (table === "download_settings" && key !== "audit" && !key?.startsWith("grant:")),
        )
      )
        this.inkInterruption++;
      // A stalled worker must not leave row titles or IDs on screen after
      // the granting projection disappears. Only a fresh plan can restore them.
      const projection = this.data;
      if (
        projection &&
        (projection.projectionGrants.size || projection.rowProperties?.size) &&
        !this.recheckingProjection &&
        changes.some(
          ({ table, key }) =>
            table === "database_frames" ||
            table === "sync_recovery" ||
            (table === "database_selections" && (!key || key.startsWith('["unavailable",'))) ||
            (table === "sync_catalog" && key === "reset") ||
            (table === "sync_frames" &&
              (!key || (key.startsWith("page:") && (projection.projectionGrants.has(key.slice(5)) || projection.rowProperties?.has(key.slice(5)))))),
        )
      ) {
        this.recheckingProjection = true;
        retired = true;
      }
      if (retired && !reset && this.accountAllowed() && this.view.paused !== "account" && !this.replica.restoredFromBackup) {
        if (this.recheckingProjection && projection && !projection.blocked) {
          const catalog = new Map([...projection.catalog].filter(([, frame]) => !frame.retentionOnly));
          const pending = {
            ...projection,
            catalog,
            pins: projection.pins.filter((pin) => pin.kind !== "page" || catalog.has(pin.id)),
            databaseRows: undefined,
            retainedRows: new Set([...(projection.retainedRows ?? [])].filter((id) => catalog.has(id))),
            rowProperties: new Set<string>(),
          };
          this.setView(downloadView(pending, planDownloads(pending), this.view, this.progress.values(), this.pendingAttachmentGrants));
        } else this.publish();
      }
      if (reset) this.readers.finish(this.view, "account");
      // A purge can make a page pin dormant. Its own work is fenced above.
      if (reset || changes.some(({ table, key }) => table === "download_pins" && (!key || !lost.has(key)))) {
        this.abort?.abort();
        this.invalid = true;
        this.wake();
      }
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
        identityChanged ||
        documentAccessChanged ||
        this.revoked.size ||
        changes.some(
          ({ table }) =>
            table === "sync_recovery" ||
            table === "ink_access" ||
            table === "file_ink_reads" ||
            retentionTables.has(table) ||
            // SQLite trigger updates to download_pages have no separate notification.
            ((table === "surface_ink_heads" || table === "surface_ink_items" || table === "surface_ink_cursors") && this.hasSurfaceDownload) ||
            table === "database_frames" ||
            table === "database_selections" ||
            table === "replica_metadata",
        )
      ) {
        this.invalid = true;
        this.wake();
      }
    });
    this.detach = () => {
      detachDrafts();
      detachCanvases();
      detachReplica();
    };
  }

  // Read-only, on-demand presentation data for Offline settings.
  settingsSource = () => settingsSource(this.replica, () => this.accountAllowed() && !this.replica.restoredFromBackup);

  supportsBody = (kind: BodyKind) => {
    const adapter = this.services.wire.bodies.get(kind);
    return !!adapter && !adapter.originalOnly && kind !== "unsupported";
  };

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

  private retireCopies(lost: ReadonlySet<string>) {
    const data = this.data;
    if (!data || !lost.size) return false;
    const stored = new Map(data.stored);
    let retired = false;
    for (const id of lost) retired = stored.delete(id) || this.view.pages.has(id) || retired;
    for (const [key, progress] of this.progress) {
      if (lost.has(progress.pageId)) retired = this.progress.delete(key) || retired;
    }
    if (retired) this.data = { ...data, stored };
    return retired;
  }

  private publish(throttle = false) {
    const time = performance.now();
    if (throttle && time - this.lastProgress < 100) return;
    this.lastProgress = time;
    if (!this.data || this.stopped || this.recheckingProjection) return;
    this.setView(
      downloadView(
        this.data,
        this.plan ?? planDownloads(this.data),
        {
          catalogSpaces: this.data.catalogSpaces,
          settings: this.data.settings,
          budget: this.budget ?? 0,
          paused: this.pause,
          error: this.error ?? (this.lanes.troubled ? "network" : undefined),
        },
        this.progress.values(),
        this.pendingAttachmentGrants,
      ),
    );
  }

  private schedule(at: number) {
    at = Math.min(at, this.laneOpens);
    if (at >= noRetry || this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.wake(), Math.max(50, Math.min(2_147_483_647, at - this.services.now())));
  }

  private accountAllowed() {
    return !this.stopped && this.services.account();
  }

  private networkPause(): Pause | undefined {
    if (!this.accountAllowed() || this.data?.blocked) return "account";
    const path = this.services.network();
    if (path === "offline") return "offline";
  }

  /** Share the live path and account policy with explicit foreground requests. */
  foregroundPause = (): Pause | undefined => {
    if (!this.data || this.replica.restoredFromBackup) return "account";
    return this.networkPause();
  };

  canReadProjection = (replica: Replica) => replica === this.replica && !this.foregroundPause();

  environmentChanged = () => {
    const wasOffline = this.pause === "offline";
    this.pause = this.networkPause();
    if (wasOffline && !this.pause) {
      this.lanes.reopen();
      this.reconnected = true;
    }
    if (!this.pause) for (const [id, mode] of this.readers.current) if (mode === "auto") this.refreshDue.set(id, 0);
    if (this.pause) {
      this.inkInterruption++;
      this.abort?.abort();
      this.progress.clear();
      this.readers.finish(this.view, this.pause);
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
    this.shown.drop();
    this.setView(emptyView);
  }

  private async loop() {
    while (this.pending && !this.stopped) {
      this.pending = false;
      this.abort = undefined;
      try {
        await this.pass();
        this.error = undefined;
      } catch (error) {
        this.invalid = true;
        if (error instanceof DownloadFenced || this.stopped) continue;
        this.error = reasonFor(error, false);
        this.readers.finish(this.view, this.error);
        this.publish();
        this.schedule(this.services.now() + Math.max(retryBase, error instanceof ConnectionError ? (error.details.retryAfterMs ?? 0) : 0));
      }
    }
  }

  private get selectionChanged() {
    return this.selectionRevision !== this.plannedRevision;
  }

  private readData(now: number) {
    return this.replica.readSnapshot((tx) => readData(tx, now, this.drafts.current, this.readers.current, this.canvases.current));
  }

  /**
   * Makes the open pages whose rows changed since the last plan due: as something is typed into a page whose rows were
   * all sent, and once the server has them all again, when the body can catch up. Nothing in between: a check for every
   * keystroke used up the requests a minute that the text itself needs to leave (the README, "The page that is typed
   * into"). A page is asked for once in `writtenCheckAfter` at most.
   */
  private checkWritten(unsent: ReadonlySet<string>, now: number) {
    for (const [id, page] of this.written) {
      if (this.readers.current.get(id) !== "auto") {
        this.written.delete(id);
        continue;
      }
      if (!page.changed) continue;
      const waited = page.unsent;
      page.changed = false;
      page.unsent = unsent.has(id);
      if (waited && page.unsent) continue;
      // A check still to come sees this change too.
      page.askedAt = page.askedAt > now ? Math.min(page.askedAt, now + writtenCheckAfter) : Math.max(now, page.askedAt + writtenCheckAfter);
      this.refreshDue.set(id, Math.min(this.refreshDue.get(id) ?? Infinity, page.askedAt));
    }
  }

  private async pass() {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) {
      this.readers.finish(this.view, "account");
      this.setView({ ...emptyView, paused: "account" });
      if (this.accountAllowed()) this.schedule(this.services.now() + retryBase);
      return;
    }
    const now = this.services.now();
    this.laneOpens = Infinity;
    if (this.reconnected && !this.networkPause()) {
      this.reconnected = false;
      await this.forgiveNetwork();
      this.invalid = true;
    }
    const supportedBodies = new Set<BodyKind>();
    for (const kind of this.services.wire.bodies.keys()) if (this.supportsBody(kind)) supportedBodies.add(kind);
    const previous = this.data?.supportedBodies;
    if (!previous || previous.size !== supportedBodies.size || [...supportedBodies].some((kind) => !previous.has(kind))) this.invalid = true;
    const clockWentBack = !!this.data && now < this.data.now;
    if (clockWentBack) this.reconcileAfter = -Infinity;
    const replan = this.invalid || !this.data || !this.plan || clockWentBack || now >= this.plan.next;
    this.invalid = false;
    if (replan) {
      this.plannedRevision = this.selectionRevision;
      this.revoked.clear();
      this.revocationCount = 0;
      // A foreground commit can race the first snapshot of a newly downloaded page.
      this.hasSurfaceDownload = true;
    }
    const data = replan ? await this.readData(now) : this.data!;
    const unsent = replan && this.written.size ? await this.replica.readSnapshot(unsentDocuments) : undefined;
    this.gate ??= await this.replica.readSnapshot(downloadGate);
    // A snapshot opened before a purge must never replace its invalidation.
    if (this.invalid) return;
    // The writer's pending grants are now in the snapshot.
    if (replan) this.pendingAttachmentGrants.clear();
    data.supportedBodies = supportedBodies;
    data.acquireRowProperties = !!this.services.wire.bodies.get("database")?.rowProperties;
    data.now = now;
    // Deadlines belong to the checked version and grant. Validate them against
    // the next planning snapshot before reuse, even if this pass exits early.
    if (replan && this.data) {
      // The check that typing asked for stays: a row changes on the server as its text arrives there, and the body with it.
      for (const [id, due] of this.refreshDue) if (!sameRefreshTarget(this.data, data, id) && this.written.get(id)?.askedAt !== due) this.refreshDue.delete(id);
    }
    if (this.data?.generation && (data.generation !== this.data.generation || data.session !== this.data.session)) this.readers.finish(this.view, "account");
    if (this.data) for (const [id, mode] of this.readers.current) {
      if (mode === "auto" && !this.data.stored.get(id)?.version && data.stored.get(id)?.version) {
        this.refreshDue.set(id, now + refreshAfter);
      }
    }
    if (unsent) this.checkWritten(unsent, now);
    this.data = data;
    if (replan && this.selectionRevision === this.plannedRevision) {
      this.hasSurfaceDownload = [...data.stored.values()].some((state) => state.version?.startsWith("surface:"));
    }
    const previousPause = this.pause;
    this.pause = this.networkPause();
    if (data.locked || !this.accountAllowed()) {
      this.readers.finish(this.view, "account");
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
    this.publishedRevision = this.plannedRevision;
    if (replan && !this.invalid) this.recheckingProjection = false;
    if (replan) for (const id of this.refreshDue.keys()) if (!plan.pinned.has(id) && data.readers?.get(id) !== "auto") this.refreshDue.delete(id);
    if (data.blocked) {
      this.readers.finish(this.view, "account");
      this.publish();
      return;
    }
    if (plan.remove.length || plan.abandonedStages.length || plan.removeRowProjections.length) {
      await this.evict(data, undefined, function* (tx, _live, plan) {
        yield* removePages(
          tx,
          plan.remove.map(({ id }) => id),
        );
        if (plan.removeRowProjections.length)
          yield* tx.run(
            { table: "database_selections" },
            "DELETE FROM database_selections WHERE download_owned = 1 AND viewed_order = 0 AND row_scope IN (SELECT value FROM json_each(?))",
            [JSON.stringify(plan.removeRowProjections)],
          );
        if (plan.abandonedStages.length) {
          const stages = [JSON.stringify(plan.abandonedStages)];
          yield* tx.run({ table: "download_gc" }, "INSERT OR IGNORE INTO download_gc SELECT 'stage', value FROM json_each(?)", stages);
          yield* tx.run(
            { table: "download_assets" },
            "UPDATE download_assets SET stage = NULL, staged_bytes = 0 WHERE stage IN (SELECT value FROM json_each(?))",
            stages,
          );
        }
      });
      this.invalid = this.pending = true;
    }
    if (replan) await this.collect();
    if (!this.audit && (this.nextAudit ?? 0) <= now) this.integrityCheck(false);
    if (this.pending || !this.accountAllowed()) {
      // A network change can wake the queue between reading a new plan
      // and publishing it. The next pass must publish that change.
      if (replan) this.invalid = true;
      return;
    }

    const waiting = (reason: Reason, pinnedOnly = false) =>
      [...data.stored.values()].some(
        (page) =>
          (pinnedOnly ? plan.pinned : plan.selected).has(page.id) &&
          (page.reason === reason ||
            (plan.individual.has(page.id) && !data.rowProperties?.has(page.id) && page.properties?.reason === reason) ||
            page.assets.some((asset) => asset.reason === reason)),
      );
    const lowSpace =
      !this.pause &&
      (plan.fetch.length > 0 || waiting("free_space") || this.view.paused === "free_space") &&
      (await this.services.freeBytes()) <= freeSpaceFloor;
    const networkBlocked = !!this.pause;
    // Work whose lane is closed waits for it: the rest goes on, and an open page has its own way.
    const hashes = new Set<string>();
    const tasks: FetchJob[] = [];
    if (!networkBlocked) {
      for (const job of plan.fetch) {
        const { lane, paced } = this.laneOf(job, data);
        const opens = lane && this.lanes.next(lane, paced);
        if (opens) {
          this.laneOpens = Math.min(this.laneOpens, opens);
          continue;
        }
        if (job.kind === "asset" && job.asset.hash) {
          if (hashes.has(job.asset.hash)) continue;
          hashes.add(job.asset.hash);
        }
        tasks.push(job);
      }
      tasks.sort(
        (a, b) =>
          Number(data.readers?.get(b.page.id) === "auto") - Number(data.readers?.get(a.page.id) === "auto") ||
          Number(plan.pinned.has(b.page.id)) - Number(plan.pinned.has(a.page.id)) ||
          (data.visits.get(b.page.id)?.at ?? 0) - (data.visits.get(a.page.id)?.at ?? 0),
      );
    }
    if (!this.pause && (lowSpace || waiting("free_space"))) this.pause = "free_space";
    if (!this.pause && waiting("budget", true)) this.pause = "budget";
    this.error = undefined;
    if (replan || previousPause !== this.pause) this.publish();
    this.schedule(Math.min(plan.next, reconcileDue ? this.reconcileAfter : Infinity, this.nextAudit ?? Infinity, lowSpace ? now + 15_000 : Infinity));
    if (this.pending || !this.accountAllowed()) return;
    this.readers.finish(this.view, networkBlocked || lowSpace ? this.pause : undefined, (id) => {
      const page = data.stored.get(id);
      const retry = plan.fetch.some((job) => {
        if (job.page.id !== id) return false;
        if (job.kind === "asset") return !!job.asset.reason;
        return job.kind === "body" || !!page?.manifestReason;
      });
      if (retry) return "retry";
      if (
        page?.kind === "file" &&
        page.version === "file" &&
        !supportedBodies.has("file") &&
        page.manifest &&
        !page.reason &&
        page.assets.length &&
        page.assets.every((asset) => asset.verified && !asset.grantPending)
      )
        return "original";
    });
    const cache = [...this.readers.current].flatMap(([id, mode]) =>
      mode === "auto" && !this.dismissedCopies.has(id) && data.stored.get(id)?.cached === false && this.view.pages.get(id)?.readiness.status === "ready" ? [id] : [],
    );
    if (cache.length) {
      const current = this.readers.current;
      const check = (): undefined => {
        if (current !== this.readers.current || !this.accountAllowed() || cache.some((id) => this.dismissedCopies.has(id))) throw new DownloadFenced();
      };
      await this.replica.write(function* (tx) {
        yield* fence(tx, data.generation);
        check();
        guardCommit(tx, check);
        yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET cached = 1 WHERE page_id IN (SELECT value FROM json_each(?))",
          [JSON.stringify(cache)]);
      });
      this.pending = this.invalid = true;
      return;
    }
    if (networkBlocked || lowSpace || this.pending) return;

    const controller = new AbortController();
    this.abort = controller;
    const signal = controller.signal;
    if (tasks.length) {
      this.evicted.clear();
      this.consumed = this.view.account.used;
      // Once for the pass: a page that got its text by itself could go in bulk again.
      const bulk = { texts: [] as FetchJob[], lists: [] as FetchJob[] };
      const metadata: FetchJob[] = [];
      for (const job of tasks) {
        const { lane } = this.laneOf(job, data);
        if (lane === "texts" || lane === "lists") bulk[lane].push(job);
        else if (job.kind !== "asset") metadata.push(job);
      }
      const assets = tasks.filter((job) => job.kind === "asset");
      const interrupted = () => signal.aborted || this.selectionChanged || this.readerWaits(data);
      for (let offset = 0; offset < metadata.length && !interrupted(); offset += metadataBatchSize) {
        const batch: MetadataWrite[] = [];
        await this.workers(metadata.slice(offset, offset + metadataBatchSize), data, signal, (job) => this.work(job, data, signal, batch));
        await this.saveMetadata(batch, data, signal);
      }
      for (const kind of ["texts", "lists"] as const) {
        const jobs = bulk[kind];
        while (jobs.length && !interrupted() && !this.lanes.next(kind))
          await this.together(kind, jobs.splice(0, this.lanes.batch(kind, together[kind])), data, signal);
      }
      if (!interrupted()) await this.workers(assets, data, signal, (job) => this.work(job, data, signal));
      this.invalid = true;
      if (!signal.aborted && this.accountAllowed()) this.pending = true;
    } else {
      // A page an editing session holds is left out, however due: the session probes it, and the last hold's release
      // makes it due again (`holdForEditing`). While the page's edits are locked no session probes it, and it can still
      // be read.
      const locked = new Set(this.editing.size ? (await this.replica.readSnapshot(readHeldDocuments)).map(({ page_id }) => page_id) : []);
      const selected = [...plan.pinned, ...[...this.readers.current].filter(([, mode]) => mode === "auto").map(([id]) => id)];
      await this.refresh(data, new Set(selected.filter((id) => !this.editing.has(id) || locked.has(id))), signal);
    }
  }

  /** The allowance a job's requests count in, if it is one that many pages share. `paced`: work of the background. */
  private laneOf(job: FetchJob, data: DownloadData): { lane?: Lane; paced: boolean } {
    const { id } = job.page;
    const mode = data.readers?.get(id);
    const paced = mode !== "auto" && mode !== "load";
    if (job.kind === "asset") return { lane: "files", paced };
    const bulk = paced && !!this.services.wire.bulk;
    if (job.kind === "manifest") return { lane: bulk ? "lists" : "list", paced };
    if (job.kind === "body" && job.kindOfBody === "document") return { lane: bulk && !this.notInBulk.has(id) ? "texts" : paced && this.services.wire.bulk ? "alone" : "text", paced };
    return { paced };
  }

  /** Somebody opened a page after this pass was planned: it goes before what is left of the background's work. */
  private readerWaits(data: DownloadData) {
    if (data.readers === this.readers.current) return false;
    for (const [id, mode] of this.readers.current) {
      const before = data.readers?.get(id);
      if ((mode === "auto" || mode === "load") && before !== "auto" && before !== "load") return true;
    }
    return false;
  }

  /** Asks for the bodies or the lists of files of several pages in one request, and stores them in one write. */
  private async together(lane: keyof typeof together, jobs: FetchJob[], data: DownloadData, signal: AbortSignal) {
    const bulk = this.services.wire.bulk!;
    const batch: MetadataWrite[] = [];
    // A slow connection can need most of a minute for one answer. A page that somebody opens doesn't wait for that long.
    const request = new AbortController();
    const stop = () => request.abort();
    signal.addEventListener("abort", stop);
    let patience: ReturnType<typeof setTimeout> | undefined;
    this.readersChanged = () => {
      if (this.readerWaits(data)) patience ??= setTimeout(stop, readerPatience);
    };
    const gathering: Bulk["gathering"] = new Gathering(jobs.length, async (requests) => {
      const sent = this.services.now();
      const checkAtDispatch = () => {
        for (const { beforeSend } of requests) beforeSend?.checkAtDispatch?.();
        this.lanes.take(lane);
      };
      // Not `beforeSend` of each: it would read the account's selection once for every page.
      const beforeSend = Object.assign(() => undefined, { checkAtDispatch });
      try {
        const answers: Map<string, Body | AssetIdentity[] | Error> =
          lane === "texts" ? await bulk.documents(requests, request.signal, beforeSend) : await bulk.manifests(requests, request.signal, beforeSend);
        this.lanes.answered(lane);
        this.lanes.delivered(lane, requests.length, this.services.now() - sent);
        return answers;
      } catch (error) {
        if (signal.aborted) throw error;
        if (request.signal.aborted) throw new LaneClosed();
        // What is wrong with one page stands beside its ID in an answer, so a refusal here is about the request. A page
        // must not take it for its own: a 403 or 404 there locks its unsent text.
        const refused = error instanceof ConnectionError && [400, 403, 404, 405].includes(error.details.status ?? 0);
        if (!refused && !isPassing(error)) throw error;
        this.lanes.failed(lane, error);
        if (error.code === "timeout") {
          this.lanes.tooLong(lane, requests.length);
          // One page alone takes too long: it waits as after any failure of its own, and the others go first.
          if (requests.length === 1) throw error;
        }
        throw new LaneClosed();
      }
    });
    const results = await Promise.allSettled(jobs.map((job) => this.work(job, data, signal, batch, { lane, gathering })));
    clearTimeout(patience);
    this.readersChanged = undefined;
    signal.removeEventListener("abort", stop);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    await this.saveMetadata(batch, data, signal);
  }

  /** The connection was away: what failed for that reason is asked for at once, not after the wait it had come to. */
  private forgiveNetwork() {
    return this.replica
      .write(function* (tx) {
        yield* fence(tx);
        yield* forgetFailures(tx, "= 'network'");
      })
      .catch((error: unknown) => {
        if (!(error instanceof DownloadFenced)) throw error;
      });
  }

  private async workers<T>(tasks: T[], data: DownloadData, signal: AbortSignal, work: (job: T) => Promise<void>) {
    let next = 0;
    const worker = async () => {
      // Finish the active jobs and publish still-selected results. The next
      // pass rebuilds the remaining queue from the new roots and edges.
      while (!signal.aborted && !this.selectionChanged && !this.readerWaits(data) && this.accountAllowed() && this.services.network() !== "offline" && next < tasks.length)
        await work(tasks[next++]!);
    };
    const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
    for (const result of workers) if (result.status === "rejected") throw result.reason;
  }

  // Rebuild roots and dependency edges under the writer lock. A pin, source
  // projection or workspace can change while a response is in flight. Closing
  // the last pane is synchronous, so also fence the final native COMMIT.
  private liveSelection = (tx: WriteTransaction, generation: string, guard: () => void, fresh = false) => {
    const readers = this.readers.current;
    const clock = () => this.services.now();
    const now = clock();
    const data = this.data!;
    const current = !fresh && !this.selectionChanged && readers === data.readers && (data.dormantExpiry ?? Infinity) > now ? this.plan : undefined;
    return (function* () {
      guard();
      yield* fence(tx, generation, undefined, data.session);
      const live = current ? data : yield* readData(tx, now, undefined, readers);
      guardCommit(tx, () => {
        guard();
        if ((live.dormantExpiry ?? Infinity) <= clock()) throw new DownloadFenced();
      });
      if (fresh && live.settings.budget !== data.settings.budget) throw new DownloadFenced();
      return { ...(current ?? planDownloads(live)), live };
    })();
  };

  private async saveMetadata(batch: MetadataWrite[], data: DownloadData, signal: AbortSignal, staged = false) {
    try {
      if (!batch.length || signal.aborted) return;
      const guard = this.guard({ pageId: "", generation: data.generation, signal });
      const { evicted, revoked, liveSelection, held, budget } = this;
      const getRevocationCount = () => this.revocationCount;
      const session = ({ body, job }: MetadataWrite) => (body ? this.session(job.page.id) : undefined);
      /** `applied`: the bodies a session has to apply, left out of the queue's own write. None: the write is the session's. */
      const transaction = (entries: readonly MetadataWrite[], applied?: MetadataWrite[]) =>
        function* (tx: WriteTransaction): Task<string[]> {
          const plan = yield* liveSelection(tx, data.generation, guard, staged);
          const { selected, pinned, roots, live } = plan;
          const accepted: string[] = [];
          const [settings] = yield* tx.all<{ grant_epoch: number }>("SELECT grant_epoch FROM download_settings");
          // A feature stage can span grants. It needs the exact epoch. For
          // page-local metadata allow only known revocations on other pages.
          if (settings?.grant_epoch !== data.grantEpoch + (staged ? 0 : getRevocationCount())) return accepted;
          for (const entry of entries) {
            const { key, job, write, signal: pageSignal } = entry;
            if (pageSignal.aborted) continue;
            if (revoked.has(job.page.id) || ((job.kind === "manifest" || job.kind === "properties") && revoked.size)) continue;
            if (!propertyTarget(job, data, live, plan)) continue;
            if (needsPin(job) && !pinned.has(job.page.id)) continue;
            if (job.page.kind === "database" && (!roots.has(job.page.id) || revoked.size)) continue;
            if (evicted.has(job.page.id) || !selected.has(job.page.id) || !sameJobTarget(job, data, live)) continue;
            // A foreground read may have grown another source after reservation.
            // Under the writer lock count its live bytes and all pending growth.
            if (staged && (held.get(key)?.delta ?? 0) > 0) {
              let used = downloadView(live, plan, { catalogSpaces: live.catalogSpaces, settings: live.settings, budget: budget! }, []).account.used;
              for (const reservation of held.values()) used += Math.max(0, reservation.delta);
              if (used > budget!) throw new DownloadFailure("budget", false, held.get(key)!.remaining);
            }
            // A session has read the page since: what this body calls for is made on the body it replaces.
            if (applied && session(entry)) {
              applied.push(entry);
              continue;
            }
            const state = data.stored.get(job.page.id);
            try {
              // Validate the frame before replacing the old row.
              yield* fence(tx, data.generation, job.page.id);
            } catch (error) {
              if (!(error instanceof DownloadFenced)) throw error;
              continue;
            }
            // Once a mutation starts, even a fence from a feature must roll back.
            if (state && (state.generation !== data.generation || state.kind !== bodyKind(job.page))) yield* removePage(tx, job.page.id);
            yield* ensurePage(tx, job.page, data.generation);
            yield* write(tx, !applied);
            accepted.push(key);
          }
          guard();
          return accepted;
        };
      let accepted: string[] = [];
      const consume = () => {
        for (const key of accepted) this.consumed += this.held.get(key)?.delta ?? 0;
        for (const { key, job, body } of batch) {
          const { id } = job.page;
          if (body && accepted.includes(key) && data.stored.get(id)?.version === body.version)
            this.fetchedAgain.set(id, (this.fetchedAgain.get(id) ?? 0) + 1);
        }
      };
      let rest: readonly MetadataWrite[] = batch;
      while (rest.length) {
        const applied = rest.filter(session);
        const own = applied.length ? rest.filter((entry) => !applied.includes(entry)) : rest;
        if (own.length) {
          accepted = await this.replica.write(transaction(own, applied));
          consume();
        }
        const again: MetadataWrite[] = [];
        for (const entry of applied) {
          accepted = [];
          const stored = await session(entry)?.store(entry.body!, function* (tx) {
            accepted = yield* transaction([entry])(tx);
            return accepted.length > 0;
          });
          if (stored) consume();
          else if (stored === undefined) again.push(entry);
        }
        rest = again;
      }
    } finally {
      for (const { key } of batch) this.held.delete(key);
    }
  }

  /** The editing session a newer body of the page is stored through, if any (`EditingHold.applies`). */
  private session(pageId: string) {
    for (const hold of this.holds.get(pageId) ?? []) if (hold.applies()) return hold;
    return undefined;
  }

  private async collect() {
    if (this.accountAllowed()) await finishSearchPurges(this.replica);
    const jobs = await this.replica.read<{ kind: "stage" | "blob"; id: string }>("SELECT kind, id FROM download_gc ORDER BY rowid");
    for (const { kind, id } of jobs) {
      if (!this.accountAllowed()) return;
      if (kind === "stage") {
        // A previous run can leave a cleanup job behind. A live stage owner
        // takes responsibility for cleanup, just like owners of shared blobs.
        const [owner] = await this.replica.read(
          `SELECT 1 FROM sync_page_staging WHERE stage_id = ?
           UNION ALL SELECT 1 FROM download_assets WHERE stage = ?
           UNION ALL SELECT 1 FROM replica_blob_publications WHERE stage_id = ? LIMIT 1`,
          [id, id, id],
        );
        if (!this.accountAllowed()) return;
        if (!owner) await this.replica.discardDownloadedStaging(id);
      } else await this.replica.collectBlob(id);
      await this.replica.write(function* (tx) {
        yield* tx.run({ table: "download_gc" }, "DELETE FROM download_gc WHERE kind = ? AND id = ?", [kind, id]);
      });
    }
  }

  // Called under capacity. An asset can finish or release its reservation
  // while reclamation or the disk query is waiting on I/O.
  private async reserve(key: string, pageId: string, delta: number, remaining: number, guard: () => void) {
    guard();
    const over = () => {
      let used = this.consumed;
      // A pending shrink frees nothing until its writer commits.
      for (const reservation of this.held.values()) used += Math.max(0, reservation.delta);
      return used + delta - (this.budget ?? 0);
    };
    if (delta > 0 && over() > 0) {
      await this.reclaimBudget(pageId, over, guard);
      guard();
      if (over() > 0) throw new DownloadFailure("budget");
    }
    if (remaining > 0) {
      const free = await this.services.freeBytes();
      guard();
      let needed = freeSpaceFloor + remaining;
      for (const reservation of this.held.values()) needed += reservation.remaining;
      if (needed > free) throw new DownloadFailure("free_space");
    }
    this.held.set(key, { delta, remaining });
  }

  // Both ordinary cleanup and budget eviction must decide and delete in the
  // same writer transaction. A native checkpoint can change between SQL steps.
  private evict<T>(
    data: DownloadData,
    target: string | undefined,
    cleanup: (tx: WriteTransaction, live: DownloadData, plan: ReturnType<typeof planDownloads>) => Task<T>,
  ) {
    const { drafts, canvases, replica, readers: scopes } = this;
    const allowed = () => this.accountAllowed() && !replica.restoredFromBackup;
    return replica.write(function* (tx) {
      if (!allowed()) throw new DownloadFenced();
      yield* fence(tx, data.generation, target);
      const before = drafts.current;
      const readers = scopes.current;
      const views = canvases.current;
      const live = yield* readData(tx, data.now, before, readers, views);
      guardCommit(tx, () => {
        if (!allowed() || before !== drafts.current || readers !== scopes.current || views !== canvases.current) throw new DownloadFenced();
      });
      return yield* cleanup(tx, live, planDownloads(live));
    });
  }

  private async reclaimBudget(target: string, over: () => number, guard: () => void) {
    const data = this.data!;
    const busy = new Set([...this.progress.values()].map(({ pageId }) => pageId));
    for (const key of this.held.keys()) busy.add(JSON.parse(key)[1]);
    const { evicted } = this;
    const outcome = await this.evict(data, target, function* (tx, live, plan) {
      guard();
      guardCommit(tx, () => {
        guard();
      });
      if (!plan.selected.has(target) || live.settings.budget !== data.settings.budget) throw new DownloadFenced();
      const needed = over();
      if (needed <= 0) return;
      const candidates = [...live.stored.values()]
        .filter(({ id }) => id !== target && !busy.has(id) && !evicted.has(id) && !plan.protectedPages.has(id) && !plan.required.has(id))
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
        if (!live.databaseBytes?.has(page.id)) released += page.bodyBytes;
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

  private async work(job: FetchJob, data: DownloadData, batchSignal: AbortSignal, batch?: MetadataWrite[], bulk?: Bulk) {
    const id = job.page.id;
    if (this.plan?.pinned.has(id)) return this.runJob(job, data, batchSignal, batch, bulk);
    const controller = new AbortController();
    const abort = () => controller.abort();
    batchSignal.addEventListener("abort", abort, { once: true });
    const pending = this.pageJobs.get(id) ?? new Set<AbortController>();
    pending.add(controller);
    this.pageJobs.set(id, pending);
    try {
      if (batchSignal.aborted) controller.abort();
      await this.runJob(job, data, controller.signal, batch, bulk);
    } finally {
      batchSignal.removeEventListener("abort", abort);
      pending.delete(controller);
      if (!pending.size) this.pageJobs.delete(id);
    }
  }

  private async runJob(job: FetchJob, data: DownloadData, signal: AbortSignal, batch?: MetadataWrite[], bulk?: Bulk) {
    const pageId = job.page.id;
    const reader = data.readers?.get(pageId);
    // A pane close must be able to fence its own COMMIT without rolling back pinned metadata.
    const isolated = (reader === "auto" || reader === "load") && !this.plan?.pinned.has(pageId);
    const key = JSON.stringify([job.kind, pageId, job.kind === "asset" && job.asset.id]);
    const state = data.stored.get(pageId);
    const request = { pageId, generation: data.generation, signal };
    const allowed = this.guard(request);
    const projectionRevocation = this.projectionRevocation;
    let inkRetired = false;
    const detach =
      job.kind === "body" && job.kindOfBody === "file"
        ? this.replica.subscribe(({ changes }) => {
            inkRetired ||= changes.some((change) => inkInvalidated(change, pageId));
          })
        : undefined;
    const guard = (): undefined => {
      allowed();
      if (inkRetired || (job.kind === "properties" && projectionRevocation !== this.projectionRevocation)) throw new DownloadFenced();
      return undefined;
    };
    const send = this.requestGuard(job, data, guard);
    // The pages of one request go together or not at all: a changed selection makes a new plan.
    const input = { ...request, beforeSend: bulk ? Object.assign(() => send.checkAtDispatch(), { checkAtDispatch: send.checkAtDispatch }) : send };
    let asked = false;
    const ask = bulk && ((request: BodyRequest) => ((asked = true), bulk.gathering.ask(request)));
    const { lane, paced } = this.laneOf(job, data);
    const progress: Progress = { pageId, assetId: job.kind === "asset" ? job.asset.id : undefined, bytes: 0 };
    let replacedPdf = false;
    this.progress.set(key, progress);
    this.publish(true);
    try {
      guard();
      if (this.evicted.has(pageId)) return;
      if (lane && !bulk && job.kind !== "asset") {
        // The lane may have filled or closed since the pass was planned.
        if (this.lanes.next(lane, paced)) return;
        this.lanes.take(lane);
      }
      if (job.kind === "asset") {
        await this.asset(key, input, job.asset, progress, guard, data, paced);
        this.consumed += this.held.get(key)?.delta ?? 0;
      } else if (job.kind === "body") {
        const { write, staged, size, replacement, body } = await this.body(job.kindOfBody, state, input, guard, ask as ((request: BodyRequest) => Promise<Body>) | undefined);
        this.notInBulk.delete(pageId);
        if (lane && !bulk) this.lanes.answered(lane);
        replacedPdf = replacement;
        const entry = { key, job, write, signal, body };
        // Fetch concurrently, but keep the capacity slot through isolated
        // feature COMMIT or rollback. The next worker sees its actual cost.
        await this.capacity.add(async () => {
          try {
            await this.reserve(key, pageId, size - (data.databaseBytes?.get(pageId) ?? state?.bodyBytes ?? 0), size, guard);
          } catch (error) {
            if (error instanceof DownloadFailure) throw new DownloadFailure(error.reason, error.permanent, size);
            throw error;
          }
          // So does a body an editing session applies: a failure to store it is this page's alone.
          if (staged || isolated || (body && this.holds.has(pageId))) await this.saveMetadata([entry], data, signal, staged);
          else batch!.push(entry);
        });
      } else if (job.kind === "properties") {
        const stage = await this.services.wire.bodies.get("database")!.rowProperties!(input, job.databaseId, bodyKind(job.page));
        if (!Number.isSafeInteger(stage.bytes) || stage.bytes <= 0 || stage.bytes > Number.MAX_SAFE_INTEGER - freeSpaceFloor)
          throw new DownloadFailure("integrity");
        const checkedAt = this.services.now();
        const supported = this.supportsBody(bodyKind(job.page));
        function* write(tx: WriteTransaction) {
          guard();
          guardCommit(tx, guard);
          yield* stage.publish(tx);
          yield* tx.run(
            { table: "download_pages", key: pageId },
            `UPDATE download_pages SET properties_checked_at = ?, properties_attempts = 0, properties_retry_at = 0,
               properties_reason = NULL, properties_estimate = 0, copy_pending = max(copy_pending, ?), manifest_due = max(manifest_due, ?),
               manifest_retry_at = CASE WHEN ? THEN 0 ELSE manifest_retry_at END WHERE page_id = ?`,
            [checkedAt, Number(stage.changed), Number(stage.filesChanged), Number(stage.filesChanged), pageId],
          );
          if (stage.changed && !stage.filesChanged && supported) yield* completeCopy(tx, pageId, checkedAt);
        }
        await this.capacity.add(async () => {
          try {
            await this.reserve(key, pageId, stage.bytes - stage.previousBytes, stage.bytes, guard);
          } catch (error) {
            if (error instanceof DownloadFailure) throw new DownloadFailure(error.reason, error.permanent, stage.bytes);
            throw error;
          }
          await this.saveMetadata([{ key, job, write, signal }], data, signal, true);
        });
      } else {
        const entry = { key, job, signal, write: await this.manifest(input, state, guard, ask as ((request: BodyRequest) => Promise<AssetIdentity[]>) | undefined) };
        if (lane && !bulk) this.lanes.answered(lane);
        if (isolated) await this.saveMetadata([entry], data, signal);
        else batch!.push(entry);
      }
    } catch (failure) {
      const error = failure instanceof PdfChanged ? failure.cause : failure;
      replacedPdf ||= failure instanceof PdfChanged;
      if (signal.aborted || !this.accountAllowed() || this.revoked.has(pageId) || error instanceof DownloadFenced || error instanceof LaneClosed) return;
      if (error instanceof NotInBulk) return void this.notInBulk.add(pageId);
      // Too many requests is nothing the page is to blame for. Its whole lane waits, so that no other asks meanwhile.
      const wait = lane && !bulk && error instanceof ConnectionError && isPassing(error) && (error.code === "throttled" || error.details.status === 429);
      if (wait) return this.lanes.failed(lane, error);
      if (job.kind === "body" && job.kindOfBody === "document" && refusedDocumentBody(error) &&
          await this.holdUnavailableDocuments(data, [pageId], signal, job.refresh === true)) return;
      if (bulk && job.kind === "manifest" && error instanceof ConnectionError && error.details.status === 429) {
        // The server still has to read this page's files, and says when to come back. No failure to show or to count.
        const retryAt = this.services.now() + Math.max(retryBase, error.details.retryAfterMs ?? 0);
        const write = function* (tx: WriteTransaction): Task<void> {
          yield* tx.run({ table: "download_pages", key: pageId }, "UPDATE download_pages SET manifest_retry_at = ? WHERE page_id = ?", [retryAt, pageId]);
        };
        return void batch!.push({ key, job, write, signal });
      }
      const reason = reasonFor(error, job.kind === "asset");
      const previousAttempts =
        job.kind === "asset"
          ? job.asset.attempts
          : job.kind === "manifest"
            ? state?.manifestAttempts
            : job.kind === "properties"
              ? state?.properties?.attempts
              : state?.missingAdapter
                ? 0
                : state?.attempts;
      const attempts = (previousAttempts ?? 0) + 1;
      const permanent =
        (error instanceof DownloadFailure && error.permanent) ||
        (error instanceof ConnectionError && ["asset_unavailable", "unsupported_page_type"].includes(error.details.serverCode ?? ""));
      const retryAt = permanent ? noRetry : this.retryAt(reason === "free_space" ? Math.min(attempts, 4) : attempts, error);
      const estimate = error instanceof DownloadFailure ? (error.estimatedBytes ?? null) : null;
      const missingAdapter = error instanceof MissingAdapter;
      const invalidate = error instanceof DownloadFailure && error.invalidate;
      function* write(tx: WriteTransaction): Task<void> {
        if (job.kind === "asset") {
          yield* tx.run(
            { table: "download_assets", key: pageId },
            `UPDATE download_assets SET attempts = ?, retry_at = ?, reason = ?
             WHERE page_id = ? AND asset_id = ? AND hash = ? AND verified = 0 AND grant_pending = 0`,
            [attempts, retryAt, reason, pageId, job.asset.id, job.asset.hash],
          );
        } else if (bodyKind(job.page) === "file" && (replacedPdf || reason === "body_unavailable")) {
          // Keep the old owner and any journal evidence, but withhold its
          // bytes until both a complete read and a matching manifest return.
          yield* tx.run({ table: "download_assets", key: pageId }, "UPDATE download_assets SET grant_pending = 1 WHERE page_id = ?", [pageId]);
          yield* tx.run(
            { table: "download_pages", key: "unavailable:" + pageId },
            "UPDATE download_pages SET wanted_version = version, attempts = ?, retry_at = ?, reason = ?, body_estimate = coalesce(?,body_estimate) WHERE page_id = ?",
            [attempts, retryAt, reason, estimate, pageId],
          );
        } else if (job.kind === "manifest") {
          yield* tx.run(
            { table: "download_pages", key: pageId },
            "UPDATE download_pages SET manifest_attempts = ?, manifest_retry_at = ?, manifest_reason = ? WHERE page_id = ?",
            [attempts, retryAt, reason, pageId],
          );
        } else if (job.kind === "properties") {
          guard();
          guardCommit(tx, guard);
          if (invalidate) yield* invalidate(tx);
          yield* tx.run(
            { table: "download_pages", key: pageId },
            `UPDATE download_pages SET properties_attempts = ?, properties_retry_at = ?, properties_reason = ?,
               properties_estimate = coalesce(?, properties_estimate) WHERE page_id = ?`,
            [attempts, retryAt, reason, estimate, pageId],
          );
        } else {
          if (invalidate) yield* invalidate(tx);
          yield* tx.run(
            { table: "download_pages", key: reason === "body_unavailable" ? "unavailable:" + pageId : pageId },
            "UPDATE download_pages SET attempts = ?, retry_at = ?, reason = ?, body_estimate = coalesce(?, body_estimate), missing_adapter = ? WHERE page_id = ?",
            [attempts, retryAt, reason, estimate, Number(missingAdapter), pageId],
          );
        }
      }
      if (job.kind === "asset") {
        const { liveSelection } = this;
        await this.replica.write(function* (tx) {
          const { selected, live } = yield* liveSelection(tx, data.generation, guard);
          if (!selected.has(pageId) || !sameTarget(data, live, pageId)) return;
          yield* write(tx);
        });
      } else if (isolated || invalidate || job.kind === "properties") await this.saveMetadata([{ key, job, write, signal }], data, signal, !!invalidate || job.kind === "properties");
      else batch!.push({ key, job, write, signal });
    } finally {
      if (bulk && !asked) bulk.gathering.leave();
      detach?.();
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

  private guard({ signal, pageId }: BodyRequest) {
    return () => {
      if (signal.aborted || this.revoked.has(pageId) || this.networkPause() || this.replica.restoredFromBackup) throw new DownloadFenced();
    };
  }

  private selectionCommitting() {
    // The weekly audit can overlap the very first continuations. Its timestamp
    // shares a table with grant epochs but cannot invalidate any selection.
    return this.replica.isCommitting(({ table, key }) =>
      table === "download_pages" ? !!this.plan?.required.size : selectionTables.has(table) && !(table === "download_settings" && key === "audit"),
    );
  }

  // A worker can cross several awaits, ranges, cursors and transport retries.
  // Reuse its selection only until an input changes. Recheck active jobs
  // individually so an unrelated move doesn't restart a large transfer.
  private requestGuard(job: FetchJob, data: DownloadData, guard: () => void) {
    let checked = this.plannedRevision;
    let readers = data.readers;
    let expiry = data.dormantExpiry ?? Infinity;
    const id = job.page.id;
    const checkAtDispatch = () => {
      guard();
      if (
        this.evicted.has(id) ||
        ((job.kind === "manifest" || job.kind === "properties" || job.page.kind === "database") && this.revoked.size) ||
        checked !== this.selectionRevision ||
        readers !== this.readers.current ||
        this.services.now() >= expiry ||
        this.selectionCommitting()
      )
        throw new DownloadFenced();
    };
    const beforeSend = () => {
      guard();
      const revision = this.selectionRevision;
      const now = this.services.now();
      if (checked === revision && readers === this.readers.current && now < expiry) return checkAtDispatch();
      return this.readData(now).then((live) => {
        guard();
        const plan = planDownloads(live);
        if (
          revision !== this.selectionRevision ||
          live.readers !== this.readers.current ||
          live.blocked ||
          live.session !== data.session ||
          live.generation !== data.generation ||
          live.grantEpoch !== data.grantEpoch + this.revocationCount ||
          (job.page.kind === "database" && !plan.roots.has(id)) ||
          !(needsPin(job) ? plan.pinned : plan.selected).has(id) ||
          !sameJobTarget(job, data, live) ||
          !propertyTarget(job, data, live, plan)
        )
          throw new DownloadFenced();
        if (job.kind === "asset") {
          const asset = live.stored.get(id)?.assets.find((item) => item.id === job.asset.id);
          if (!asset || asset.grantPending || asset.verified || asset.hash !== job.asset.hash || asset.size !== job.asset.size) throw new DownloadFenced();
        }
        checked = revision;
        readers = live.readers;
        expiry = live.dormantExpiry ?? Infinity;
        checkAtDispatch();
      });
    };
    return Object.assign(beforeSend, { checkAtDispatch });
  }

  private async body(
    kind: DownloadPage["kind"],
    state: DownloadPage | undefined,
    input: BodyRequest,
    guard: () => void,
    ask?: (request: BodyRequest) => Promise<Body>,
  ) {
    const adapter = this.services.wire.bodies.get(kind);
    if (!adapter || kind === "unsupported") throw new MissingAdapter("body_unavailable", true);
    const [existing] =
      state?.generation === input.generation && state.kind === kind
        ? await this.replica.read<{ body: Uint8Array | null }>("SELECT body FROM download_pages WHERE page_id = ?", [input.pageId])
        : [];
    if (kind !== "file" && (await this.services.freeBytes()) < freeSpaceFloor + 2) throw new DownloadFailure("free_space");
    // A row of the page that leaves while the body is on its way may be on the server though the body lacks it (`followBody`).
    const left = kind === "document" && this.services.newId ? await this.replica.read<{ operation_id: string }>(dispatchedRows, [input.pageId]) : [];
    await input.beforeSend?.();
    const result = await (ask ?? ((request: BodyRequest) => adapter.fetch(request)))({
      ...input,
      previous: existing?.body ?? undefined,
      previousVersion: existing?.body ? (state?.version ?? undefined) : undefined,
      previousRequiredAssets: existing?.body ? state?.requiredAssets : undefined,
      canPublishFile: (id, hash, replacing) => {
        if (replacing && this.readers.current.has(input.pageId)) return false;
        return canDisplayPdf(this.replica, input.pageId, input.generation, id, hash);
      },
      canReplaceSurface: () => !this.readers.current.has(input.pageId),
    });
    const payload = adapter.bytes(result);
    const stage = result.stage;
    const size = payload + (stage?.bytes ?? 0);
    if (
      !result.version ||
      !Number.isSafeInteger(payload) ||
      payload < result.bytes.byteLength ||
      (stage && (!Number.isSafeInteger(stage.bytes) || stage.bytes <= 0)) ||
      !Number.isSafeInteger(size) ||
      (!adapter.originalOnly && size === 0) ||
      size > Number.MAX_SAFE_INTEGER - freeSpaceFloor ||
      (kind === "file" && !adapter.originalOnly && (result.version === "file" || !result.requiredAssets.length)) ||
      !adapter.verify(result)
    )
      throw new DownloadFailure("integrity");
    guard();
    if (stage) await input.beforeSend?.();
    const replacement =
      !!state?.manifest &&
      kind === "file" &&
      result.version.startsWith("pdf:") &&
      ((state.version?.startsWith("pdf:") && state.requiredAssets[0] !== result.requiredAssets[0]) ||
        !matchesPdf({ kind, version: result.version, requiredAssets: result.requiredAssets }, state.assets));
    const entries = kind === "document" ? indexableDocument(result.bytes) : undefined;
    const { replica } = this;
    const { newId } = this.services;
    function* write(tx: WriteTransaction, applied = false) {
      guard();
      if (stage) yield* stage.publish(tx);
      if (replacement)
        yield* tx.run({ table: "download_assets", key: input.pageId }, "UPDATE download_assets SET grant_pending = 1 WHERE page_id = ?", [input.pageId]);
      // Unsent editor rows under the body: the rebuild an editing session would make. A session that applies the body
      // makes it itself, in this same write (`EditingHold.store`); one still opening reads what this write stores.
      if (kind === "document" && newId && !applied)
        yield* followBody(tx, replica, input.pageId, result.bytes, newId, new Set(left.map((row) => row.operation_id)));
      yield* tx.run(
        { table: "download_pages", key: input.pageId },
        `UPDATE download_pages SET version = ?, wanted_version = NULL, body = coalesce(?, x''),
        copy_pending = max(copy_pending, version IS NOT ?),
        bytes = ?, body_estimate = ?, dependencies = ?, required_assets = ?, manifest_due = 1, manifest_retry_at = 0,
        missing_adapter = 0, attempts = 0, retry_at = 0, reason = NULL WHERE page_id = ?`,
        [result.version, result.bytes, result.version, size, size, JSON.stringify(result.dependencies), JSON.stringify(result.requiredAssets), input.pageId],
      );
      if (entries) yield* indexStoredDocument(tx, input.pageId, { body: result.bytes, version: result.version }, entries);
    }
    return { write, staged: !!stage, size, replacement, body: kind === "document" ? { bytes: result.bytes, version: result.version } : undefined };
  }

  private async manifest(
    input: BodyRequest,
    state: DownloadPage | undefined,
    guard: () => void,
    ask?: (request: BodyRequest) => Promise<AssetIdentity[]>,
  ) {
    await input.beforeSend?.();
    const items = await (ask ?? this.services.wire.manifest)({ ...input, state: JSON.stringify([state?.version, state?.checkedAt]) });
    if (state && !matchesPdf(state, items)) throw new DownloadFailure("body_unavailable");
    if (state?.kind === "file" && !items.length) throw new DownloadFailure("object_unavailable");
    const previous = new Map(state?.assets.map((asset) => [asset.id, asset]));
    const { services, supportsBody } = this;
    const now = services.now();
    guard();
    return function* (tx: WriteTransaction) {
      if (state?.kind === "file" && (yield* tx.all(`SELECT 1 FROM download_pages p WHERE p.page_id = ? AND ${missingPdf}`, [input.pageId])).length) return;
      let changed = items.length !== previous.size;
      for (const item of items) {
        const old = previous.get(item.id);
        changed ||= !old || old.hash !== item.hash || old.size !== item.size;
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
      if (state && supportsBody(state.kind) && (changed || state.copyPending)) yield* completeCopy(tx, input.pageId, services.now());
    };
  }

  private async asset(key: string, input: BodyRequest, asset: DownloadPage["assets"][number], progress: Progress, guard: () => void, data: DownloadData, paced: boolean) {
    const { replica, services } = this;
    const { liveSelection, supportsBody } = this;
    const { id, hash, size } = asset;
    if (!hash) return;
    const stage = asset.stage ?? services.randomId();
    const update = { table: "download_assets", key: input.pageId };
    function* assertAsset(tx: WriteTransaction): Task<void> {
      guard();
      yield* fence(tx, input.generation, input.pageId);
      if (
        !(yield* tx.all(
          `SELECT 1 FROM download_assets a JOIN download_pages p USING(page_id)
           WHERE p.page_id = ? AND a.asset_id = ? AND a.hash = ? AND a.verified = 0 AND a.grant_pending = 0 AND ${currentAsset}`,
          [input.pageId, id, hash],
        )).length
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
      await this.capacity.add(() => this.reserve(key, input.pageId, Math.max(0, size - asset.stagedBytes), Math.max(0, size - present), guard));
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
        // The part that is here is kept: the next pass goes on after it.
        if (this.lanes.next("files", paced) || (paced && this.readerWaits(data))) throw new LaneClosed();
        await input.beforeSend?.();
        this.lanes.take("files");
        const result = await services.wire.chunk(input, asset, offset, length);
        this.lanes.answered("files");
        await input.beforeSend?.();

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
      guard();
      await replica.publishBlob(stage, { hash, size, owner: downloadOwner(input.pageId) }, function* (tx, fingerprint) {
        yield* assertAsset(tx);
        const { selected, live } = yield* liveSelection(tx, input.generation, guard);
        if (!selected.has(input.pageId) || !sameTarget(data, live, input.pageId)) throw new DownloadFenced();
        if (fingerprint) yield* saveFingerprint(tx, hash, fingerprint);
        yield* tx.run(
          update,
          `UPDATE download_assets SET verified = 1, stage = NULL, staged_bytes = 0, reason = NULL, attempts = 0, retry_at = 0
          WHERE page_id = ? AND asset_id = ?`,
          [input.pageId, id],
        );
        if (supportsBody(bodyKind(live.catalog.get(input.pageId)!))) yield* completeCopy(tx, input.pageId, services.now());
      });
    } catch (error) {
      // A fenced publication can already have moved a copy. A retained
      // dirty page may never enter page GC, so collect the unowned original.
      if (error instanceof DownloadFenced && this.accountAllowed()) await replica.collectBlob(hash);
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
      yield* tx.run({ table: "download_settings", key: "audit" }, "UPDATE download_settings SET audit_at = ?", [now]);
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
      if (page?.kind !== "document" && !(page?.kind === "file" && page.version === "file" && !data.supportedBodies?.has("file"))) continue;
      if (!page?.manifest || !page.version || page.wantedVersion || page.manifestDue || page.checkedAt === null) continue;
      const at = Math.max(page.checkRetryAt, this.refreshDue.get(id) ?? page.checkedAt + refreshAfter);
      if (at <= now) due.push(page);
      else next = Math.min(next, at);
    }
    const updates: { id: string; version?: string; unavailable?: boolean; manifest?: boolean; attempts?: number; retry?: number }[] = [];
    // An open page's check does not wait behind those of a large space.
    const open = (page: DownloadPage) => Number(this.readers.current.get(page.id) === "auto");
    const documents = due.filter((page) => page.kind === "document").sort((a, b) => open(b) - open(a));
    // Only the original-only File fallback needs a manifest-only refresh.
    for (const page of due) {
      if (page.kind !== "document") updates.push({ id: page.id, manifest: true });
    }
    // A changed selection can split a batch. Commit completed checks and
    // rebuild the remainder from current pins and open panes.
    const allowed = this.guard({ pageId: "", generation, signal });
    const checked: string[] = [];
    const checkAtDispatch = () => {
      allowed();
      if (this.replica.isCommitting(refreshTables) || this.selectionChanged || this.plan!.next <= this.services.now()) throw new DownloadFenced();
    };
    const beforeSend = Object.assign(() => checkAtDispatch(), {
      checkAtDispatch: () => {
        checkAtDispatch();
        this.lanes.take("checks");
      },
    });
    for (let offset = 0; offset < documents.length && !signal.aborted; offset += 64) {
      const opens = this.lanes.next("checks", !open(documents[offset]!));
      if (opens) {
        next = Math.min(next, opens);
        break;
      }
      const batch = documents.slice(offset, offset + 64);
      let unavailable: string[];
      try {
        beforeSend();
        const response = await this.services.wire.changes(
          generation,
          batch.map(({ id, version }) => ({ id, sequence: version! })),
          signal,
          beforeSend,
        );
        if (signal.aborted) return;
        this.lanes.answered("checks");
        for (const { id, sequence } of response.changed) updates.push({ id, version: sequence });
        const refused = new Set(response.unavailable);
        unavailable = batch.filter(({ id }) => refused.has(id)).map(({ id }) => id);
        for (const { id, version } of batch) {
          if (refused.has(id)) updates.push({ id, version: version ?? undefined, unavailable: true });
        }
        for (const page of batch) {
          checked.push(page.id);
          if (page.checkAttempts) updates.push({ id: page.id, attempts: 0, retry: 0 });
        }
        next = Math.min(next, now + refreshAfter);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof DownloadFenced) {
          this.invalid = this.pending = true;
          break;
        }
        if (error instanceof ConnectionError && error.code === "throttled") {
          this.lanes.failed("checks", error);
          next = Math.min(next, this.lanes.next("checks"));
          break;
        }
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
      if (unavailable.length) await this.holdUnavailableDocuments(data, unavailable, signal, true);
    }
    if (signal.aborted) return;
    this.schedule(next);
    // Keep an interrupted round due if its changes never commit.
    const markChecked = () => {
      if (signal.aborted) return;
      // A revision can also land during the last batch. Replan before using
      // these deadlines so unrelated syncs don't restart the completed prefix.
      if (this.selectionChanged) this.invalid = this.pending = true;
      for (const id of checked) {
        if (this.revoked.has(id)) continue;
        this.refreshDue.set(id, now + refreshAfter);
      }
    };
    if (!updates.length && !this.replica.isCommitting(refreshTables)) return markChecked();
    const combined = new Map<string, (typeof updates)[number]>();
    for (const row of updates) combined.set(row.id, { ...combined.get(row.id), ...row });
    const { liveSelection, revoked } = this;
    await this.replica.write(function* (tx) {
      const { pinned, live } = yield* liveSelection(tx, generation, allowed);
      for (const id of combined.keys()) {
        if ((!pinned.has(id) && live.readers?.get(id) !== "auto") || revoked.has(id) || !sameRefreshTarget(data, live, id)) combined.delete(id);
      }
      if (!combined.size) return;
      const rows = JSON.stringify([...combined.values()]);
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
    markChecked();
    for (const { id, attempts, retry } of combined.values()) {
      const page = data.stored.get(id);
      if (page && attempts !== undefined && retry !== undefined) {
        page.checkAttempts = attempts;
        page.checkRetryAt = retry;
      }
    }
    if (updates.some(({ version, manifest }) => version || manifest)) this.invalid = this.pending = true;
  }

  private async holdUnavailableDocuments(data: DownloadData, ids: readonly string[], signal: AbortSignal, refresh: boolean) {
    const now = this.services.now();
    const { liveSelection, revoked } = this;
    const allowed = this.guard({ pageId: "", generation: data.generation, signal });
    const held = await this.replica.write(function* (tx) {
      const { selected, pinned, live } = yield* liveSelection(tx, data.generation, allowed, true);
      const matches = ids.filter((id) => !revoked.has(id) && selected.has(id) &&
        (refresh ? (pinned.has(id) || live.readers?.get(id) === "auto") && sameRefreshTarget(data, live, id) : sameDocumentTarget(data, live, id)));
      if (!matches.length) return false;
      const frames = yield* readFrames(tx);
      const held: string[] = [];
      for (const id of matches) {
        // Refused with its edits locked already: an ordinary failed download.
        if (yield* documentEditsHeld(tx, id)) continue;
        if (yield* fenceRefusedDocument(tx, id, frames, data.generation)) held.push(id);
      }
      yield* purgeHeldDocumentCaches(tx, held, now);
      return held.length > 0;
    });
    if (held) await finishFilePurges(this.replica);
    return held;
  }

  /** A saved cover changed, or the files of an item. Fetch the picture or the file with the page's other images if the offline copy lacks it. */
  private async coverChanged(pageIds: string[]) {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) return;
    // Nearly every batch finds nothing due: read first, and take a writer turn only for a page that is. The read is a
    // hint; the write decides again from the rows as they are then.
    const due = await this.replica
      .readSnapshot((tx) => coversDue(tx, pageIds))
      .then((hint) =>
        hint.length
          ? this.replica.write(function* (tx) {
              yield* fence(tx);
              return yield* refreshCoverManifests(tx, pageIds);
            })
          : [],
      )
      .catch(() => []);
    if (!due.length) return;
    this.invalid = this.pending = true;
    this.wake();
  }

  viewPage(pageId: string) {
    if (this.readers.current.get(pageId) !== "auto") this.refreshDue.set(pageId, 0);
    const pane = this.readers.open(pageId, () => {}, true);
    return () => {
      pane.close();
      if (!this.readers.current.has(pageId)) this.dismissedCopies.delete(pageId);
    };
  }

  /**
   * Holds a page for its editing session, as an open reader does: the body is kept, and downloaded if it is missing.
   * While any hold lasts, and the page's edits aren't locked, the queue checks the page for nothing newer, whatever made it due (the routine refresh, the
   * session's journal writes, a reconnect): the session probes the page itself. Releasing the last hold asks for a
   * refresh at once, so that the body catches up with what the session merged; a page that no pin or reader keeps
   * selected then is refreshed when a reader next opens it. `hold`: the session, which a newer body is stored through
   * while it applies one itself, asked in the write that stores it; without it, the queue stores the body with what it
   * calls for (`followBody`), as for a page no session has open.
   */
  holdForEditing(pageId: string, hold?: EditingHold) {
    this.editing.set(pageId, (this.editing.get(pageId) ?? 0) + 1);
    const holds = this.holds.get(pageId) ?? new Set<EditingHold>();
    if (hold) this.holds.set(pageId, holds.add(hold));
    const pane = this.readers.open(pageId, () => {}, true);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (hold) holds.delete(hold);
      if (!holds.size && this.holds.get(pageId) === holds) this.holds.delete(pageId);
      const remaining = this.editing.get(pageId)! - 1;
      if (remaining) this.editing.set(pageId, remaining);
      else {
        this.editing.delete(pageId);
        this.refreshDue.set(pageId, 0);
      }
      pane.close();
      if (!this.readers.current.has(pageId)) this.dismissedCopies.delete(pageId);
      this.wake();
    };
  }

  // Explicit one-shot reads are useful to callers without a mounted reader.
  openReader(pageId: string, failed: (reason: ReadFailure) => void = () => {}) {
    const pane = this.readers.open(pageId, failed);
    return {
      close: pane.close,
      load: () => {
        const network = this.services.network();
        if (!this.accountAllowed() || this.replica.restoredFromBackup) failed("account");
        else if (network === "offline") failed("offline");
        else {
          pane.load();
          return true;
        }
        return false;
      },
    };
  }

  recordOpen = async (pageId: string, openedAt = this.services.now()) => {
    const now = this.services.now();
    const timestamp = Number.isSafeInteger(openedAt) ? Math.min(openedAt, now) : now;
    await this.mutate(function* (tx) {
      if (!(yield* hasDownloadTarget(tx, { kind: "page", id: pageId }))) return;
      yield* tx.run(
        { table: "download_visits", key: pageId },
        `INSERT INTO download_visits(page_id, opened_at) VALUES (?, ?)
        ON CONFLICT(page_id) DO UPDATE SET opened_at = max(min(opened_at, ?), excluded.opened_at)`,
        [pageId, timestamp, now],
      );
    });
  };

  pin = async ({ kind, id }: Selection, on: boolean, fromPage?: string) => {
    await this.mutate(function* (tx) {
      if (!(yield* hasDownloadTarget(tx, { kind, id }))) return;
      // A catalog writer may already be ahead of a confirmed Manage action.
      if (fromPage !== undefined) {
        const [included] = yield* tx.all(
          `SELECT 1 FROM sync_frames JOIN sync_catalog ON singleton = 1 AND reset IS NULL
           WHERE key = ? AND frame->>'workspaceId' = ?`,
          ["page:" + fromPage, id],
        );
        if (!included) return;
      }
      yield* tx.run(
        { table: "download_pins", key: id },
        on
          ? "INSERT INTO download_pins(kind, id) VALUES (?, ?) ON CONFLICT(kind, id) DO UPDATE SET dormant_at = NULL"
          : "DELETE FROM download_pins WHERE kind = ? AND id = ?",
        [kind, id],
      );
    }, !on);
  };

  removeDownloads = async ({ kind, id }: Selection) => {
    const { drafts } = this;
    const dismiss = kind === "page" && this.readers.current.get(id) === "auto";
    const alreadyDismissed = this.dismissedCopies.has(id);
    if (dismiss) this.dismissedCopies.add(id);
    try {
      await this.mutate(function* (tx) {
        yield* tx.run({ table: "download_pins", key: id }, "DELETE FROM download_pins WHERE kind = ? AND id = ?", [kind, id]);
        if (kind === "page") {
          yield* tx.run({ table: "download_pages", key: id }, "UPDATE download_pages SET cached = 0 WHERE page_id = ?", [id]);
          const before = drafts.current;
          if ((yield* dirtyPages(tx, before)).has(id) || drafts.current.pages.has(id) || (before !== drafts.current && drafts.current.unresolved))
            throw new DownloadFailure("unsent");
        }
      }, true);
    } catch (error) {
      if (dismiss && !alreadyDismissed) this.dismissedCopies.delete(id);
      throw error;
    }
  };

  /** The pages a copy of this one needs: the rows of a database, and what its text shows of others. */
  private sourcesOf(pageId: string) {
    const needed = new Set([pageId]);
    for (const id of needed) {
      for (const row of this.data?.databaseRows?.get(id)?.ids ?? []) needed.add(row);
      for (const source of this.data?.stored.get(id)?.dependencies ?? []) needed.add(source);
    }
    needed.delete(pageId);
    return [...needed];
  }

  retry = async (pageId: string) => {
    this.lanes.reopen();
    const sources = this.sourcesOf(pageId);
    await this.mutate(function* (tx) {
      // Of the rows and sources only what failed: the rest is here, or already waits for its turn.
      if (sources.length) yield* forgetFailures(tx, "IS NOT NULL", sources);
      yield* tx.run(
        { table: "download_pages", key: pageId },
        `UPDATE download_pages SET manifest_due = 1, manifest_retry_at = 0, attempts = 0, retry_at = 0,
          wanted_version = CASE WHEN kind <> 'document' AND reason IS NOT NULL AND version IS NOT NULL THEN version ELSE wanted_version END,
          reason = NULL, properties_retry_at = 0, properties_attempts = 0,
          properties_reason = NULL, properties_checked_at = 0 WHERE page_id = ?`,
        [pageId],
      );
      yield* tx.run({ table: "download_assets", key: pageId }, "UPDATE download_assets SET attempts = 0, retry_at = 0 WHERE page_id = ? AND verified = 0", [
        pageId,
      ]);
    }, true);
  };

  /**
   * Fetches the body of a Document in the read view again, as the page's live room says that its text changed. It is
   * asked for whatever its version: the server's reply has text it has not saved yet, for which the version does not
   * move. A page an editing session holds is the session's to read.
   */
  readAgain = async (pageId: string) => {
    if (this.readers.current.get(pageId) !== "auto" || this.editing.has(pageId)) return;
    await this.mutate(function* (tx) {
      yield* tx.run(
        { table: "download_pages", key: pageId },
        `UPDATE download_pages SET wanted_version = version WHERE page_id = ? AND kind = 'document'
           AND version IS NOT NULL AND body IS NOT NULL AND wanted_version IS NULL AND reason IS NULL`,
        [pageId],
      );
    });
  };

  settings = async (settings: Settings) => {
    if (settings.budget !== null && (!Number.isSafeInteger(settings.budget) || settings.budget < 0)) throw new TypeError("Invalid byte budget.");
    const before = this.data?.settings;
    await this.mutate(function* (tx) {
      yield* tx.run({ table: "download_settings" }, "UPDATE download_settings SET budget = ?", [settings.budget]);
      if (before && settings.budget !== before.budget) {
        yield* tx.run({ table: "download_visits" }, "UPDATE download_visits SET budget_evicted = 0 WHERE budget_evicted = 1");
        yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET retry_at = 0 WHERE reason = 'budget'");
        yield* tx.run({ table: "download_assets" }, "UPDATE download_assets SET retry_at = 0 WHERE reason = 'budget'");
        yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET properties_retry_at = 0 WHERE properties_reason = 'budget'");
      }
    }, true);
  };

  private async mutate(write: (tx: WriteTransaction) => Task<void>, abort = false) {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) throw new DownloadFenced();
    const allowed = () => this.accountAllowed();
    // An unpin can be waiting behind the very publication it should cancel.
    // Interrupt its guarded COMMIT now and replan even on a failed mutation.
    if (abort) this.abort?.abort();
    try {
      await this.replica.write(function* (tx) {
        if (!allowed()) throw new DownloadFenced();
        yield* fence(tx);
        yield* write(tx);
      });
    } finally {
      if (abort) this.abort?.abort();
      this.invalid = true;
      this.wake();
    }
  }

  // Temporary reader selections and journal retention never authorize ink polling.
  inkPolicy(pageId: string, kind: "file" | "notebook" | "whiteboard"): Pause | "manual" | "pinned" {
    const page = this.view.catalog.get(pageId);
    if (!page || bodyKind(page) !== kind || this.revoked.has(pageId) || this.replica.restoredFromBackup) return "account";
    return this.networkPause() ?? this.view.paused ?? (this.plan?.pinned.has(pageId) ? "pinned" : "manual");
  }

  /** Fence a single foreground ink pull, including any subsequent scope or annotation pages. */
  inkReadGuard(pageId: string, kind: "file" | "notebook" | "whiteboard", pinnedOnly: boolean, active: () => boolean): InkReadGuard {
    const interruption = this.inkInterruption;
    const generation = this.data?.generation;
    if (!generation) throw new DownloadFenced();
    const pinned = pinnedOnly || this.inkPolicy(pageId, kind) === "pinned";
    const workspace = this.view.catalog.get(pageId)?.workspaceId;
    let cancelled = false;
    let notifyClosed: () => void;
    const closed = new Promise<void>((resolve) => {
      notifyClosed = resolve;
    });
    const close = () => {
      if (cancelled) return;
      cancelled = true;
      unsubscribe();
      notifyClosed();
    };
    // Remember a loss across a regrant, even if the planner has caught up by
    // the time a delayed response (or transport retry) returns.
    const unsubscribe = this.replica.subscribe(({ changes }) => {
      if (
        changes.some(
          ({ table, key }) =>
            (table === "download_settings" && key === "grant:" + pageId) ||
            inkInvalidated({ table, key }, pageId) ||
            (pinned && table === "download_pins" && (!key || key === pageId || key === workspace)),
        )
      )
        close();
    });
    const isCurrent = () => {
      const policy = this.inkPolicy(pageId, kind);
      return (
        !cancelled &&
        active() &&
        interruption === this.inkInterruption &&
        generation === this.data?.generation &&
        (policy === "pinned" || (!pinned && policy === "manual"))
      );
    };
    const current = () => {
      if (!isCurrent()) throw new DownloadFenced();
    };
    // Revalidate after a catalog watermark write without cancelling the read.
    // Recheck the live session and grant. Only rebuild a stale selection if
    // something other than the watermark could have changed the plan.
    let session: string | undefined;
    const validate = function* (this: DownloadQueue, tx: ReadTransaction) {
      current();
      yield* fence(tx, generation, pageId);
      const catalog = yield* readCatalogState(tx);
      if (!catalog || (session !== undefined && session !== catalog.session)) throw new DownloadFenced();
      session = catalog.session;
      const now = this.services.now();
      const stale = this.publishedRevision < this.lastPlanChange || (this.data?.dormantExpiry ?? Infinity) <= now;
      const live = stale ? yield* readData(tx, now, undefined, this.readers.current) : this.data!;
      const page = live.catalog.get(pageId);
      if (live.blocked || !page || bodyKind(page) !== kind) throw new DownloadFenced();
      if ((yield* inkGrant(tx, pageId))?.type !== kind) throw new DownloadFenced();
      if (pinned) {
        const plan = stale ? planDownloads(live) : this.plan;
        if (!plan?.pinned.has(pageId)) throw new DownloadFenced();
      }
      const expiry = live.dormantExpiry ?? Infinity;
      return (): undefined => {
        if (pinned && now < expiry && this.services.now() >= expiry) throw new DownloadFenced();
        current();
      };
    }.bind(this);
    // Each attempt, including a continuation or an HTTP retry, gets its own
    // snapshot. A native COMMIT can precede its JS notification. In that case
    // prepareDispatch rechecks once on the writer lane before starting I/O.
    const beforeSend = () => {
      current();
      return this.replica.prepareDispatch(validate, inkSelectionTables);
    };
    return {
      explicit: !pinnedOnly,
      closed,
      isCurrent,
      current,
      beforeSend: Object.assign(beforeSend, { checkAtDispatch: current }),
      *commit(tx) {
        // Publication already owns the writer. Check its own snapshot and
        // fence pane/account changes right up to the guarded SQLite commit.
        guardCommit(tx, yield* validate(tx));
      },
      close,
    };
  }

  /** Covers belong to catalog pages, even when there is no downloaded document body. */
  previewAvailable(pageId: string, version: string | null) {
    if (this.networkPause() || this.view.paused || this.revoked.has(pageId) || this.replica.restoredFromBackup) return false;
    if (version === null) return this.view.catalog.has(pageId) && !this.view.catalog.get(pageId)?.retentionOnly;
    return this.view.pages.has(pageId) && this.data?.stored.get(pageId)?.version === version;
  }

  /** Recheck the live grant on a tap and before showing a preview, without copying the whole body across the bridge. */
  async canPreview(pageId: string, version: string | null) {
    if (!this.data || !this.previewAvailable(pageId, version)) return false;
    const replica = this.replica;
    if (version === null) {
      const rows = await replica.read(
        `SELECT 1 FROM sync_frames f JOIN sync_catalog c ON c.singleton = 1
           WHERE f.key = ? AND c.reset IS NULL AND c.watermark->>'incarnation' = ? AND NOT EXISTS (SELECT 1 FROM sync_recovery)`,
        ["page:" + pageId, this.data.generation],
      );
      return rows.length > 0 && this.previewAvailable(pageId, version);
    }
    const allowed = await replica.readSnapshot(function* (tx) {
      const [row] = yield* tx.all<{ session: string }>(
        `SELECT c.session ${documentBodySelection} AND c.reset IS NULL AND p.version = ?`, [pageId, version],
      );
      if (row) return yield* documentDeadlineGuard(tx, replica, pageId, row.session, false);
    });
    return !!allowed?.() && this.previewAvailable(pageId, version);
  }

  /**
   * The downloaded body with its version, and `shown`, which names what a reader shows. A page with unsent editor rows
   * reads with them layered on, as the editor showed it (`readShownDocument`); `version` stays the body's, for card
   * previews, and caches of parsed blocks compare `shown`.
   */
  async readDocument(pageId: string, pluginCandidate = false): Promise<ShownDocument | null> {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) return null;
    // Taken before the read: a drop while it runs keeps what it layered out of the cache.
    const shown = this.shown.reader();
    const again = this.fetchedAgain.get(pageId);
    let accessChanged = false;
    let checked = false;
    const stop = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => table === documentEditHolds && (key === undefined || key === pageId))) accessChanged = true;
      if (changes.some(({ table }) => table === "sync_catalog")) checked = true;
    });
    try {
      const replica = this.replica;
      const result = await replica.readSnapshot(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (!catalog) return;
        const deadline = yield* documentDeadlineGuard(tx, replica, pageId, catalog.session, false);
        if (!deadline()) return;
        const document = yield* readShownDocument(tx, pageId, pluginCandidate ? "AND instr(p.body, CAST('plugin_' AS BLOB)) > 0" : "", shown);
        return { document, deadline };
      });
      const document = result?.document;
      const unsent = document?.withheld ? "withheld" : document && document.shown !== document.version ? "shown" : undefined;
      // A grant check that began or ended meanwhile decides whether the unsent rows are shown (`accessUnknown`).
      if (unsent && checked && !accessChanged) return this.readDocument(pageId, pluginCandidate);
      if (unsent) this.unsentRead.set(pageId, unsent);
      else if (document) this.unsentRead.delete(pageId);
      if (!document || !this.accountAllowed() || replica.restoredFromBackup || accessChanged || !result?.deadline()) return null;
      return again ? { ...document, shown: `${document.shown}/${again}` } : document;
    } finally {
      stop();
    }
  }

  // Supplying a PDF digest also binds this read to the primary attachment.
  // An old PDF can remain an authorized secondary asset on a replacement page.
  async readAsset(pageId: string, id: string, expectedHash?: string) {
    if (!this.accountAllowed() || this.replica.restoredFromBackup) return null;
    const replica = this.replica;
    const authorized = () =>
      replica.readSnapshot(function* (tx) {
        const [asset] = yield* tx.all<{ hash: string; size: number; generation: string; kind: BodyKind; session: string }>(
          `SELECT a.hash, a.size, p.generation, p.kind, c.session FROM download_assets a JOIN download_pages p USING(page_id)
      JOIN sync_catalog c ON c.singleton = 1 AND p.generation = json_extract(c.watermark, '$.incarnation')
      WHERE p.manifest = 1 AND a.verified = 1 AND a.grant_pending = 0 AND p.page_id = ? AND a.asset_id = ?
      AND ${currentAsset}
      AND (p.kind <> 'file' OR p.version <> 'file' OR NOT EXISTS (
        SELECT 1 FROM file_ink_reads i WHERE i.page_id = p.page_id
          AND (i.incarnation <> p.generation OR i.file_id <> a.asset_id OR i.file_sha256 <> a.hash)))
      ${expectedHash === undefined ? "" : "AND p.kind = 'file' AND (p.version = 'file' OR p.required_assets->>0 = a.asset_id)"}
      AND (EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || p.page_id) OR EXISTS (SELECT 1 ${readableRows} AND r.subject = p.page_id))
      AND ${readableGeneration} AND NOT EXISTS (SELECT 1 FROM sync_recovery)`,
          [pageId, id],
        );
        if (!asset || (asset.kind === "file" && (yield* inkGrant(tx, pageId))?.type !== "file")) return;
        const allowed = asset.kind === "document" ? yield* documentDeadlineGuard(tx, replica, pageId, asset.session, false) : undefined;
        if (!allowed || allowed()) return { ...asset, allowed };
      });
    const invalidates = (change: Parameters<typeof inkInvalidated>[0]) => inkInvalidated(change, pageId);
    let retired = false;
    const detach =
      expectedHash === undefined
        ? undefined
        : this.replica.subscribe(({ changes }) => {
            retired ||= changes.some(invalidates);
          });
    try {
      const asset = await authorized();
      if (!asset || (expectedHash !== undefined && asset.hash !== expectedHash)) return null;
      const path = await this.verifiedPath(asset.hash, asset.size);
      if (!path && this.accountAllowed() && !retired) await this.invalidateAsset(asset.hash);
      if (!path || !this.accountAllowed() || retired) return null;
      const stillAuthorized = await authorized();
      if (
        !this.accountAllowed() ||
        this.replica.restoredFromBackup ||
        stillAuthorized?.hash !== asset.hash ||
        stillAuthorized.generation !== asset.generation ||
        stillAuthorized.allowed?.() === false
      )
        return null;
      if (expectedHash !== undefined) {
        if (retired || this.replica.isCommitting(invalidates)) return null;
        if (this.readers.current.has(pageId)) {
          if (!canDisplayPdf(this.replica, pageId, asset.generation, id, asset.hash)) return null;
          rememberPdf(this.replica, pageId, asset.generation, id, asset.hash);
        }
      }
      return path;
    } finally {
      detach?.();
    }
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

/** Makes failed downloads due now: all of them, or those of some pages. What the pages have stays as it is. */
function* forgetFailures(tx: WriteTransaction, reason: "= 'network'" | "IS NOT NULL", pageIds?: readonly string[]): Task<void> {
  const only = pageIds ? "AND page_id IN (SELECT value FROM json_each(?))" : "";
  const values = pageIds ? [JSON.stringify(pageIds)] : [];
  for (const kind of ["", "manifest_", "properties_"])
    yield* tx.run(
      { table: "download_pages" },
      `UPDATE download_pages SET ${kind}attempts = 0, ${kind}retry_at = 0 WHERE ${kind}reason ${reason} ${only}`,
      values,
    );
  yield* tx.run({ table: "download_assets" }, `UPDATE download_assets SET attempts = 0, retry_at = 0 WHERE verified = 0 AND reason ${reason} ${only}`, values);
}

function refusedDocumentBody(error: unknown) {
  if (!(error instanceof ConnectionError)) return false;
  const { status, serverCode } = error.details;
  return (status === 403 && (serverCode === "forbidden" || serverCode === "document_unavailable")) ||
    (status === 404 && (serverCode === "not_found" || serverCode === "document_unavailable")) ||
    (status === 410 && serverCode === "document_unavailable") ||
    (status === 409 && serverCode === "unsupported_page_type");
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

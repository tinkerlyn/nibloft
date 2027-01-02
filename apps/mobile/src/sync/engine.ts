import { dropOldDraftFiles, movedFiles, nextCommentFileRetry, sendCommentFiles } from "../discussion/uploads";
import { rowPlace } from "./rowPlace";
import { guardCommit, storageTransaction } from "../storage/transaction";
import type { RequestOptions } from "../connection/client";
import { capturePermission, commandDeadlineChecks, editHeld, hasHeldEdits, holdEdit, listedSpace, pendingAccessChange, reconcilePendingEdits, supportsPendingEdits, unappliedFileCell, visibleCommand, visibleFileCell, visibleFileChange, visibleInk } from "../policy/pending";
import { canCreatePage } from "../sidebar/creationAccess";
import { seedDocument } from "../document/drafts";
import { endDocumentAccess, endDraftAccess, releaseTrashHold } from "../document/edit/access";
import { galleryDestination, gallerySnapshot, type GallerySelection } from "../gallery/creation";
import { localDay } from "../reuse/database";
import { needsInkSnapshot } from "../ink/sync/cache";
import { FilePageQueue } from "../file/queue";
import { assertCoverImage, canRetryCoverPreparation, coverFailure, coverRetryDelay, coverRoom, deferCover, keepCoverDraft, latestCover, nextCoverRetry, uploadCoverDraft, type CoverPreparation, type StagedCover } from "../page-actions/covers";
import { coverAssetLimit, type CoverImage } from "../connection/assets";
import type { SearchFilters } from "../reuse/search";
import { SavedSearches } from "../library/savedSearches";
import { LibraryLinkSync } from "../library/links";
import type { PresentationDraft } from "../database/presentation/command";
import { isPropertyCommand, propertyDatabase } from "../database/schema/definition";
import { TIMER_COMMENT_LIMIT, timerLogLongEnough, trackerFieldsReady, trackerFieldsSchema, validateTimerReview } from "../reuse/timer";
import type { TimerLogReview } from "../plugins/timer/tracking/model";
import { DiscoveryReplica } from "../library/replica";
import {
  canRetryTimerLog,
  timerLogIsExpired,
  hasTimerLogRun,
  holdUnboundTimerLogs,
  originalTimerGrant,
  prepareTimerLog,
  readTrackerAccess,
  reserveTimerRun,
  trackerRefreshChange,
  type ClaimTimerLog,
} from "../plugins/timer/tracking/journal";
import { readTimerDestination } from "../plugins/timer/tracking/destination";
import { isViewCommand, type ViewDraft } from "../database/view-config/command";
import { isPageActionCommand, isSidebarCommand, pageActionCapabilities } from "../page-actions/commands";
import { primePageActionRevisions, readLifecycleRevision, readRemoteLifecycle, rememberLifecycle, rememberPagedTrashRevisions } from "../page-actions/revisions";
import type { MobileCatalogTrashPage, MobileCommandTarget } from "../reuse/contracts";
import { canEditPageTitle } from "../reuse/sidebar";
import { CaptureQueue, type Capture, type Outcome } from "../capture/queue";
import { mobileCaptureCommandSchema, mobileCommandIdSchema } from "../reuse/capture";
import { resumeSearchIndex } from "../search/indexing";
import { UnsentSearch } from "../search/unsent";
import { findItemsByKey, querySearch, readSearchPassage, type SearchLocator, type SearchResponse } from "../search/query";
import { differentTaskOccurrence, isTaskCommand, isTaskEdit, taskReviewValues, type TaskAssignees, type TaskEdit, type TaskRow } from "../tasks/model";
import { needsTaskRefresh, queueTaskEditIn, queueTaskIn, readTasks, reconcileTaskChecks, taskToday, type TaskEditIntent } from "../tasks/replica";
import { assigneeDirectories, deviceTimeZone, rebaseAssignees } from "../tasks/assignees";
import { readDiscussion } from "./personal/discussion";
import { isInboxCommand } from "../reminders/model";
import { dismissReminder, readDownloadedReminders } from "../reminders/replica";
import { isNoticeCommand } from "../notices/commands";
import { isManyRowsCommand } from "../database/manyRows/command";
import { isLinkCommand } from "../pageLinks/commands";
import { askLinks, queueLinkChangeIn, readShownLinks, type LinkChange } from "../pageLinks/replica";
import { pageLinksTable, type LinkLists } from "../pageLinks/store";
import { emptyInbox, type Inbox } from "../notices/model";
import { queueNoticesIn, readInbox, type NoticeAction } from "../notices/replica";
import { askWatching, queueWatchingIn, readShownWatching } from "../notices/watching/replica";
import { askViews, queueViewWatchingIn, readShownView, readShownViews, type ViewTarget } from "../notices/watching/views/replica";
import { watchedViewsTable } from "../notices/watching/views/store";
import { watchingTable } from "../notices/watching/store";
import type { WatchedView, WatchInfo } from "../reuse/notices";
import { isCommentWrite, isPersonalCommand } from "./personal/commands";
import { queueDiscussionIn, type DiscussionAction, type DiscussionAuthor } from "./personal/journal";
import { pageDispatch, type PageCheck } from "./personal/foreground";
import { PersonalReplica } from "./personal/replica";
import { isTimerCommand, parseTimerCommand, type PlannedTimerDraft } from "../plugins/timer/core/wire";
import { SharingCache } from "../sharing/cache";
import { SpaceAdminStore } from "../spaces/store";
import {
  GALLERY_BLUEPRINT_VERSION,
  MOBILE_COMMAND_BATCH_MAX,
  MOBILE_COMMAND_RETENTION_MS,
  mobileGalleryCommandSchema,
  type MobileCatalogEntry,
  type MobileCatalogWatermark,
  type MobileGalleryCommand,
} from "../reuse/contracts";
import { canRetry, ConnectionError } from "../connection/errors";
import { compareEdit, equalValue, fieldValues, matchesIntent } from "./editValues";
import type { Replica, Task, WriteTransaction } from "../storage";
import { withOfferNames } from "../database/schema/offerNames";
import {
  applyChanges,
  fingerprintVersion,
  fingerprints,
  finishFilePurges,
  markReset,
  readCatalogState,
  readFrames,
  removeConfirmedSpace,
  replaceCatalog,
  withCatalogRead,
} from "./catalog";
import {
  compareHeld,
  acknowledge,
  commandTime,
  discardNotSent,
  enqueue,
  enqueueIn,
  cancelPermanentDelete,
  type CancelPermanentDelete,
  newCommandId,
  needsExactCellDependencies,
  notSent,
  notSentFilter,
  recoveryLocked,
  newRowsOf,
  planBatch,
  readOutbox,
  report,
  reportContentFailure,
  ResetRequired,
  restoreRejectedDispatch,
  rowAccessProbe,
  hasEarlierBacklink,
  limitProofExpiry,
  supersedeHeldCells,
  targetId,
  type Entry,
  uuid7,
} from "./outbox";
import { pendingTrashedPages, readLocalFields, readSidebarSnapshot } from "./view";
import type {
  CatalogProjection,
  CatalogState,
  ChangesRequest,
  CommandContext,
  CommandDraft,
  CompleteChanges,
  JournalCommand,
  LocalEffect,
  RevisionObservation,
  RowCommandWrite,
  SyncServices,
  SyncState,
  SyncTransport,
  PageFrame,
  SpaceCatalog,
  SpaceFrame,
} from "./types";
import { batchedRevisions, revisionCandidates, revisionPass } from "./revisionBatch";
import { DevicePolicies, policyAccessEnded } from "../policy/device";
import { isStorageLimit } from "../policy/storage-limit";
import { attachFilePolicies, confirmedDocumentPolicyCheck, rememberWorkspacePluginDenials, workspacePolicyChange } from "../policy/file-access";
import {
  documentEditHolds,
  fenceDocumentsForPolicy,
  movePersonalDocumentOrigin,
  personalWorkspaceCheck,
  readHeldDocuments,
  readHeldPersonalWork,
  releaseDocumentEdits,
  type HeldDocument,
  hasDocumentEditHolds,
} from "../policy/document-access";

/** Why the next pass waits when only something that a command needs first is tried again: everything else is through. */
export const preparing: ReadonlySet<string> = new Set(["cover_preparation", "comment_files"]);
const stopping = new Set(["session_expired", "session_revoked", "needs_sign_in", "signed_out", "server_identity_changed", "identity_mismatch"]);

function contentFailure(error: ConnectionError): string | undefined {
  const { status, serverCode } = error.details;
  if (status === 413) return "content_too_large";
  if (status === 422) return "invalid_content";
  if (status === 400 && (serverCode === "invalid_input" || serverCode === "validation")) return serverCode;
}

/**
 * A refusal of the whole request rather than of one command: a 403 on the route (for example
 * mobile_route_not_allowed), or a 400 without a code the Nibloft server sends for bad content.
 * The Nibloft server reports bad content as invalid_input or validation and never sends any
 * other 400 for a command, so an unknown 400 comes from the request itself (Fastify's
 * request_error) or from a proxy, firewall or captive portal. No command is at fault and
 * nothing was applied, so every command stays queued and is retried.
 */
function refusesRoute(error: ConnectionError) {
  return error.code === "forbidden" || (error.details.status === 400 && error.code === "api_error" && !contentFailure(error));
}

/** Refuses retrying a page, row or move before the page or database it goes in. */
export class RetryParentFirst extends Error {
  readonly key = "mobileSidebar.retryParentFirst";
  constructor() {
    super("Retry the page or database this one goes in first.");
  }
}

/** Ends a pass in which a command route was refused, after the other routes had their turn. */
class CommandsRefused extends Error {
  constructor(
    readonly refusal: ConnectionError,
    readonly receiptDeferred: boolean,
  ) {
    super(refusal.message);
  }
}

type CommandRoute = "gallery" | "timer" | "personal" | "commands";

function commandRoute(command: JournalCommand): CommandRoute {
  if (command.type === "gallery.create") return "gallery";
  if (isTimerCommand(command)) return "timer";
  return isPersonalCommand(command) ? "personal" : "commands";
}

function sameWatermark(a: MobileCatalogWatermark, b: MobileCatalogWatermark) {
  return (
    a.incarnation === b.incarnation && a.seq === b.seq && a.frameCount === b.frameCount && a.proof === b.proof && a.metadataRevision === b.metadataRevision
  );
}

function sequenceAtLeast(a: string, b: string) {
  return a.length > b.length || (a.length === b.length && a >= b);
}

const engines = new WeakMap<Replica, SyncEngine>();

export class SyncEngine {
  static open(replica: Replica, services: SyncServices): SyncEngine {
    let engine = engines.get(replica);
    if (!engine) {
      engine = new SyncEngine(replica, services);
      engines.set(replica, engine);
    }
    return engine;
  }

  readonly personal?: PersonalReplica;
  private coverTask?: { abort: AbortController; work: Promise<void> };
  private commentFileTask?: { abort: AbortController; work: Promise<void> };
  private readonly coverRetries = new Map<string, Promise<string>>();
  private state: SyncState = { phase: "idle" };
  private readonly listeners = new Set<() => void>();
  private running?: Promise<SyncState>;
  /** `sync` was called while a pass ran. */
  private askedAgain = false;
  /** When the last pass read which queued commands to send. */
  private plannedAt = 0;
  private checkingDiscussion?: Promise<void>;
  private checkingSpaces?: Promise<SpaceCatalog>;
  private removingSpace?: Promise<void>;
  private attempts = 0;
  private proofExpiryLimited = false;
  private retryStartedAt = 0;
  private readonly openedAt: number;
  private draftFilesTidied = false;
  private frozen = false;
  readonly capture: CaptureQueue;
  readonly filePages: FilePageQueue;
  readonly discovery: DiscoveryReplica;
  readonly libraryLinks?: LibraryLinkSync;
  readonly savedSearches: SavedSearches;
  private readonly unsentSearch: UnsentSearch;
  private readonly policies?: DevicePolicies;
  private policyAlarm?: ReturnType<typeof setTimeout>;
  private documentProofRetryAt = 0;
  private readonly now: () => number;
  private readonly jitter: () => number;

  private constructor(
    private readonly replica: Replica,
    private readonly services: SyncServices,
  ) {
    this.now = services.now ?? Date.now;
    this.openedAt = this.now();
    this.jitter = services.jitter ?? Math.random;
    const { clientPolicy, policyClock, bearerRevision } = services.transport;
    if (clientPolicy) {
      this.policies = new DevicePolicies(clientPolicy, this.now, policyClock, bearerRevision, () => {
        void this.checkPolicyDeadlines().catch(() => undefined);
      });
      attachFilePolicies(replica, this.policies);
      replica.closeSignal.addEventListener("abort", () => {
        clearTimeout(this.policyAlarm);
        this.policies?.invalidate();
      }, { once: true });
    }
    if (services.transport.libraryLinks)
      this.libraryLinks = new LibraryLinkSync(replica, services.transport.libraryLinks, this.personalDataAvailable, this.now);
    this.discovery = new DiscoveryReplica(
      replica,
      () => !this.frozen,
      this.subscribeStatus,
      services.transport.libraryLinks?.supported,
      this.libraryLinks?.retry,
    );
    this.savedSearches = new SavedSearches(replica, services, this.personalDataAvailable, this.subscribeStatus);
    this.unsentSearch = new UnsentSearch(replica, () => !this.frozen);
    this.filePages = new FilePageQueue(replica, this.personalDataAvailable, this.now, () => this.policies?.invalidate(false));
    this.capture = new CaptureQueue(replica, () => !this.frozen, this.now);
    this.sharing = new SharingCache(replica, () => !this.frozen && !replica.restoredFromBackup);
    this.spaceAdmin = new SpaceAdminStore(replica, () => !this.frozen && !replica.restoredFromBackup);
    if (services.transport.personal)
      this.personal = new PersonalReplica(
        replica,
        services.transport.personal,
        () => !this.frozen && !replica.restoredFromBackup,
        this.now,
        this.claimTimerLog,
        services.discussionNetwork,
      );
  }

  readonly sharing: SharingCache;
  readonly spaceAdmin: SpaceAdminStore;

  getSnapshot = () => this.state;
  personalDataAvailable = () => !this.frozen && !this.replica.restoredFromBackup;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    const detach = this.replica.subscribe(listener);
    return () => {
      this.listeners.delete(listener);
      detach();
    };
  };

  private publish(state: SyncState) {
    this.state = state;
    if (state.phase === "retry") this.retryStartedAt = this.now();
    for (const listener of this.listeners) listener();
  }

  resumeSearch = async () => {
    await resumeSearchIndex(this.replica, () => !this.frozen);
    await this.unsentSearch.check();
  };
  querySearch = async (input: string, signal?: AbortSignal, filters?: SearchFilters): Promise<SearchResponse> => {
    const unavailable: SearchResponse = { status: "unavailable", hits: [], rebuilding: false };
    if (this.frozen) return unavailable;
    // Offline use that has run out locks unsent words first; then what was typed a moment ago is indexed.
    if (this.policies?.expired()) await this.checkPolicyDeadlines();
    await this.unsentSearch.flush();
    if (this.frozen || signal?.aborted) return unavailable;
    let invalidated = false;
    const stop = this.subscribeSearch((change) => {
      if (change) invalidated = true;
    });
    try {
      const results = await querySearch(this.replica, input, { signal, filters });
      return invalidated ? unavailable : results;
    } finally {
      stop();
    }
  };
  /** The rows with exactly this key, now or before, in the copies on this iPad. */
  itemsByKey = async (key: string) => {
    if (this.policies?.expired()) await this.checkPolicyDeadlines();
    const found = this.frozen ? [] : await findItemsByKey(this.replica, key);
    return this.frozen ? [] : found;
  };
  search = async (input: string, signal?: AbortSignal) => (await this.querySearch(input, signal)).hits;
  searchPassage = async (locator: SearchLocator) => {
    if (this.frozen) return;
    const text = await readSearchPassage(this.replica, locator);
    if (!this.frozen) return text;
  };
  subscribeSearch = (listener: (change?: "reset" | "hide" | ReadonlySet<string>) => void) => {
    let hidden = this.frozen || this.replica.restoredFromBackup;
    const visibilityChanged = () => {
      const current = this.frozen || this.replica.restoredFromBackup;
      if (hidden === current) return;
      hidden = current;
      listener(hidden ? "hide" : undefined);
    };
    this.listeners.add(visibilityChanged);
    const detach = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => table === "sync_catalog" && key === "reset")) return listener("reset");
      if (
        changes.some(
          ({ table, key }) =>
            table === "sync_recovery" ||
            (table === "sync_frames" && key === undefined) ||
            // Every copy of a database was dropped, and with them the rows found by their keys.
            (table === "database_frames" && key === undefined) ||
            (table === "replica_search_entries" && key === "linked-title") ||
            (table === "download_pages" && key === "unavailable"),
        )
      )
        return listener("hide");
      const pages = new Set(
        changes.flatMap(({ table, key }) => {
          if (table === "replica_search_entries" && key?.startsWith("removed:")) return [key.slice("removed:".length)];
          if (table === "download_pages" && key?.startsWith("unavailable:")) return [key.slice("unavailable:".length)];
          return [];
        }),
      );
      if (pages.size) return listener(pages);
      if (
        changes.some(
          ({ table, key }) =>
            (table === "replica_search_entries" && key !== "retired") || ["sync_frames", "sync_catalog", "download_pages", "download_visits", "database_frames"].includes(table),
        )
      )
        listener();
    });
    return () => {
      this.listeners.delete(visibilityChanged);
      detach();
    };
  };

  onlineWriteContext = () =>
    this.frozen || this.replica.restoredFromBackup
      ? Promise.resolve(undefined)
      : this.replica.readSnapshot(function* (tx) {
          if (yield* recoveryLocked(tx)) return;
          const state = yield* readCatalogState(tx);
          if (state && !state.reset) return { generation: state.watermark.incarnation, session: state.session };
        });

  readSidebarSnapshot = async () => {
    await this.checkPolicyDeadlines();
    return readSidebarSnapshot(this.replica, this.frozen);
  };
  readPageTree = async () => (await this.readSidebarSnapshot()).tree;
  /** Read the page and its scoped journal from the same SQLite snapshot. */
  readDiscussion = async (id: string, panel = false) => {
    await this.checkPolicyDeadlines();
    return readDiscussion(this.replica, id, () => !this.frozen, panel);
  };
  supportsTasks = () => this.services.transport.personal?.support().tasks === true;

  readTasks = async () => {
    await this.checkPolicyDeadlines();
    return readTasks(this.replica, this.personalDataAvailable);
  };

  queueTask(observed: TaskRow, checked: boolean | undefined, at = new Date(this.now()), active = () => true) {
    const intent = { id: observed.id, observed, checked, today: taskToday(at) };
    return this.replica.write((tx) => queueTaskIn(tx, this.services, intent, () => active() && this.personalDataAvailable()));
  }

  /** Which task edits this server takes. Without its flag a control stays hidden and nothing is queued. */
  supportsTaskEdits = () => {
    const support = this.services.transport.personal?.support();
    return { dueDate: support?.tasks === true && support.taskSetDueDate === true, assignees: support?.tasks === true && support.taskSetAssignees === true && support.taskAssigneeDirectory === true };
  };

  queueTaskEdit(observed: TaskRow, edit: TaskEditIntent, active = () => true) {
    return this.replica.write((tx) => queueTaskEditIn(tx, this.services, { id: observed.id, observed, edit }, () => active() && this.personalDataAvailable()));
  }

  readonly taskAssignees = assigneeDirectories(async (pageId, signal) => {
    const personal = this.services.transport.personal;
    if (!personal?.taskAssignees || !this.supportsTaskEdits().assignees) throw new Error("Assignees are unavailable on this server.");
    return personal.taskAssignees(pageId, await this.services.transport.session(), signal);
  }, 64, () => this.replica);

  /** The people "@" offers in a comment. A server without formatting in comments from an iPad tells them to editors alone. */
  readonly commentPeople = assigneeDirectories(
    async (pageId, signal) => {
      const personal = this.services.transport.personal;
      if (!this.supportsCommentFormats() || !personal?.commentPeople) return this.taskAssignees.load(pageId, signal);
      return { ...(await personal.commentPeople(pageId, await this.services.transport.session(), signal)), groups: [] };
    },
    64,
    () => this.replica,
    true,
  );

  readInbox = async (): Promise<Inbox> => {
    await this.checkPolicyDeadlines();
    if (!this.personalDataAvailable()) return emptyInbox;
    const inbox = await this.replica.readSnapshot(readInbox);
    return this.personalDataAvailable() ? inbox : emptyInbox;
  };
  /** Whether this server has the one inbox: every kind of notice, and watching pages. */
  supportsNotices = () => this.services.transport.personal?.support().notices === true;

  queueNotices(action: NoticeAction) {
    if (!this.personalDataAvailable()) return Promise.reject(new Error("Finish account recovery before editing."));
    return this.replica.write((tx) => queueNoticesIn(tx, this.services, action));
  }

  readWatching = async (pageId: string, me: { id: string; name?: string }) => {
    await this.checkPolicyDeadlines();
    if (!this.personalDataAvailable()) return;
    const shown = await this.replica.readSnapshot((tx) => readShownWatching(tx, pageId, me));
    return this.personalDataAvailable() ? shown : undefined;
  };

  queueWatching(pageId: string, watching: boolean) {
    if (!this.personalDataAvailable()) return Promise.reject(new Error("Finish account recovery before editing."));
    return this.replica.write((tx) => queueWatchingIn(tx, this.services, pageId, watching));
  }

  /** `adding`: `ask` has the server add somebody, which answers alike. */
  askWatching = (pageId: string, ask: (pageId: string) => Promise<WatchInfo>, adding = false) =>
    askWatching(this.replica, { active: this.personalDataAvailable, context: this.onlineWriteContext, ask }, pageId, adding);

  readWatchedView = async (view: ViewTarget) => {
    await this.checkPolicyDeadlines();
    if (!this.personalDataAvailable()) return;
    const shown = await this.replica.readSnapshot((tx) => readShownView(tx, view));
    return this.personalDataAvailable() ? shown : undefined;
  };

  readWatchedViews = async () => {
    await this.checkPolicyDeadlines();
    if (!this.personalDataAvailable()) return;
    const shown = await this.replica.readSnapshot(readShownViews);
    return this.personalDataAvailable() ? shown : undefined;
  };

  queueViewWatching(view: ViewTarget, watching: boolean) {
    if (!this.personalDataAvailable()) return Promise.reject(new Error("Finish account recovery before editing."));
    return this.replica.write((tx) => queueViewWatchingIn(tx, this.services, view, watching));
  }

  askWatchedViews = (ask: () => Promise<WatchedView[]>) =>
    askViews(this.replica, { active: this.personalDataAvailable, context: this.onlineWriteContext, ask });

  /** Watching views and adding watchers, which came after the bell of a page. */
  supportsWatchedViews = () => this.services.transport.personal?.support().watchedViews === true;

  subscribeWatching = (listener: () => void) =>
    this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === watchingTable || table === watchedViewsTable || table === "sync_outbox" || table === "sync_frames" || table === "sync_recovery")) listener();
    });

  /** Whether this server says what a page has under "Links" and takes changes of it. */
  supportsPageLinks = () => this.services.transport.supportsLinkCommands?.() === true;

  readPageLinks = async (pageId: string) => {
    await this.checkPolicyDeadlines();
    if (!this.personalDataAvailable()) return;
    const shown = await this.replica.readSnapshot((tx) => readShownLinks(tx, this.replica, pageId));
    return this.personalDataAvailable() ? shown : undefined;
  };

  queuePageLink(change: LinkChange) {
    if (!this.personalDataAvailable()) return Promise.reject(new Error("Finish account recovery before editing."));
    return this.replica.write((tx) => queueLinkChangeIn(tx, this.replica, this.services, change));
  }

  private readonly askingLinks = new Map<string, Promise<void>>();

  /** One request at a time for a page, however many places show its links. */
  askPageLinks = (pageId: string, ask: (pageId: string) => Promise<LinkLists>) => {
    let asking = this.askingLinks.get(pageId);
    if (!asking) {
      asking = askLinks(this.replica, { active: this.personalDataAvailable, context: this.onlineWriteContext, ask, now: () => this.now() }, pageId)
        .finally(() => this.askingLinks.delete(pageId));
      this.askingLinks.set(pageId, asking);
    }
    return asking;
  };

  subscribePageLinks = (listener: () => void) =>
    this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === pageLinksTable || table === "sync_outbox" || table === "sync_frames" || table === "sync_catalog" || table === "database_frames" || table === "sync_recovery")) listener();
    });

  readDownloadedReminders = () => readDownloadedReminders(this.replica, () => !this.frozen && !this.replica.restoredFromBackup, this.now());

  supportsCommentWrites = () => this.services.transport.personal?.support().commentWrites === true;

  supportsCommentFormats = () => this.services.transport.personal?.support().commentFormats === true;
  supportsCommentReactions = () => this.services.transport.personal?.support().commentReactions === true;
  supportsCommentFileWrites = () => this.services.transport.personal?.support().commentFileWrites === true;
  supportsCommentFiles = () => this.services.transport.personal?.support().commentFiles === true;

  queueDiscussion(pageId: string, threadId: string, author: DiscussionAuthor, action: DiscussionAction) {
    if (this.frozen || this.replica.restoredFromBackup) return Promise.reject(new Error("Finish account recovery before editing."));
    return this.replica.write((tx) => queueDiscussionIn(tx, this.services, pageId, threadId, author, action));
  }

  syncTaskChanges = () => (this.running ? this.running.then(() => this.sync()) : this.sync());

  subscribeTasks = (listener: () => void) => this.subscribePersonalProjection(listener);

  subscribeDiscussion = (listener: () => void, pageId?: string) => {
    const stop = this.subscribePersonalProjection(listener);
    const close = pageId && this.personal?.openPanel(pageId, listener);
    return () => {
      stop();
      if (close) close();
    };
  };
  subscribeReminders = (listener: () => void) => this.subscribePersonalProjection(listener, true);

  private subscribePersonalProjection(listener: () => void, includeDownloads = false) {
    let hidden = this.frozen || this.replica.restoredFromBackup;
    const visibilityChanged = () => {
      const current = this.frozen || this.replica.restoredFromBackup;
      if (hidden === current) return;
      hidden = current;
      listener();
    };
    this.listeners.add(visibilityChanged);
    const detach = this.replica.subscribe(({ changes }) => {
      if (
        changes.some(
          ({ table }) =>
            (includeDownloads ? table === "personal_frames" || table === "personal_sync" : table.startsWith("personal_")) ||
            ["sync_outbox", "sync_catalog", "sync_frames", "sync_recovery"].includes(table) ||
            (includeDownloads && (table.startsWith("download_") || table === "push_preferences" || table === "replica_blob_holds")),
        )
      ) {
        listener();
      }
    });
    return () => {
      this.listeners.delete(visibilityChanged);
      detach();
    };
  }

  subscribeStatus = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readLocalFields = async (target: string) => {
    await this.checkPolicyDeadlines();
    return this.frozen ? {} : readLocalFields(this.replica, target);
  };
  readNotSent = async () => {
    await this.checkPolicyDeadlines();
    return this.frozen || this.replica.restoredFromBackup
      ? Promise.resolve([])
      : this.replica.readSnapshot(function* (tx) {
          if (yield* recoveryLocked(tx)) return [];
          const entries = yield* readOutbox(tx);
          const catalog = yield* readCatalogState(tx);
          const frames = yield* readFrames(tx);
          const trashed = pendingTrashedPages(frames, entries);
          return yield* withOfferNames(
            tx,
            notSent(
              entries.filter(({ command }) => !isTaskCommand(command) || (!catalog?.reset && !trashed.has(command.payload.pageId))),
              frames,
            ),
          );
        });

  };

  readNotSentCount = async () => {
    await this.checkPolicyDeadlines();
    return this.frozen || this.replica.restoredFromBackup
      ? Promise.resolve(0)
      : this.replica.readSnapshot(function* (tx) {
          if (yield* recoveryLocked(tx)) return 0;
          const [row] = yield* tx.all<{ count: number }>(`SELECT count(*) AS count FROM sync_outbox WHERE ${notSentFilter} AND ${visibleCommand}`);
          return row!.count;
        });

  };

  /**
   * Whether changes made here are locked, because the person may not edit what they belong to now. Which ones stays
   * unsaid: locked changes can't be shown, copied or discarded (docs/CLIENT-POLICY.md, "Locked edits").
   */
  readChangesLocked = async () => {
    await this.checkPolicyDeadlines();
    if (this.frozen || this.replica.restoredFromBackup) return false;
    return this.replica.readSnapshot(function* (tx) {
      if ((yield* recoveryLocked(tx)) || !(yield* supportsPendingEdits(tx))) return false;
      return (yield* hasHeldEdits(tx)) || (yield* hasDocumentEditHolds(tx));
    });
  };

  /** The shell uses pending targets for badges, dependent edits and waiting for new surfaces. */
  readPendingPageCommands = async () => {
    await this.checkPolicyDeadlines();
    return this.frozen || this.replica.restoredFromBackup
      ? Promise.resolve([])
      : this.replica.readSnapshot(function* (tx) {
          if (yield* recoveryLocked(tx)) return [];
          const resetting = !!(yield* readCatalogState(tx))?.reset;
          return yield* tx.all<{ id: string; type: CommandDraft["type"]; target: string }>(
            `SELECT id, json_extract(command, '$.type') AS type, coalesce(json_extract(command, '$.payload.id'), 'favorites') AS target
             FROM sync_outbox WHERE ${visibleCommand} AND state IN ('queued', 'sent') AND (type IN
               ('page.create', 'page.rename', 'page.move', 'page.trash', 'page.restore', 'page.duplicate', 'page.deletePermanently', 'page.setIcon', 'page.setCover', 'row.duplicate', 'favorite.add', 'favorite.remove', 'favorites.reorder')
               OR (type = 'row.create' AND json_extract(command, '$.payload.pageType') IN ('notebook', 'whiteboard')))
             AND (? = 0 OR type IN ('page.create', 'page.rename', 'page.move'))
             ORDER BY sequence`,
            [Number(resetting)],
          );
        });

  };

  /** Invalidate the sidebar for data changes and when the catalog becomes hidden or readable again. */
  subscribeSidebar = (listener: () => void, catalog = false) => {
    let hidden = this.frozen || this.replica.restoredFromBackup;
    const recoveryChanged = () => {
      const current = this.frozen || this.replica.restoredFromBackup;
      if (hidden === current) return;
      hidden = current;
      listener();
    };
    this.listeners.add(recoveryChanged);
    const detach = this.replica.subscribe(({ changes }) => {
      if (
        changes.some(
          ({ table, key }) =>
            table === "sync_frames" || table === "sync_outbox" || table === "file_page_outbox" || table === "sync_recovery" || table === documentEditHolds || table === pendingAccessChange ||
            (catalog && ["sidebar_revisions", "document_drafts", "document_trash", "sync_detached_updates"].includes(table)) || (table === "sync_catalog" && (catalog || key === "reset")),
        )
      )
        listener();
    });
    return () => {
      this.listeners.delete(recoveryChanged);
      detach();
    };
  };

  subscribeNotSent = (listener: () => void) =>
    this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === "sync_outbox" || table === "capture_queue" || table === "sync_recovery")) listener();
    });

  canCopyNotSent = async (id: string) => {
    const entries = await this.readNotSent();
    return entries.some(({ command }) => command.id === id);
  };

  discardNotSent = (id: string) => this.removeHeldEdit(id);

  private removeHeldEdit = async (id: string, beforeDiscard?: (tx: WriteTransaction) => Task<void>) => {
    await this.checkPolicyDeadlines();
    return this.frozen
      ? Promise.resolve(false)
      : this.replica
          .write(function* (tx) {
            if ((yield* recoveryLocked(tx)) || (yield* editHeld(tx, "command", id))) return false;
            if (beforeDiscard) yield* beforeDiscard(tx);
            return yield* discardNotSent(tx, id);
          })
          .then(async (discarded) => {
            if (discarded) await finishFilePurges(this.replica).catch(() => undefined);
            return discarded;
          });

  };

  /** Return null when the live values already satisfy the held intent. */
  async resubmitNotSent(
    id: string,
    {
      overwrite = false,
      expectedCells,
      expectedResolved,
      expectedBody,
      expectedTaskText,
      expectedTaskChecked,
      expectedTaskDate,
    }: {
      overwrite?: boolean;
      expectedCells?: Record<string, string>;
      expectedResolved?: boolean;
      expectedBody?: string;
      expectedTaskText?: string;
      expectedTaskChecked?: boolean;
      expectedTaskDate?: string | null;
    } = {},
  ): Promise<string | null> {
    if (this.frozen) throw new Error("Finish account recovery before editing.");
    await this.checkPolicyDeadlines();
    const { entries, frames, catalog } = await this.replica.readSnapshot(function* (tx) {
      if (yield* recoveryLocked(tx)) throw new Error("Finish account recovery before editing.");
      return { entries: yield* readOutbox(tx, true), frames: yield* readFrames(tx), catalog: yield* readCatalogState(tx) };
    });
    const entry = entries.find((candidate) => candidate.id === id && candidate.state === "not_sent");
    if (!entry) throw new Error("The edit is no longer available for review.");
    const { command } = entry;
    // The native Retry action calls send next. Let the planner recover the
    // original receipt instead of replacing an edit that may already exist.
    if (command.type === "row.setCells" && entry.reason === "exact_cell_bases_unavailable") {
      const { transport } = this.services;
      await transport.revalidateCellSupport?.();
      if (!transport.supportsExactCellBases?.() || (needsExactCellDependencies(entry) && !transport.supportsExactCellDependencies?.())) {
        throw new ConnectionError("update_server");
      }
      return id;
    }
    if (command.type === "gallery.create") throw new ConnectionError("cancelled");
    if (command.type === "page.setCover" && canRetryCoverPreparation(entry.reason, entry.effect.coverDraft?.kind)) return this.retryCoverPreparation(entry);
    if (command.type === "timer.log") return this.reviewTimerLog(id);
    if (isTaskEdit(command)) return this.resubmitTaskEdit({ ...entry, command }, expectedTaskText, expectedTaskDate);
    if (command.type === "task.check") {
      if (this.running) await this.running;
      const session = await this.services.transport.session();
      const catalog = await this.replica.readSnapshot(readCatalogState);
      if (!catalog || catalog.reset || catalog.session !== session || !this.personal || !this.supportsTasks())
        throw new Error("Refresh Tasks before retrying.");
      const at = new Date(this.now());
      await this.personal.pullStream({ session, generation: catalog.watermark.incarnation });
      const { rows } = await this.readTasks();
      const observed = rows.find((row) => row.id === command.payload.id && row.pageId === command.payload.pageId);
      const original = entry.effect.task;
      const repeated = !!(observed && original && differentTaskOccurrence(original, observed.value));
      if (
        !observed ||
        repeated ||
        observed.value.date !== (expectedTaskDate === undefined ? original?.date : expectedTaskDate) ||
        observed.value.text !== (expectedTaskText ?? command.payload.text) ||
        (expectedTaskChecked !== undefined && observed.value.checked !== expectedTaskChecked)
      ) {
        if (observed)
          await this.replica.write(function* (tx) {
            if (yield* recoveryLocked(tx)) return;
            yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET review_values = ? WHERE id = ? AND state = 'not_sent'", [
              JSON.stringify(taskReviewValues(observed.value)),
              id,
            ]);
          });
        throw new Error(repeated ? "The task already repeated." : "The task changed again. Review it before retrying.");
      }
      const intent = { id: observed.id, observed, checked: command.payload.checked, today: command.payload.today ?? taskToday(at) };
      return this.replica.write((tx) => queueTaskIn(tx, this.services, intent, this.personalDataAvailable, id));
    }
    if ((isInboxCommand(command) || isNoticeCommand(command)) && entry.reason === "inbox_unavailable") {
      // Automatic replay will use its original command once discovery permits it.
      await this.sync();
      return null;
    }
    if (isManyRowsCommand(command)) {
      // Once more for the rows that were refused, as a new change: under the old id the server would only repeat its answer.
      const ids = entry.effect.leftRows?.refused.flatMap((same) => same.ids) ?? command.payload.ids;
      if (!ids.length) throw new Error("No row is left to change.");
      await this.enqueue({ type: command.type, payload: { ...command.payload, ids }, base: {}, dependsOn: [] }, {}, undefined, undefined, undefined, id);
      return null;
    }
    if (isLinkCommand(command)) {
      const { type, payload } = command;
      await this.replica.write((tx) => queueLinkChangeIn(tx, this.replica, this.services, { type, payload, target: entry.effect.link?.target }, id));
      return null;
    }
    if (isNoticeCommand(command)) {
      await this.replica.write((tx) =>
        command.type === "page.watch"
          ? queueWatchingIn(tx, this.services, command.payload.id, command.payload.watching, id)
          : command.type === "view.watch"
            ? queueViewWatchingIn(tx, this.services, command.payload, command.payload.watching, id)
            : queueNoticesIn(tx, this.services, command, id),
      );
      return null;
    }
    if (command.type === "notification.read") {
      // From before the one inbox. Now a notice is read like the others.
      await this.replica.write((tx) => queueNoticesIn(tx, this.services, { type: "notices.read", payload: { ids: [command.payload.id] } }, id));
      return null;
    }
    if (isInboxCommand(command) && entry.reason === "conflicted") {
      const inbox = await this.readInbox();
      const item = inbox.items.find(({ id, pageId, reminder }) => reminder && id === command.payload.id && pageId === entry.effect.personal?.pageId);
      if (!item || !inbox.context) throw new Error("Refresh the inbox before retrying this action.");
      return (await dismissReminder(this, item, () => !this.frozen, inbox.context, id)) ?? null;
    }
    if (
      command.type === "button.press" ||
      command.type === "form.submit" ||
      isPropertyCommand(command) ||
      command.type === "presentation.update" ||
      command.type.startsWith("automation.") ||
      isTimerCommand(command) ||
      isInboxCommand(command)
    ) {
      throw new Error("Refresh the action definition in its feature before submitting it again.");
    }
    if (isViewCommand(command) || isSidebarCommand(command) || isPageActionCommand(command)) throw new Error("Review the current page before performing the action again.");
    const edited = Object.keys(compareEdit(command, entry.base_values, {}));
    if (expectedCells && edited.length !== Object.keys(expectedCells).length) throw new Error("The edit changed. Review it before replacing it.");
    const fields = edited.length ? edited : Object.keys(command.base);
    let observation: RevisionObservation | undefined;
    let discussionContext: CommandContext | undefined;
    if (isPersonalCommand(command)) {
      const pageId = entry.effect.personal?.pageId;
      if (pageId && entry.reason === "comment_not_cached") await this.refreshDiscussion(pageId);
      const session = await this.services.transport.session();
      const catalog = await this.replica.readSnapshot(readCatalogState);
      if (!pageId || !catalog || catalog.session !== session || catalog.reset) throw new Error("Refresh the account before retrying the comment.");
      const context = { session, generation: catalog.watermark.incarnation };
      discussionContext = context;
      if (isCommentWrite(command) && !this.supportsCommentWrites()) throw new Error("This server does not advertise comment writing.");
      if (command.type === "comment.create") {
        const page = await this.personal?.currentPage(pageId, context);
        const frame = frames.find((value) => value.type === "page" && value.id === pageId);
        if (!page || (frame?.type === "page" && frame.role === "viewer")) throw new Error("The discussion is unavailable for editing.");
        const existing = page.threads.find((thread) => thread.id === command.payload.id);
        if (existing) {
          const first = existing.comments.find((comment) => comment.id === command.payload.commentId);
          if (first?.body !== command.payload.body) throw new Error("The original delivery could not be confirmed.");
          if (!(await this.discardNotSent(id))) throw new Error("The edit is no longer available for review.");
          return null;
        }
        if (entry.wire_command && (entry.generation !== context.generation || entry.session !== context.session)) {
          throw new Error("The original delivery could not be confirmed.");
        }
      } else {
        const target = await this.personal?.currentTarget(targetId(command), pageId, context);
        if (!target) throw new Error("The discussion is unavailable for editing.");
        if (expectedResolved !== undefined && target.fields.resolved?.value !== expectedResolved) {
          throw new Error("The thread changed again. Refresh its resolution before retrying.");
        }
        if (expectedBody !== undefined && target.fields.body?.value !== expectedBody) {
          await this.replica.write(function* (tx) {
            if (yield* recoveryLocked(tx)) return;
            yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET review_values = ? WHERE id = ? AND state = 'not_sent'", [
              JSON.stringify(fieldValues(target)),
              id,
            ]);
          });
          throw new Error("The comment changed again. Review the current text before retrying.");
        }
        observation = { ...context, target };
      }
    } else if (fields.length) {
      observation = await this.revisions(targetId(command));
    }
    const values = fieldValues(observation?.target);
    const comparison = compareHeld(entry, values);
    const replaceCells = command.type === "row.setCells" ? (tx: WriteTransaction) => supersedeHeldCells(tx, entry) : undefined;
    const files = isCommentWrite(command) || command.type === "comment.reply" ? movedFiles(id, () => newCommandId(this.services)) : undefined;
    if (matchesIntent(comparison, frames) && !(observation && hasEarlierBacklink(entries, entry, observation.target))) {
      const place = rowPlace(command);
      if (command.type === "row.setCells" && place) {
        // The cells are there already: only the place is still to be sent.
        const { id: rowId, databaseId } = command.payload;
        const draft: CommandDraft = { type: "row.setCells", payload: { id: rowId, databaseId, values: {}, ...place }, base: {}, dependsOn: [] };
        return enqueue(this.replica, this.services, draft, {}, undefined, id, undefined, replaceCells);
      }
      if (!(await this.removeHeldEdit(id, replaceCells))) throw new Error("The edit is no longer available for review.");
      return null;
    }
    if (expectedCells && edited.some((field) => !expectedCells[field] || expectedCells[field] !== observation?.target.fields[field]?.revision)) {
      throw new Error("The server value changed again. Review it before replacing it.");
    }
    if (
      !overwrite &&
      edited.some((field) => {
        if (entry.effect.links?.[field]) return false;
        const compared = comparison[field]!;
        const current = observation?.target.fields[field];
        // A revision match proves the old value even for a migrated edit.
        return !current || (command.base[field] !== current.revision && (!Object.hasOwn(compared, "base") || !equalValue(compared.base, compared.current)));
      })
    ) {
      await this.replica.write(function* (tx) {
        if (yield* recoveryLocked(tx)) return;
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET review_values = ? WHERE id = ? AND state = 'not_sent'", [JSON.stringify(values), id]);
      });
      throw new Error("The server value changed. Review it and confirm overwrite to submit this edit.");
    }
    const base: CommandDraft["base"] = {};
    for (const key of fields) {
      const field = observation?.target.fields[key];
      if (!field) throw new Error("The server no longer supplies the edited field.");
      base[key] = field.revision;
    }
    const { id: _oldId, ...draft } = command;
    const effect = entry.effect.personal ? { ...entry.effect, personal: { ...entry.effect.personal, replyId: undefined, awaitBody: undefined } } : entry.effect;
    if (replaceCells) {
      effect.rowEditSequence ??= entry.sequence;
      delete effect.placeOn;
      // Links that are added and removed go with whatever the cell holds.
      for (const field of Object.keys(effect.links ?? {})) delete base[field];
    }
    // A new page, row or move into a parent created on this iPad still waits for that creation.
    const parentId =
      command.type === "page.create" || command.type === "page.move" ? command.payload.parentId : command.type === "row.create" ? command.payload.databaseId : null;
    const parent =
      parentId && catalog
        ? entries.findLast(
            (candidate) =>
              (candidate.state === "queued" || candidate.state === "sent") &&
              candidate.generation === catalog.watermark.incarnation &&
              candidate.session === catalog.session &&
              (candidate.command.type === "page.create" || candidate.command.type === "row.create") &&
              candidate.command.payload.id === parentId,
          )
        : undefined;
    // A parent that is itself waiting in Not sent must be retried first, or this one would fail as access_changed.
    // A parent the catalog lists exists on the server, even if its own create is listed under Not sent.
    if (
      parentId &&
      !parent &&
      !frames.some((frame) => frame.type === "page" && frame.id === parentId) &&
      entries.some(
        (candidate) =>
          candidate.state === "not_sent" &&
          (candidate.command.type === "page.create" || candidate.command.type === "row.create") &&
          candidate.command.payload.id === parentId,
      )
    )
      throw new RetryParentFirst();
    const dependsOn = parent ? [parent.id] : [];
    return enqueue(this.replica, this.services, { ...draft, base, dependsOn }, effect, observation ?? discussionContext, id, files?.take, files?.letGo ?? replaceCells);
  }

  /** Retry a held due date or assignee edit on the task as it is now, after the person reviewed it. */
  private async resubmitTaskEdit(entry: Entry & { command: TaskEdit }, expectedText?: string, expectedDate?: string | null) {
    const { command } = entry;
    if (this.running) await this.running;
    const session = await this.services.transport.session();
    const catalog = await this.replica.readSnapshot(readCatalogState);
    const supported = this.supportsTaskEdits()[command.type === "task.setDueDate" ? "dueDate" : "assignees"];
    if (!catalog || catalog.reset || catalog.session !== session || !this.personal || !supported) throw new Error("Refresh Tasks before retrying.");
    await this.personal.pullStream({ session, generation: catalog.watermark.incarnation });
    const { rows } = await this.readTasks();
    const observed = rows.find((row) => row.id === command.payload.id && row.pageId === command.payload.pageId);
    if (!observed || (expectedText !== undefined && observed.value.text !== expectedText) || (expectedDate !== undefined && observed.value.date !== expectedDate))
      throw new Error("The task changed again. Review it before retrying.");
    const base = entry.base_values.assignees as TaskAssignees | undefined;
    const edit: TaskEditIntent =
      command.type === "task.setDueDate"
        ? { type: command.type, date: command.payload.date, timeZone: command.payload.timeZone ?? deviceTimeZone() }
        : { type: command.type, ...rebaseAssignees(command.payload, base, observed.assignees ?? { userIds: [], groupIds: [] }) };
    return this.replica.write((tx) => queueTaskEditIn(tx, this.services, { id: observed.id, observed, edit }, this.personalDataAvailable, entry.id));
  }

  enqueue(
    command: CommandDraft,
    effect: LocalEffect = {},
    context?: CommandContext,
    project?: (tx: WriteTransaction, id: string) => Task<void>,
    guard?: (tx: WriteTransaction) => Task<void>,
    supersedes?: string,
  ) {
    if (this.frozen) return Promise.reject(new Error("Finish account recovery before editing."));
    if (command.type === "gallery.create") return Promise.reject(new ConnectionError("cancelled"));
    if (isViewCommand(command) || command.type === "presentation.update") return Promise.reject(new Error("Review this change in the database model."));
    if (isSidebarCommand(command) && !this.services.transport.supportsSidebarCommands?.()) {
      return Promise.reject(new Error("Page commands are unavailable on this server."));
    }
    if (isPageActionCommand(command) && !this.services.transport.supportsPageAction?.(pageActionCapabilities[command.type])) {
      return Promise.reject(new Error("This page action is unavailable."));
    }
    if (isPropertyCommand(command) && !this.supportsPropertyCommands()) {
      return Promise.reject(new Error("Property commands are unavailable on this server."));
    }
    return enqueue(this.replica, this.services, command, effect, context, supersedes, project, guard);
  }

  queueGallery(selection: GallerySelection, context: CommandContext, active: () => boolean) {
    const allowed = () => this.personalDataAvailable() && active() && this.services.transport.supportsGallery?.(!!selection.parentId) === true;
    const { session, generation } = context;
    const input = { ...selection };
    const { now, services } = this;
    return this.replica.write(function* (tx) {
      if (!allowed()) throw new ConnectionError("cancelled");
      const queuedAt = now();
      const payload = mobileGalleryCommandSchema.shape.payload.parse({
        ...input,
        anchorDate: localDay(new Date(queuedAt)),
        blueprintVersion: GALLERY_BLUEPRINT_VERSION,
      });
      if (payload.parentId && !(yield* canCreatePage(tx, payload))) throw new ConnectionError("forbidden");
      const clock = { randomBytes: services.randomBytes, now: () => queuedAt };
      const id = yield* enqueueIn(tx, clock, { type: "gallery.create", payload, base: {}, dependsOn: [] }, {}, { session, generation });
      yield* seedDocument(tx, payload.id, id);
      // A stale sheet or an account switch during the SQLite steps rolls back the insert.
      if (!allowed()) throw new ConnectionError("cancelled");
      return id;
    });
  }

  reviewGallery(id: string, pageId: string, active: () => boolean) {
    const available = () => active() && this.personalDataAvailable();
    return this.replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || (yield* recoveryLocked(tx)) || !available()) throw new ConnectionError("cancelled");
      const frames = yield* readFrames(tx);
      const entries = yield* readOutbox(tx);
      const latest = gallerySnapshot(catalog, frames, entries).status;
      if (latest?.command.id !== id || latest.openId !== pageId || !available()) throw new ConnectionError("cancelled");
      yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE id = ?", [id]);
      if (!available()) throw new ConnectionError("cancelled");
    });
  }

  async dismissGallery(id: string, active: () => boolean) {
    // Reconcile even an ambiguous attempt before unlocking a fresh selection.
    await this.checkPolicyDeadlines();
    if (!active()) throw new ConnectionError("cancelled");
    const context = await this.refreshSpaceCatalog(true);
    const available = () => active() && this.personalDataAvailable();
    await this.replica.write(function* (tx) {
      const current = yield* readCatalogState(tx);
      if (
        !current ||
        current.reset ||
        current.session !== context.session ||
        current.watermark.incarnation !== context.generation ||
        (yield* recoveryLocked(tx)) ||
        !available()
      )
        throw new ConnectionError("cancelled");
      yield* tx.run(
        { table: "sync_outbox" },
        `DELETE FROM sync_outbox WHERE id = ? AND state IN ('not_sent','applied') AND json_extract(command, '$.type') = 'gallery.create' AND ${visibleCommand}`,
        [id],
      );
    });
  }

  private async sendGallery(command: MobileGalleryCommand, { session, generation }: CommandContext, guard?: RequestOptions["beforeSend"]) {
    const { transport } = this.services;
    const denied = transport.checkGalleryAccess ? await transport.checkGalleryAccess(session, !!command.payload.parentId) : "gallery_unavailable";
    if (denied) throw new ConnectionError("forbidden", { serverCode: denied });
    const beforeSend = async () => {
      const catalog = await this.readSpaceCatalog();
      if (this.frozen || !catalog || catalog.reset || catalog.session !== session || catalog.generation !== generation) throw new ConnectionError("cancelled");
      if (!transport.supportsGallery?.(!!command.payload.parentId)) throw new ConnectionError("forbidden", { serverCode: "gallery_unavailable" });
      if (!catalog.spaces.some((space) => space.id === command.payload.workspaceId && galleryDestination(space)))
        throw new ConnectionError("forbidden", { serverCode: "no_permission" });
      if (commandTime(command.id) <= this.now() - MOBILE_COMMAND_RETENTION_MS) throw new ConnectionError("forbidden", { serverCode: "expired" });
      return guard?.();
    };
    await beforeSend();
    try {
      return await transport.commands({ incarnation: generation, commands: [command] }, session, { beforeSend });
    } catch (error) {
      // A late SQLite rollback returns the application's internal error. Keep
      // the sent envelope uncertain and isolate only this POST, never preflight.
      if (
        error instanceof ConnectionError &&
        error.code === "server_error" &&
        error.details.status === 500 &&
        error.details.serverCode === "internal" &&
        error.details.retryAfterMs === undefined
      )
        return "defer_gallery" as const;
      throw error;
    }
  }

  async stageCoverImage(pageId: string, pick: (path: string, limit: number) => Promise<CoverImage | null>): Promise<StagedCover | undefined> {
    if (this.frozen || this.replica.restoredFromBackup || !this.services.transport.supportsPageAction?.("setCover")) throw new ConnectionError("cancelled");
    const limit = await this.replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) throw new ConnectionError("cancelled");
      const latest = yield* latestCover(tx, pageId);
      return yield* coverRoom(tx, latest?.replaceable ? latest.id : undefined);
    });
    if (!limit) throw new ConnectionError("request_too_large", { serverCode: "cover_storage_limit" });
    const stage = await this.replica.createAuthoredFile();
    let keep = false;
    try {
      if (this.frozen) return;
      let file;
      try {
        file = await pick(stage.path, limit);
      } catch (error) {
        if (error instanceof ConnectionError && error.code === "request_too_large" && limit < coverAssetLimit) {
          throw new ConnectionError("request_too_large", { serverCode: "cover_storage_limit" });
        }
        throw error;
      }
      if (!file || this.frozen) return;
      assertCoverImage(file, limit);
      if (!(await this.replica.hasProvisionalStage(stage.id))) return;
      keep = true;
      return { ...file, stageId: stage.id };
    } finally {
      if (!keep) await this.replica.discardPickerStage(stage.id).catch(() => undefined);
    }
  }

  discardCoverStage = async (id: string) => {
    await this.replica.discardStaging(id).catch(() => undefined);
  };

  async enqueueCover(
    draft: Extract<CommandDraft, { type: "page.setCover" }>,
    effect: LocalEffect,
    observation?: RevisionObservation,
    file?: StagedCover,
  ) {
    if (this.frozen || this.replica.restoredFromBackup || !this.services.transport.supportsPageAction?.("setCover")) {
      throw new Error("This page action is unavailable.");
    }
    const { services, replica } = this;
    const commit = function* (tx: WriteTransaction): Task<string> {
      if (replica.restoredFromBackup) throw new Error("Refresh the account before editing.");
      const old = yield* latestCover(tx, draft.payload.id);
      if (old?.replaceable && draft.dependsOn.includes(old.id)) {
        const previous = JSON.parse(old.command) as typeof draft;
        const previousValues = JSON.parse(old.base_values) as Record<string, MobileCommandTarget["fields"][string]["value"]>;
        const revision = previous.base.cover;
        const target: RevisionObservation["target"] = { id: draft.payload.id, fields: typeof revision === "string" && Object.hasOwn(previousValues, "cover")
          ? { cover: { revision, value: previousValues.cover! } }
          : {} };
        observation = { session: old.session, generation: old.generation, target };
        draft = { ...draft, base: previous.base, dependsOn: previous.dependsOn };
        yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE id = ? AND state = 'queued' AND wire_command IS NULL AND ${visibleCommand}`, [old.id]);
      }
      const id = yield* enqueueIn(tx, services, draft, effect, observation);
      if (effect.coverDraft) yield* keepCoverDraft(tx, id, file);
      return id;
    };
    if (file) {
      assertCoverImage(file);
      try {
        await replica.publishBlob(file.stageId, {
          hash: file.hash, size: file.size, owner: "cover:" + file.stageId, pendingUploadId: file.stageId,
        }, function* (tx) {
          yield* commit(tx);
        }, {
          onCleanupError: () => console.warn("Committed cover stage cleanup deferred"),
        });
      } catch (error) {
        await replica.collectBlob(file.hash).catch(() => undefined);
        throw error;
      }
    } else await replica.write(commit);
    // Replacement and explicit cleanup persist their unlink intent before touching disk.
    await finishFilePurges(replica).catch(() => undefined);
  }

  /** More taps on one cover's Retry wait for the first, so the server is asked once. */
  private retryCoverPreparation(entry: Entry): Promise<string> {
    const running = this.coverRetries.get(entry.id);
    if (running) return running;
    const retry = this.requeueCover(entry).finally(() => this.coverRetries.delete(entry.id));
    this.coverRetries.set(entry.id, retry);
    return retry;
  }

  private async requeueCover(entry: Entry) {
    if (isStorageLimit(entry.reason)) {
      const { transport } = this.services;
      const pageId = targetId(entry.command);
      const workspaceId = await this.replica.readSnapshot((tx) => listedSpace(tx, pageId));
      if (!transport.checkStorage) throw new ConnectionError("offline", { delivery: "unsent" });
      await transport.checkStorage(workspaceId);
      // The account, its access or the cover can have changed during that read. The write below checks the rest.
      if (this.frozen) throw new Error("Finish account recovery before editing.");
      await this.checkPolicyDeadlines();
    }
    await this.replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || catalog.session !== entry.session || catalog.watermark.incarnation !== entry.generation || (yield* recoveryLocked(tx))) {
        throw new Error("Refresh the account before retrying this cover.");
      }
      const [current] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + targetId(entry.command)]);
      if (!current || !canEditPageTitle(JSON.parse(current.frame))) throw new Error("The page is not available for editing.");
      const result = yield* tx.run(
        { table: "sync_outbox", key: entry.id },
        `UPDATE sync_outbox SET state = 'queued', reason = NULL
         WHERE id = ? AND state = 'not_sent' AND reason = ? AND wire_command IS NULL AND ${visibleCommand}`,
        [entry.id, entry.reason],
      );
      if (!result.changes) throw new Error("The edit is no longer available for review.");
      yield* tx.run({ table: "page_cover_drafts", key: entry.id }, "UPDATE page_cover_drafts SET attempts = 0, retry_at = 0 WHERE command_id = ?", [entry.id]);
    });
    return entry.id;
  }

  private coverPreparationAllowed() {
    return !this.frozen && !this.replica.restoredFromBackup && !this.replica.closeSignal.aborted &&
      (this.services.coverPreparationAllowed?.() ?? true);
  }

  suspendCoverPreparation = () => {
    this.coverTask?.abort.abort();
    this.commentFileTask?.abort.abort();
  };
  drainCoverPreparation = () => (this.coverTask || this.commentFileTask ? Promise.all([this.coverTask?.work, this.commentFileTask?.work]) : undefined);

  /** Sends the files of a comment that waits for them, and then the comment. */
  private sendCommentFiles(context: CommandContext, id: string) {
    if (this.commentFileTask || !this.coverPreparationAllowed()) return;
    const { replica, services } = this;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    replica.closeSignal.addEventListener("abort", cancel, { once: true });
    const unsubscribe = replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => (table === "sync_catalog" && key === "reset") || table === "sync_recovery" || (table === pendingAccessChange && key === id))) cancel();
    });
    let done = false;
    const work = (async () => {
      const refused = await sendCommentFiles(replica, services.commentUploads, context, id, {
        now: () => this.now(),
        requestId: () => newCommandId(services),
        signal: abort.signal,
      });
      if (abort.signal.aborted || !this.coverPreparationAllowed()) return;
      done = true;
      if (!refused) return;
      await replica.write(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (catalog?.session !== context.session || catalog.watermark.incarnation !== context.generation || (yield* recoveryLocked(tx))) return;
        if (refused === "mobile_generation_changed") return yield* markReset(tx, "generation_changed");
        const [queued] = yield* tx.all<{ command: string }>("SELECT command FROM sync_outbox WHERE id = ? AND state = 'queued'", [id]);
        if (queued) yield* report(tx, id, refused, JSON.parse(queued.command));
      });
    })()
      .catch(() => undefined)
      .finally(() => {
        unsubscribe();
        replica.closeSignal.removeEventListener("abort", cancel);
        this.commentFileTask = undefined;
        if (done) this.prepared();
      });
    this.commentFileTask = { abort, work };
  }

  /** What a command waited for is there: send it, after the pass that is running. */
  private prepared() {
    void Promise.resolve(this.running)
      .then(() => {
        if (!this.coverPreparationAllowed()) return;
        if (this.services.coverPreparationFinished) this.services.coverPreparationFinished();
        else return this.sync();
      })
      .catch(() => undefined);
  }

  private prepareNextCover(context: CommandContext, request: CoverPreparation) {
    if (this.coverTask || !this.coverPreparationAllowed()) return;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    this.replica.closeSignal.addEventListener("abort", cancel, { once: true });
    const unsubscribe = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => (table === "sync_catalog" && key === "reset") || table === "sync_recovery" ||
        (table === pendingAccessChange && key === request.id))) cancel();
    });
    const allowed = () => !abort.signal.aborted && this.coverPreparationAllowed();
    let requestSync = false;
    const work = (async () => {
      let prepared: Awaited<ReturnType<typeof uploadCoverDraft>>;
      let failure: unknown;
      try {
        if (request.readFailure !== undefined) throw request.readFailure;
        prepared = await uploadCoverDraft(this.replica, this.services.transport.prepareCover, context, request, this.now(), abort.signal);
        if (!prepared) {
          requestSync = allowed();
          return;
        }
      } catch (error) {
        if (error instanceof ConnectionError && (error.code === "cancelled" || stopping.has(error.code))) return;
        failure = error;
      }
      if (!allowed()) return;
      const id = request.id;
      const now = this.now();
      const readBackoff = await this.replica.write(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (!catalog || catalog.reset || catalog.session !== context.session || catalog.watermark.incarnation !== context.generation ||
          (yield* recoveryLocked(tx)) || !allowed()) return;
        const [current] = yield* tx.all<{ command: string; retry_at: number }>(
          `SELECT o.command, d.retry_at FROM sync_outbox AS o JOIN page_cover_drafts AS d ON d.command_id = o.id
           WHERE o.id = ? AND o.session = ? AND o.generation = ? AND o.state = 'queued' AND o.wire_command IS NULL AND (d.prepared IS NULL OR ? = 1)`,
          [id, context.session, context.generation, Number(request.readFailure !== undefined)],
        );
        if (!current || !allowed()) return;
        if (current.retry_at > now) return true;
        if (prepared) {
          yield* tx.run({ table: "page_cover_drafts", key: id }, "UPDATE page_cover_drafts SET prepared = ?, retry_at = 0 WHERE command_id = ?", [JSON.stringify(prepared), id]);
        } else if (failure instanceof ConnectionError && failure.details.serverCode === "mobile_generation_changed") {
          yield* markReset(tx, "generation_changed");
        } else {
          const retryAfter = coverRetryDelay(failure);
          if (retryAfter !== undefined && (yield* deferCover(tx, id, now, retryAfter))) return;
          const reason = retryAfter === undefined ? coverFailure(failure, request.draft.kind) : "cover_retry_exhausted";
          if (reason === "no_permission") yield* holdEdit(tx, "command", id);
          yield* report(tx, id, reason ?? "cover_refused", JSON.parse(current.command));
        }
      });
      requestSync = !readBackoff;
    })().catch(() => undefined).finally(() => {
      unsubscribe();
      this.replica.closeSignal.removeEventListener("abort", cancel);
      this.coverTask = undefined;
      if ((!requestSync && !abort.signal.aborted) || !this.coverPreparationAllowed()) return;
      this.prepared();
    });
    this.coverTask = { abort, work };
  }

  async cancelPermanentDelete(id: string): Promise<CancelPermanentDelete> {
    await this.checkPolicyDeadlines();
    const available = () => !this.frozen && !this.replica.restoredFromBackup && !this.replica.closeSignal.aborted;
    if (!available()) return "unavailable";
    return this.replica.write(function* (tx) {
      if ((yield* recoveryLocked(tx)) || !available()) return "unavailable";
      return yield* cancelPermanentDelete(tx, id);
    });
  }

  async pendingCover(pageId: string) {
    await this.checkPolicyDeadlines();
    if (this.frozen || this.replica.restoredFromBackup) return;
    const draft = await this.replica.readSnapshot(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (!catalog || catalog.reset || (yield* recoveryLocked(tx))) return;
      const [row] = yield* tx.all<{ draft: string }>(
        `SELECT json_extract(effect, '$.coverDraft') AS draft FROM sync_outbox
        WHERE json_extract(command, '$.type') = 'page.setCover' AND json_extract(command, '$.payload.id') = ?
          AND state IN ('queued', 'sent') AND session = ? AND generation = ? AND ${visibleCommand} ORDER BY sequence DESC LIMIT 1`,
        [pageId, catalog.session, catalog.watermark.incarnation],
      );
      return row?.draft ? JSON.parse(row.draft) as NonNullable<LocalEffect["coverDraft"]> : undefined;
    });
    if (!draft || this.frozen) return;
    const path = draft.kind === "file" ? await this.replica.originalPath(draft.hash) : undefined;
    if (!this.frozen) return { uri: path ? "file://" + encodeURI(path) : draft.kind === "photo" ? draft.thumb : undefined };
  }

  markUnsupportedTimerReviewShown(id: string) {
    return this.replica.write(function* (tx) {
      if (yield* recoveryLocked(tx)) return;
      yield* tx.run({ table: "sync_outbox" },
        `UPDATE sync_outbox SET effect = json_set(effect, '$.timer.log.unsupportedReviewShown', json('true')) WHERE id = ? AND state = 'not_sent' AND json_extract(command, '$.type') = 'timer.log' AND ${visibleCommand}`,
        [id]);
    });
  }

  async reviewTimerLog(id: string, review?: TimerLogReview) {
    if (!this.supportsTimerTracking()) throw new Error("Tracker operations are unavailable.");
    await this.checkPolicyDeadlines();
    const context = await this.onlineWriteContext();
    if (!context) throw new Error("Refresh the account before retrying this log.");
    const { replica, services, supportsTimerTracking } = this;
    const available = () => !this.frozen && supportsTimerTracking();
    return this.replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (
        !available() ||
        (yield* recoveryLocked(tx)) ||
        !catalog ||
        catalog.reset ||
        catalog.session !== context.session ||
        catalog.watermark.incarnation !== context.generation
      )
        throw new Error("Refresh the account before retrying this log.");
      const entry = (yield* readOutbox(tx, true)).find((candidate) => candidate.id === id && candidate.state === "not_sent");
      if (entry?.command.type !== "timer.log") throw new Error("The log is no longer available for review.");
      const { command } = entry;
      const sameGeneration = entry.generation === context.generation;
      const restored = !sameGeneration && entry.reason === "timer_log_generation_changed";
      const expired = timerLogIsExpired(entry.reason);
      const canRenew = sameGeneration && expired && hasTimerLogRun(command);
      if ((!sameGeneration && !restored) || (entry.wire_command && !entry.receipt && !canRenew) || (!sameGeneration && expired))
        throw new Error("The original delivery could not be confirmed.");
      if (
        !canRetryTimerLog(entry.reason) ||
        entry.effect.timer?.log?.candidate ||
        entry.effect.timer?.log?.promptSession !== undefined ||
        (expired && !hasTimerLogRun(command))
      )
        throw new Error("This Timer entry cannot be retried.");

      const input = command.payload.input;
      const destination = readTimerDestination(input.destination);
      if (destination && !(yield* originalTimerGrant(tx, destination, entry.effect.timer?.log?.workspaceGrant))) throw new Error("no_permission");
      const trackerId = input.trackerId;
      if (typeof trackerId !== "string") throw new Error("Refresh the account before retrying this log.");
      const { reason, tracker } = yield* readTrackerAccess(tx, replica, context, trackerId);
      if (reason || !tracker) throw new Error(reason);
      if (typeof input.databaseId === "string" && input.databaseId !== tracker.databaseId) throw new Error("definition_edited");
      const [claim] = yield* tx.all<{ command_id: string }>("SELECT command_id FROM timer_log_claims WHERE run_key = ?", [
        typeof input.runKey === "string" ? input.runKey : "",
      ]);
      if (claim?.command_id !== id) throw new Error("The log is no longer available for review.");

      let nextInput = input;
      if (review) {
        const { start, end, minutes, fields, comment } = review;
        const result = validateTimerReview(start, end, minutes);
        if ("error" in result) throw new Error(result.error);
        if (!timerLogLongEnough(result, tracker)) throw new Error("shortLog");
        if (
          !trackerFieldsSchema.safeParse(fields).success ||
          !trackerFieldsReady(tracker, fields) ||
          Object.keys(fields).some((key) => !tracker.pickers.some(({ propertyId }) => propertyId === key)) ||
          comment.length > TIMER_COMMENT_LIMIT
        )
          throw new Error("validation");
        nextInput = { ...input, start, end, focusMs: result.focusMs, fields, comment };
      } else if (expired || entry.reason === "timer_log_range") {
        throw new Error("This Timer entry requires review.");
      }

      const tooOld = commandTime(command.id) <= (services.now ?? Date.now)() - MOBILE_COMMAND_RETENTION_MS;
      const renewed = canRenew || tooOld || entry.effect.timer?.log?.renewed;
      if (renewed && services.transport.personal?.support().timerLogRenewal !== true) throw new Error("timer_log_renewal_unavailable");
      const edited = !!review && !equalValue(input, nextInput);
      const replaced = canRenew || tooOld || (entry.wire_command && edited);
      const commandId = replaced ? newCommandId(services) : command.id;
      if (canRenew && entry.wire_command && !nextInput.previousEntryId) {
        nextInput = { ...nextInput, previousEntryId: entry.wire_command.id };
      }
      const next = parseTimerCommand({ ...command, id: commandId, payload: { id: commandId, input: nextInput } });
      const log = { ...entry.effect.timer?.log };
      delete log.recovery;
      if (edited) log.reviewEdited = true;
      delete log.review;
      if (renewed) log.renewed = true;
      if (restored || canRenew) delete log.prerequisite;
      if (entry.wire_command && !replaced) log.retry = true;
      else delete log.retry;
      yield* tx.run(
        { table: "sync_outbox" },
        `UPDATE sync_outbox SET command = ?, state = 'queued', reason = NULL, receipt = NULL, receipt_visible = 0, wire_command = NULL,
          session = ?, generation = ?, effect = json_set(effect, '$.timer.log', json(?)) WHERE id = ?`,
        [JSON.stringify(next), context.session, context.generation, JSON.stringify(log), id],
      );
      if (restored) yield* tx.run({ table: "timer_log_claims" }, "UPDATE timer_log_claims SET generation = ? WHERE command_id = ?", [context.generation, id]);
      return commandId;
    });
  }

  supportsTimerTracking = () => this.services.transport.personal?.support().timerTracking === true;

  boundTimerAccount = () => this.services.transport.personal?.support().timerLogDestination === true
    ? this.services.transport.timerLogAccountId : undefined;

  private claimTimerLog: ClaimTimerLog = (tx, candidate, context, prerequisite, promptSession) => {
    const { services, supportsTimerTracking, boundTimerAccount } = this;
    return (function* () {
      const sessionStart = candidate.state.sessionStart;
      const run = candidate.run;
      const originUnverified = !run && !!boundTimerAccount();
      const effect = {
        prerequisite, sessionStart, candidate, promptSession, workspaceGrant: run?.workspaceGrant,
        ...(originUnverified && { originUnverified: true }),
      };
      const prepared = originUnverified
        ? { kind: "unresolved", reason: "no_permission", databaseId: undefined } as const
        : yield* prepareTimerLog(tx, context, candidate, effect);
      if (prepared.kind === "short") return prepared.runKey;
      if (prepared.kind === "skip") return;

      const id = newCommandId(services);
      if (prepared.kind === "ready" && !(yield* reserveTimerRun(tx, context.generation, prepared.input.runKey, id))) return;
      const reason = supportsTimerTracking() ? prepared.reason : "timer_unavailable";
      const input = prepared.kind === "ready" ? prepared.input : { trackerId: candidate.state.trackerId, ...(prepared.databaseId && { databaseId: prepared.databaseId }) };
      const draftRef = prepared.kind === "ready" && run?.scope && !prepared.input.comment && !Object.keys(prepared.input.fields).length
        ? services.timerRecoveryRef?.()
        : undefined;
      yield* enqueueIn(
        tx,
        services,
        {
          type: "timer.log",
          base: {},
          dependsOn: [],
          payload: {
            id,
            input: { ...input, ...(run && { destination: run.destination }) },
          },
        },
        { timer: { log: {
          ...(prepared.kind === "ready" ? prepared.effect : effect),
          ...(draftRef && run?.scope && { recovery: { ...run.scope, draftRef } }),
        } } },
        context,
        undefined,
        undefined,
        id,
      );
      if (originUnverified || (prepared.kind === "unresolved" && prepared.databaseId) ||
          (run && !(yield* originalTimerGrant(tx, run.destination, run.workspaceGrant)))) yield* holdEdit(tx, "command", id);
      if (reason)
        yield* tx.run(
          { table: "sync_outbox", key: reason === "timer_tracker_needs_refresh" ? trackerRefreshChange : undefined },
          "UPDATE sync_outbox SET state = 'not_sent', reason = ? WHERE id = ?",
          [reason, id],
        );
    })();
  };

  enqueueViews<T>(
    plan: (tx: WriteTransaction, queue: (draft: ViewDraft, effect: LocalEffect, context: CommandContext, supersedes?: string) => Task<string>) => Task<T>,
  ) {
    const { replica, services } = this;
    if (this.frozen || replica.restoredFromBackup || services.transport.supportsViewCommands?.() !== true) {
      return Promise.reject(new Error("View commands are unavailable."));
    }
    const guard = () => {
      if (this.frozen || !services.transport.supportsViewCommands?.()) throw new Error("View commands are unavailable.");
    };
    return replica.write(function* (tx) {
      const queue = (draft: ViewDraft, effect: LocalEffect, context: CommandContext, supersedes?: string) =>
        enqueueIn(tx, services, draft, effect, context, supersedes, guard);
      return yield* plan(tx, queue);
    });
  }

  enqueuePresentation<T>(
    plan: (tx: WriteTransaction, queue: (draft: PresentationDraft, effect: LocalEffect, context: CommandContext, supersedes?: string) => Task<string>) => Task<T>,
  ) {
    const { replica, services } = this;
    const guard = () => {
      if (this.frozen || replica.restoredFromBackup) throw new Error("Refresh the account before editing.");
    };
    return replica.write(function* (tx) {
      guard();
      return yield* plan(tx, (draft, effect, context, supersedes) => enqueueIn(tx, services, draft, effect, context, supersedes, guard));
    });
  }

  enqueueRelatedRows(link: RowCommandWrite<"row.setCells">, effect: LocalEffect, rows: readonly RowCommandWrite<"row.create">[]): Promise<string> {
    const { replica, services } = this;
    const frozen = () => this.frozen;
    return replica.write(function* (tx) {
      if (frozen() || replica.restoredFromBackup) throw new Error("Refresh the account before editing.");
      const relatedRowTargets = { ...effect.relatedRowTargets };
      const relatedRowCreates: string[] = [];
      for (const { draft, effect = {}, context, guard } of rows) {
        const id = yield* enqueueIn(tx, services, draft, effect, context, undefined, guard);
        relatedRowCreates.push(id);
        relatedRowTargets[id] = draft.payload.id;
      }
      const dependsOn = [...link.draft.dependsOn, ...relatedRowCreates];
      return yield* enqueueIn(tx, services, { ...link.draft, dependsOn }, { ...effect, relatedRowCreates, relatedRowTargets }, link.context, undefined, link.guard);
    });
  }

  enqueueTimer(
    drafts: PlannedTimerDraft[],
    context: CommandContext,
    project: (tx: WriteTransaction, ids: string[], claim: ClaimTimerLog) => Task<void>,
    guard: (tx: WriteTransaction) => Task<void>,
  ) {
    if (!this.personalDataAvailable()) return Promise.reject(new Error("Refresh the account before editing."));
    const { replica, services, claimTimerLog } = this;
    return replica.write(function* (tx) {
      yield* guard(tx);
      const ids: string[] = [];
      for (const { local, ...draft } of drafts) {
        const previous = ids.at(-1);
        const command = previous ? { ...draft, dependsOn: [previous, ...draft.dependsOn] } : draft;
        ids.push(yield* enqueueIn(tx, services, command, local ? { timer: local } : {}, context));
      }
      yield* project(tx, ids, claimTimerLog);
    });
  }

  supportsPropertyCommands() {
    return this.services.transport.supportsPropertyCommands?.() === true;
  }

  async revisions(id: string, field?: "location" | "icon" | "cover") {
    if (this.frozen) throw new Error("Finish account recovery before loading revisions.");
    const session = await this.services.transport.session();
    const target = await this.services.transport.revisions(id, session, field);
    return { session, generation: target.incarnation, target };
  }

  readSidebarRevision = (id: string): Promise<RevisionObservation | undefined> =>
    this.frozen || this.replica.restoredFromBackup
      ? Promise.resolve(undefined)
      : this.replica.readSnapshot(function* (tx) {
          if (yield* recoveryLocked(tx)) return;
          const [row] = yield* tx.all<{ observation: string }>(
            `SELECT observation FROM sidebar_revisions AS revisions JOIN sync_catalog AS catalog
               ON revisions.session = catalog.session AND revisions.generation = json_extract(catalog.watermark, '$.incarnation')
             WHERE revisions.page_id = ? AND catalog.reset IS NULL AND EXISTS (SELECT 1 FROM sync_frames WHERE key = ?)`,
            [id, "page:" + id],
          );
          if (row) return JSON.parse(row.observation) as RevisionObservation;
        });

  async rememberSidebarRevision(observation: RevisionObservation): Promise<void> {
    if (this.frozen || this.replica.restoredFromBackup) return;
    const { session, generation, target } = observation;
    await this.replica.write(function* (tx) {
      if (yield* recoveryLocked(tx)) return;
      yield* tx.run(
        { table: "sidebar_revisions", key: target.id },
        `INSERT OR REPLACE INTO sidebar_revisions (page_id, session, generation, observation)
         SELECT ?, session, ?, ? FROM sync_catalog
         WHERE session = ? AND json_extract(watermark, '$.incarnation') = ? AND EXISTS (SELECT 1 FROM sync_frames WHERE key = ?)`,
        [target.id, generation, JSON.stringify(observation), session, generation, "page:" + target.id],
      );
    });
  }

  async lifecycleRevision(id: string, expected: number | null, online: boolean) {
    const context = await this.onlineWriteContext();
    if (!context) return;
    if (!online) return readLifecycleRevision(this.replica, id, expected);
    const transport = this.services.transport;
    try {
      if ((await transport.session()) !== context.session || this.frozen) return;
      const observation = await readRemoteLifecycle(transport, context, id, expected);
      const current = await this.onlineWriteContext();
      if (!observation || current?.session !== context.session || current.generation !== context.generation) return;
      await rememberLifecycle(this.replica, observation, expected);
      return observation;
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      if (error.details.status === 404) return;
      if (!["offline", "timeout", "server_error", "throttled"].includes(error.code)) throw error;
      const current = await this.onlineWriteContext();
      if (current?.session === context.session && current.generation === context.generation) {
        return readLifecycleRevision(this.replica, id, expected);
      }
    }
  }

  private recentPageActions: string[] = [];

  prioritizePageAction(id: string) {
    this.recentPageActions = [id, ...this.recentPageActions.filter((previous) => previous !== id)].slice(0, 20);
  }

  async loadTrash(cursor: MobileCatalogTrashPage["cursor"]) {
    const context = await this.onlineWriteContext();
    const transport = this.services.transport;
    if (!context || !transport.trash || (await transport.session()) !== context.session || this.frozen) return;
    const result = await transport.trash(cursor, context.session);
    const current = await this.onlineWriteContext();
    if (current?.session !== context.session || current.generation !== context.generation || (result.cursor && result.cursor.generation !== context.generation))
      return;
    await rememberPagedTrashRevisions(this.replica, transport, context, result.pages).catch(() => undefined);
    if (!this.frozen) return result;
  }

  /** Fences the next replay and lets accepted work drain. Recovery owns the replica from here. */
  freeze(keepPolicyForSignOut = false) {
    this.frozen = true;
    if (!keepPolicyForSignOut) this.endPolicySession();
    this.filePages.cancel();
    this.suspendCoverPreparation();
    this.personal?.cancelBackfill();
    this.libraryLinks?.stop();
    this.publish({ phase: "paused", reason: "account_recovery" });
  }

  /** The caller has selected this account. The server must confirm a new session. */
  async resumeExpiredSession(expiredSession: string | null): Promise<SyncState> {
    await this.drain();
    const session = await this.services.transport.session();
    if (session === expiredSession) return { phase: "paused", reason: "account_recovery" };
    await this.snapshot(session, true);
    this.frozen = false;
    return this.signedIn();
  }

  drain() {
    const pass = this.running ?? (this.checkingDiscussion ?? this.checkingSpaces ?? this.removingSpace)?.catch(() => undefined);
    const upload = this.frozen && this.filePages.drain();
    return upload ? Promise.all([pass, upload]).then(([result]) => result) : pass;
  }

  /** A deliberate request or a live pin refreshes just this discussion. */
  async refreshDiscussion(id: string, check?: PageCheck): Promise<void> {
    if (!this.personal) return;
    while (this.running || this.checkingDiscussion || this.checkingSpaces || this.removingSpace) {
      await this.drain()?.catch(() => undefined);
    }
    if (this.frozen || this.replica.restoredFromBackup || check?.signal?.aborted) return;
    this.checkingDiscussion = (async () => {
      const catalog = await this.replica.readSnapshot(function* (tx) {
        if (check) yield* check(tx);
        if (!(yield* recoveryLocked(tx))) return yield* readCatalogState(tx);
      });
      if (!catalog || catalog.reset || this.frozen) return;
      const session = await this.services.transport.session(check && { signal: check.signal, beforeSend: pageDispatch(this.replica, check) });
      if (catalog.session !== session || this.frozen || check?.signal?.aborted) return;
      try {
        await this.personal!.refreshPage(id, { session, generation: catalog.watermark.incarnation }, check);
      } catch (error) {
        if (error instanceof ConnectionError && error.details.serverCode === "personal_reset" && error.details.reason === "generation_changed") {
          await this.reset("generation_changed");
        }
        throw error;
      }
    })().finally(() => {
      this.checkingDiscussion = undefined;
    });
    return this.checkingDiscussion;
  }

  sendCapture = async (capture: Capture): Promise<Outcome> => {
    const { transport } = this.services;
    if (!transport.captureCommand) throw new ConnectionError("update_server");
    const session = await transport.session();
    const cached = await this.readSpaceCatalog();
    const scoped = capture.destination.pageId !== null || this.policies?.hasLimit("") === true;
    const context = !scoped && cached && !cached.reset && cached.session === session ? cached : await this.refreshSpaceCatalog(true);
    const id = mobileCommandIdSchema.safeParse(capture.clientId).success ? capture.clientId : this.newSpaceAdminKey();
    if (id !== capture.clientId && !(await this.capture.assignCommandId(capture, id))) throw new ConnectionError("cancelled");
    const parsed = mobileCaptureCommandSchema.safeParse({
      id, type: "inbox.capture", base: {}, dependsOn: [], payload: { ...capture.input, id: capture.id },
    });
    if (!parsed.success) throw new ConnectionError("malformed");
    const beforeSend = async () => {
      const current = await this.readSpaceCatalog();
      if (!current || current.reset || current.session !== context.session || current.generation !== context.generation) {
        throw new ConnectionError("cancelled", { delivery: "unsent" });
      }
      const replica = this.replica;
      return replica.prepareDispatch(function* (tx) {
        const permitted = yield* capturePermission(tx, replica, capture.id, true);
        return () => {
          if (!permitted()) throw new ConnectionError("cancelled", { delivery: "unsent" });
        };
      });
    };
    try {
      await (await beforeSend())(async () => undefined);
      const result = await transport.captureCommand({ incarnation: context.generation, commands: [parsed.data] }, context.session, { beforeSend });
      const outcome = result.outcomes[0];
      if (result.incarnation !== context.generation || result.outcomes.length !== 1 || outcome?.id !== id) {
        throw new ConnectionError("malformed");
      }
      if (outcome.outcome === "applied" && outcome.target.id === capture.id) {
        void this.sync().catch(() => undefined);
        return { kind: "applied" };
      }
      if (outcome.outcome === "refused") return { kind: "refused", reason: outcome.message };
      throw new ConnectionError("malformed");
    } catch (error) {
      if (error instanceof ConnectionError && ["commands_reset", "mobile_generation_changed"].includes(error.details.serverCode ?? "")) {
        await this.reset("generation_changed");
      }
      throw error;
    }
  };

  readSpaceCatalog = async (): Promise<SpaceCatalog | undefined> => {
    if (this.frozen || this.replica.restoredFromBackup) return;
    const snapshot = await this.replica.readSnapshot(function* (tx) {
      if (yield* recoveryLocked(tx)) return;
      const state = yield* readCatalogState(tx);
      if (!state) return;
      const rows = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key GLOB 'space:*'");
      const spaces = rows.map(({ frame }) => JSON.parse(frame) as SpaceFrame).sort((a, b) => a.order - b.order);
      return { session: state.session, generation: state.watermark.incarnation, reset: state.reset, readAt: state.readAt, spaces };
    });
    if (!this.frozen && !this.replica.restoredFromBackup) return snapshot;
  };

  private async assertSpaceAccess() {
    const recovering = await this.replica.readSnapshot(recoveryLocked);
    if (recovering || this.frozen || this.replica.restoredFromBackup) throw new ConnectionError("cancelled");
  }

  private waitingToRetry() {
    const now = this.now();
    return this.state.phase === "retry" && now < this.state.retryAt && (this.state.reason !== "receipt_deferred" || now >= this.retryStartedAt) && !preparing.has(this.state.reason);
  }

  /** Refresh scope for an online sidebar action without dispatching the outbox. */
  refreshSpaceCatalog = async (force = false): Promise<SpaceCatalog> => {
    while (this.running || this.checkingDiscussion || this.removingSpace) await this.drain()?.catch(() => undefined);
    if (this.checkingSpaces) return this.checkingSpaces;
    const work = (async () => {
      await this.assertSpaceAccess();
      if (!force && this.waitingToRetry()) {
        const cached = await this.readSpaceCatalog();
        if (!cached || cached.reset || cached.readAt === undefined) throw new ConnectionError("cancelled");
        return { ...cached, refreshDeferred: true };
      }
      const session = await this.services.transport.session();
      let delay = await this.pull(session, false);
      if (!delay) delay = await this.refreshPolicies(session);
      if (!delay) await this.reconcileEditAccess(session);
      if (delay) this.publish({ phase: "retry", reason: "snapshot_only", retryAt: this.now() + delay });
      const catalog = await this.readSpaceCatalog();
      if (!catalog || catalog.reset || catalog.session !== session) throw new ConnectionError("cancelled");
      return catalog;
    })();
    this.checkingSpaces = work.finally(() => {
      this.checkingSpaces = undefined;
    });
    return this.checkingSpaces;
  };

  newSpaceAdminKey = () => uuid7(this.services.randomBytes(16), this.now());

  removeConfirmedSpace = async (id: string, generation: string, kind: "delete" | "leave" = "delete") => {
    while (this.running || this.checkingDiscussion || this.checkingSpaces || this.removingSpace) await this.drain()?.catch(() => undefined);
    this.removingSpace = (async () => {
      await this.assertSpaceAccess();
      await removeConfirmedSpace(this.replica, id, generation, this.now(), kind);
      this.policies?.retainWorkspaces((await this.readSpaceCatalog())?.spaces.map(({ id }) => id) ?? []);
    })().finally(() => {
      this.removingSpace = undefined;
    });
    await this.removingSpace;
  };

  /** Space order uses the same sidebar command envelope and receipts as sync, without an outbox entry. */
  sendSpaceOrder = async (workspaceIds: string[], { session, generation }: CommandContext, signal: AbortSignal, beforeSend: () => Promise<void>) => {
    await this.assertSpaceAccess();
    if (!this.services.transport.sidebarCommands) throw new ConnectionError("forbidden");
    const id = uuid7(this.services.randomBytes(16), this.now());
    const result = await this.services.transport.sidebarCommands(
      { incarnation: generation, commands: [{ id, type: "spaces.reorder", payload: { workspaceIds }, base: {}, dependsOn: [] }] },
      session,
      {
        signal,
        beforeSend: async () => {
          await this.assertSpaceAccess();
          await beforeSend();
        },
      },
    );
    const [outcome] = result.outcomes;
    if (result.incarnation !== generation || result.outcomes.length !== 1 || outcome?.id !== id) throw new ConnectionError("malformed");
    return outcome;
  };

  sync(): Promise<SyncState> {
    if (this.running) {
      this.askedAgain = true;
      return this.running;
    }
    const checking = this.checkingDiscussion ?? this.checkingSpaces ?? this.removingSpace;
    if (checking) return checking.catch(() => undefined).then(() => this.sync());
    if (this.frozen || this.waitingToRetry()) return Promise.resolve(this.state);
    this.running = this.passes().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /**
   * A pass, and one more when a caller asked for a command to be sent that was queued after the pass had last chosen
   * what to send: its request goes out now, not with the next regular sync.
   */
  private async passes(): Promise<SyncState> {
    if (!this.draftFilesTidied) {
      this.draftFilesTidied = true;
      // The comments that these were picked for were not sent when the app ended, and are gone.
      if (await dropOldDraftFiles(this.replica, this.openedAt).catch(() => false)) await finishFilePurges(this.replica).catch(() => undefined);
    }
    for (;;) {
      this.askedAgain = false;
      const state = await this.pass();
      if (!this.askedAgain || state.phase !== "idle" || this.frozen) return state;
      const queued = await this.replica.read<{ id: string }>("SELECT id FROM sync_outbox WHERE state = 'queued'");
      if (!queued.some(({ id }) => commandTime(id) >= this.plannedAt)) return state;
    }
  }

  /** Call after a completed sign-in. The pass will validate the new session before replay. */
  signedIn() {
    this.invalidatePolicy();
    this.attempts = 0;
    this.publish({ phase: "idle" });
    return this.running ? this.running.then(() => this.sync()) : this.sync();
  }

  invalidatePolicy = () => this.policies?.invalidate();
  endPolicySession = () => this.policies?.endSession();
  losePolicyAccess = () => {
    this.policies?.endSession(true);
    this.filePages.cancel();
    return this.checkPolicyDeadlines(true);
  };

  checkPolicyDeadlines = async (ended = false) => {
    const boundTimer = !!this.boundTimerAccount();
    if ((!this.policies && !ended && !boundTimer) || this.replica.closeSignal.aborted) return;
    const replica = this.replica;
    try {
      await this.filePages.enforceDeadlines();
    } finally {
      this.setPolicyAlarm();
    }
    await replica.write(function* (tx) {
      if (yield* recoveryLocked(tx)) return;
      const current = yield* readCatalogState(tx);
      if (boundTimer) yield* holdUnboundTimerLogs(tx);
      yield* reconcilePendingEdits(tx, replica, current?.session, false, ended, undefined, boundTimer);
      yield* fenceDocumentsForPolicy(tx, replica, yield* readFrames(tx), {
        session: current?.session, generation: current?.watermark.incarnation, accessEnded: ended,
      });
      // This hides the stored bodies too (`documentDeadlineGuard`) and deletes none: the server may allow the content
      // again, and the unsent edits need the body they were made on. What is gone for good goes with the catalog's
      // answer, or with the account's recovery.
    });
  };

  /** For the next limit that runs out. Once an hour at least, so that the stored one keeps a recent clock reading. */
  private setPolicyAlarm() {
    clearTimeout(this.policyAlarm);
    const remaining = this.policies?.nextExpiry() ?? Infinity;
    this.policyAlarm = Number.isFinite(remaining) && !this.replica.closeSignal.aborted
      ? setTimeout(() => {
          void this.checkPolicyDeadlines().catch(() => undefined);
        }, Math.min(3_600_000, Math.max(1, Math.ceil(remaining))))
      : undefined;
  }

  selectWorkspace(id: string) {
    if (!this.policies || this.frozen) return;
    return this.readSpaceCatalog().then(async (catalog) => {
      if (!catalog?.spaces.some((space) => space.id === id)) return;
      await this.running;
      if (this.frozen) return;
      this.policies?.invalidate(false);
      if (this.waitingToRetry()) await this.refreshSpaceCatalog(true);
      else await this.sync();
    }).catch(() => undefined);
  }

  private async refreshPolicies(session: string): Promise<number> {
    const policies = this.policies;
    if (!policies) return 0;
    const catalog = await this.readSpaceCatalog();
    if (!catalog || catalog.reset || catalog.session !== session || this.frozen) return 0;
    const workspaces = catalog.spaces.map(({ id }) => id);
    const lost = await policies.refresh(session, workspaces, catalog.generation);
    await this.replica.write(function* (tx) {
      const changed = yield* rememberWorkspacePluginDenials(tx, policies, session, workspaces, "timer");
      if (changed || lost.length) storageTransaction(tx).invalidate({ table: workspacePolicyChange });
    });
    await this.checkPolicyDeadlines();
    if (!lost.length || this.frozen) return 0;
    // Keep holds in place if the fresh catalog cannot establish surviving page grants.
    await this.filePages.lockAccess(lost, session);
    return this.pull(session);
  }

  private async reconcileEditAccess(session: string) {
    const replica = this.replica;
    const context = await replica.readSnapshot(function* (tx) {
      if (yield* supportsPendingEdits(tx)) return yield* readCatalogState(tx);
    });
    const bearer = this.services.transport.bearerRevision?.();
    if (!context || context.session !== session || context.reset) return;
    const candidates = await replica.read<{ id: string; editor: number }>(
      `SELECT id, max(editor) AS editor FROM (
         SELECT command->>'$.payload.id' AS id, command->>'$.payload.databaseId' AS database_id,
           command->>'type' = 'row.setCells' AS editor FROM sync_outbox
         WHERE command->>'type' IN ('row.setCells', 'row.duplicate') AND state <> 'applied' AND NOT (${visibleCommand})
         UNION SELECT command->>'$.payload.id', effect->>'$.linkDatabase', 1 FROM sync_outbox
         WHERE (command->>'type' GLOB 'webLink.*' OR command->>'type' GLOB 'pageLink.*') AND state <> 'applied' AND NOT (${visibleCommand})
         UNION SELECT row_id, database_id, 1 FROM database_file_uploads
         WHERE ${unappliedFileCell} AND NOT (${visibleFileCell("database_file_uploads")})
         UNION SELECT row_id, database_id, 1 FROM database_file_changes WHERE NOT (${visibleFileChange})
         UNION SELECT ink_sources.page_id, database_id, 1 FROM ink_sources
         WHERE NOT (${visibleInk("ink_sources.page_id")})
       ) WHERE EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || database_id)
         AND NOT EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || id) GROUP BY id`,
    );
    const verifiedRows = new Map<string, "viewer" | "editor">();
    const generation = context.watermark.incarnation;
    const transport = this.services.transport;
    const verifyEditor = rowAccessProbe(transport, { session, generation });
    for (const { id, editor } of candidates) {
      if (editor) {
        if (await verifyEditor(id)) verifiedRows.set(id, "editor");
      } else {
        try {
          const result = await transport.revisions(id, session, "icon");
          if (result.incarnation !== generation) throw new ResetRequired("generation_changed");
          if (result.id === id) verifiedRows.set(id, "viewer");
        } catch (error) {
          if (!(error instanceof ConnectionError) || error.details.status !== 404) throw error;
        }
      }
    }
    const currentBearer = () => bearer === this.services.transport.bearerRevision?.() && !this.frozen;
    const boundTimer = () => !!this.boundTimerAccount();
    await replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (currentBearer() && catalog?.session === session && !catalog.reset &&
          sameWatermark(context.watermark, catalog.watermark) && !(yield* recoveryLocked(tx))) {
        guardCommit(tx, () => {
          if (!currentBearer()) throw new ConnectionError("cancelled");
        });
        const timerDestinationSupported = boundTimer();
        if (timerDestinationSupported) yield* holdUnboundTimerLogs(tx);
        yield* reconcilePendingEdits(tx, replica, session, true, false, verifiedRows, timerDestinationSupported);
      }
    });
    await this.recheckHeldDocuments(session);
  }

  /**
   * Unlocks held Document edits the server vouches for now. A listed page needs its exact editor proof, in the
   * workspace it was held in; only edits that began in the account's own workspace may follow their page to another of
   * the account's own. A page that is gone from the account's own workspace leaves what was typed as recovery text.
   * Text already isolated from a personal page is never sent, so it needs the account's confirmed policy alone.
   */
  private async recheckHeldDocuments(session: string) {
    if (this.now() < this.documentProofRetryAt) return;
    const replica = this.replica;
    const transport = this.services.transport;
    const bearer = transport.bearerRevision?.();
    let superseded = false;
    const stop = replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => ["sync_catalog", "sync_frames", "sync_recovery", documentEditHolds, workspacePolicyChange].includes(table))) {
        superseded = true;
      }
    });
    const current = () => !superseded && !this.frozen && !replica.closeSignal.aborted && bearer === transport.bearerRevision?.();
    try {
      const context = await replica.readSnapshot(function* (tx) {
        const catalog = yield* readCatalogState(tx);
        if (!catalog || catalog.reset || catalog.session !== session || (yield* recoveryLocked(tx))) return;
        const holds = yield* readHeldDocuments(tx);
        if (!holds.length) return;
        const frames = new Map((yield* readFrames(tx)).flatMap((frame) => frame.type === "page" || frame.type === "space"
          ? [[frame.type + ":" + frame.id, frame] as const] : []));
        const generation = catalog.watermark.incarnation;
        const permitted = yield* confirmedDocumentPolicyCheck(tx, replica, session);
        const personal = yield* readHeldPersonalWork(tx, session, generation);
        const candidates: { hold: HeldDocument; page?: PageFrame; listed: boolean; recovered?: boolean; origin?: string }[] = [];
        for (const hold of holds) {
          if (hold.generation !== generation) continue;
          const frame = frames.get("page:" + hold.page_id);
          const page = frame?.type === "page" ? frame : undefined;
          const listed = !!page || (hold.database_id !== null && frames.has("page:" + hold.database_id));
          const { recovered, origin } = personal.get(hold.page_id) ?? {};
          if (!recovered) {
            if (page?.locked) continue;
            if (!listed && (!origin || !(yield* personalWorkspaceCheck(tx, replica, session, generation, origin))())) continue;
          }
          candidates.push({ hold, page, listed, recovered, origin });
        }
        return { generation, permitted, candidates, frames };
      });
      if (!context || !current()) return;
      const { generation, permitted, candidates, frames } = context;
      const scopesOf = (workspaceId: string | null) => (workspaceId !== null && frames.has("space:" + workspaceId) ? ["", workspaceId] : [""]);
      /** `own`: workspaces that must be the account's own as the write commits. */
      const approved = new Map<string, { scopes: string[]; own: string[]; movedTo?: string; gone?: boolean }>();
      for (const { hold, page, listed, recovered, origin } of candidates) {
        if (!current()) return;
        if (recovered) {
          approved.set(hold.page_id, { scopes: scopesOf(hold.workspace_id), own: [] });
          continue;
        }
        try {
          const proof = await transport.revisions(hold.page_id, session);
          if (!listed || proof.incarnation !== generation || proof.id !== hold.page_id) continue;
          const location = proof.fields.location?.value;
          if (proof.fields.lifecycle?.value !== null || proof.fields.pageType?.value !== "document" ||
            typeof location !== "object" || location === null || Array.isArray(location) || typeof location.workspaceId !== "string" ||
            (hold.database_id !== null && hold.database_id !== location.parentId)) continue;
          const { workspaceId } = location;
          const moved = hold.workspace_id !== null && hold.workspace_id !== workspaceId;
          if (moved && (!origin || page?.workspaceId !== workspaceId)) continue;
          const scopes = scopesOf(workspaceId);
          if (permitted(scopes)) approved.set(hold.page_id, moved && origin ? { scopes, own: [origin, workspaceId], movedTo: workspaceId } : { scopes, own: [] });
        } catch (error) {
          if (!(error instanceof ConnectionError) || policyAccessEnded(error) || error.details.status === 401) throw error;
          if (error.code === "malformed") continue;
          if (error.code === "throttled" || error.details.status === 429) {
            this.documentProofRetryAt = this.now() + (error.details.retryAfterMs ?? 60_000);
            break;
          }
          if (error.details.status === 404 && error.details.serverCode === "not_found" && !page && origin) {
            approved.set(hold.page_id, { scopes: scopesOf(origin), own: [origin], gone: true });
          }
          if (error.details.status !== 403 && error.details.status !== 404 && error.details.serverCode !== "target_trashed") break;
        }
      }
      if (!approved.size || !current()) return;
      await replica.write(function* (tx) {
        if (!current()) return;
        const fresh = yield* confirmedDocumentPolicyCheck(tx, replica, session);
        for (const [id, { scopes, own, movedTo, gone }] of approved) {
          const owned: (() => boolean)[] = [];
          for (const workspaceId of own) owned.push(yield* personalWorkspaceCheck(tx, replica, session, generation, workspaceId));
          const confirmed = () => fresh(scopes) && owned.every((check) => check());
          if (!confirmed()) continue;
          guardCommit(tx, () => {
            if (!current() || !confirmed()) throw new ConnectionError("cancelled");
          });
          yield* releaseDocumentEdits(tx, id);
          if (gone) {
            yield* endDocumentAccess(tx, id, true);
            yield* endDraftAccess(tx, id, "access", true);
          } else {
            if (movedTo) yield* movePersonalDocumentOrigin(tx, id, movedTo);
            yield* releaseTrashHold(tx, id);
          }
        }
      });
    } finally {
      stop();
    }
  }

  private catalogProjection(): CatalogProjection {
    const transport = this.services.transport;
    const sidebarVersion = transport.sidebarProjection?.() ? 2 : undefined;
    return {
      ...(sidebarVersion && { sidebarVersion }),
      ...(transport.libraryMetadata?.() && { libraryMetadata: 1 }),
    };
  }

  private async snapshot(session: string, reauthenticated = false, announce = true): Promise<void> {
    this.suspendCoverPreparation();
    if (announce) this.publish({ phase: "snapshot" });
    const entries: MobileCatalogEntry[] = [];
    const seen = new Set<string>();
    const transport = this.services.transport;
    const { sidebarVersion, ...flags } = this.catalogProjection();
    const snapshot = (cursor?: string) =>
      flags.libraryMetadata ? transport.snapshot(cursor, session, sidebarVersion, flags) : transport.snapshot(cursor, session, sidebarVersion);
    await withCatalogRead(this.replica, async (read) => {
      let page = await snapshot();
      const watermark = page.watermark;
      for (;;) {
        if (!sameWatermark(watermark, page.watermark)) throw new ConnectionError("malformed");
        entries.push(...page.entries);
        if (entries.length > watermark.frameCount) throw new ConnectionError("malformed");
        if (!page.nextCursor) break;
        if (!page.entries.length || seen.has(page.nextCursor)) throw new ConnectionError("malformed");
        seen.add(page.nextCursor);
        page = await snapshot(page.nextCursor);
      }
      await replaceCatalog(this.replica, session, watermark, entries, this.now(), reauthenticated, read);
    });
    await finishFilePurges(this.replica);
    if (this.replica.restoredFromBackup) await this.replica.acknowledgeRestore();
    void this.resumeSearch().catch(() => undefined);
  }

  private async delta(state: CatalogState, frames: MobileCatalogEntry[], session: string): Promise<CompleteChanges> {
    const transport = this.services.transport;
    const version = this.catalogProjection();
    let input: ChangesRequest = {
      ...version,
      fingerprintVersion,
      ...(state.cursor && state.session === session ? { cursor: state.cursor } : { watermark: state.watermark }),
    };
    let reply;
    try {
      reply = await transport.changes(input, session);
    } catch (error) {
      if (error instanceof ConnectionError && error.details.status === 400 && "cursor" in input && error.details.serverCode === "invalid_input") {
        input = { ...version, fingerprintVersion, watermark: state.watermark };
        reply = await transport.changes(input, session).catch((failure: unknown) => this.withBaseline(failure, input, frames, session));
      } else {
        reply = await this.withBaseline(error, input, frames, session);
      }
    }

    const seen = new Set<string>();
    const changes: CompleteChanges["changes"] = [];
    for (;;) {
      if (reply.cursor.generation !== state.watermark.incarnation) throw new ResetRequired("generation_changed");
      if (reply.more === Boolean(reply.watermark)) throw new ConnectionError("malformed");
      changes.push(...reply.changes);
      if (!reply.more) {
        const { watermark, cursor } = reply;
        if (!watermark || watermark.incarnation !== cursor.generation || !sequenceAtLeast(watermark.seq, state.watermark.seq)) {
          throw new ConnectionError("malformed");
        }
        return { changes, watermark, cursor };
      }

      if (!reply.changes.length || seen.has(reply.cursor.position) || changes.length > 10_001) throw new ConnectionError("malformed");
      seen.add(reply.cursor.position);
      reply = await transport.changes({ ...version, fingerprintVersion, cursor: reply.cursor }, session);
    }
  }

  private async withBaseline(error: unknown, input: ChangesRequest, frames: MobileCatalogEntry[], session: string) {
    if (!(error instanceof ConnectionError && error.details.serverCode === "catalog_changes_retry" && error.details.reason === "baseline_required")) {
      throw error;
    }
    const baseline = await fingerprints(frames, this.services.digest);
    if (!baseline) throw new ConnectionError("api_error", { serverCode: "catalog_snapshot_only", retryAfterMs: 300_000 });
    return this.services.transport.changes({ ...input, baseline }, session);
  }

  private async reset(reason: string, announce = true) {
    if (announce) this.publish({ phase: "reset", reason });
    this.policies?.clearWorkspaceOwnership();
    await this.replica.write((tx) => markReset(tx, reason));
  }

  private async pull(session: string, announce = true): Promise<number> {
    let retryAfter = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      const { state, frames, fencedInk } = await this.replica.readSnapshot(function* (tx) {
        const frames = yield* readFrames(tx);
        const fencedInk = frames.some((frame) => frame.type === "page" && frame.kind === "row") && (yield* needsInkSnapshot(tx));
        return { state: yield* readCatalogState(tx), frames, fencedInk };
      });
      try {
        const extended = frames.some((frame) => frame.type === "sidebar" && frame.plugins !== undefined);
        const projection = this.catalogProjection();
        const needsSnapshot =
          !state ||
          fencedInk ||
          state.reset ||
          this.replica.restoredFromBackup ||
          extended !== (projection.sidebarVersion === 2) ||
          state.extendedRevisions ||
          !!state.watermark.metadataRevision !== !!projection.libraryMetadata ||
          (!!projection.libraryMetadata && state.session !== session);
        if (needsSnapshot) await this.snapshot(session, false, announce);
        if (retryAfter) return retryAfter;
        const current = needsSnapshot
          ? await this.replica.readSnapshot(function* (tx) {
              return { state: (yield* readCatalogState(tx))!, frames: yield* readFrames(tx) };
            })
          : { state, frames };
        if (announce) this.publish({ phase: "pulling" });
        const verify = await withCatalogRead(this.replica, async (read) => {
          const batch = await this.delta(current.state, current.frames, session);
          return applyChanges(this.replica, session, current.frames, batch, this.now(), read);
        });
        await finishFilePurges(this.replica);
        if (this.policies) this.policies.retainWorkspaces((await this.readSpaceCatalog())?.spaces.map(({ id }) => id) ?? []);
        if (!verify) {
          void this.resumeSearch().catch(() => undefined);
          return 0;
        }
        if (announce) this.publish({ phase: "reset", reason: "access_changed" });
      } catch (error) {
        const code = error instanceof ConnectionError ? error.details.serverCode : undefined;
        if (error instanceof ResetRequired || code === "catalog_changes_reset" || code === "catalog_reset" || code === "catalog_snapshot_only") {
          const reason = error instanceof ResetRequired ? error.reason : ((error as ConnectionError).details.reason ?? code!);
          await this.reset(reason, announce);
          if (code === "catalog_snapshot_only") retryAfter = (error as ConnectionError).details.retryAfterMs ?? 300_000;
          continue;
        }
        if (
          code === "catalog_changes_retry" &&
          error instanceof ConnectionError &&
          (error.details.reason === "batch_changed" || error.details.reason === "batch_unavailable")
        )
          continue;
        throw error;
      }
    }
    throw new ConnectionError("api_error", { serverCode: "catalog_retry_limit", retryAfterMs: retryAfter });
  }

  private async pass(): Promise<SyncState> {
    this.publish({ phase: "checking" });
    try {
      const recovery = await this.replica.read("SELECT 1 FROM sync_recovery");
      if (recovery.length || this.frozen) {
        this.publish({ phase: "paused", reason: "account_recovery" });
        return this.state;
      }
      await finishFilePurges(this.replica);
      await this.checkPolicyDeadlines();
      const session = await this.services.transport.session();
      const deferred = new Set<string>();
      const confirmedFiles = await this.filePages.confirmed();
      const fileAccessHolds = await this.filePages.accessHolds();
      let delay = await this.pull(session);
      if (!delay && !this.frozen) delay = await this.refreshPolicies(session);
      if (!delay && !this.frozen && this.policies && fileAccessHolds.length) {
        // The policy read can succeed with a viewer role. Check the actual File
        // destination again before an earlier hold can be lifted.
        delay = await this.pull(session);
      }
      if (!delay && !this.frozen) await this.reconcileEditAccess(session);
      if (!this.proofExpiryLimited && !this.frozen) {
        await this.replica.write(limitProofExpiry);
        this.proofExpiryLimited = true;
      }
      if (!delay && !this.frozen) {
        const catalog = await this.replica.readSnapshot(readCatalogState);
        if (catalog) this.libraryLinks?.start({ session, generation: catalog.watermark.incarnation });
      }
      let batches = 0;
      let singles = false;
      let pulledAfterSend = true;
      let probe: ReturnType<typeof rowAccessProbe> | undefined;
      // Signed bases for one command batch, several rows per request when the server offers it.
      let reader: Pick<SyncTransport, "revisions"> = this.services.transport;
      const revisionsPass = revisionPass();
      let probeGeneration: string | undefined;
      let streamRead = false;
      let taskWriteSincePull = false;
      let otherPersonalWriteSincePull = false;
      let taskPullFailure: { error: unknown } | undefined;
      // A route the server refuses as a whole keeps its commands queued for the next pass.
      const refusedRoutes = new Set<CommandRoute>();
      let routeFailure: ConnectionError | undefined;
      for (; batches < (singles ? MOBILE_COMMAND_BATCH_MAX + 4 : 4) && !this.frozen; batches++) {
        const state = await this.replica.readSnapshot(readCatalogState);
        const context = { session, generation: state!.watermark.incarnation };
        reader = batchedRevisions(
          this.services.transport,
          session,
          await this.replica.readSnapshot((tx) => revisionCandidates(tx, context)),
          revisionsPass,
          singles ? 1 : MOBILE_COMMAND_BATCH_MAX,
        );
        if (!probe || probeGeneration !== context.generation) {
          probe = rowAccessProbe({ revisions: (...args) => reader.revisions(...args) }, context);
          probeGeneration = context.generation;
          streamRead = false;
          taskWriteSincePull = false;
          otherPersonalWriteSincePull = false;
        }
        const observeTarget = async (entry: Entry) => {
          const id = targetId(entry.command);
          if (entry.command.type === "timer.prefs.set") return this.personal?.currentTimerTarget(context);
          if (isPersonalCommand(entry.command)) {
            const pageId = entry.effect.personal?.pageId;
            return pageId ? this.personal?.currentTarget(id, pageId, context) : undefined;
          }
          try {
            const target = isViewCommand(entry.command)
              ? await this.services.transport.viewRevisions?.(entry.command.payload, session)
              : entry.command.type === "presentation.update"
                ? await this.services.transport.presentationRevision?.(id, session)
              : isPropertyCommand(entry.command)
                ? await this.services.transport.propertyRevision?.(propertyDatabase(entry.command), id, session)
                : await reader.revisions(id, session);
            if (!target) return undefined;
            if (target.incarnation !== context.generation) throw new ResetRequired("generation_changed");
            if (target.id !== id) throw new ConnectionError("malformed");
            return target;
          } catch (error) {
            if (error instanceof ConnectionError && (error.details.status === 404 || (isViewCommand(entry.command) && error.details.status === 403)))
              return undefined;
            throw error;
          }
        };
        const personal = this.services.transport.personal;
        let readyTasks: ReadonlySet<string> | undefined;
        if (this.personal && this.supportsTasks() && !taskPullFailure && (await this.replica.readSnapshot(needsTaskRefresh))) {
          if (!streamRead || taskWriteSincePull || otherPersonalWriteSincePull) {
            try {
              await this.personal.pullStream(context);
              streamRead = true;
              taskWriteSincePull = false;
              otherPersonalWriteSincePull = false;
            } catch (error) {
              // Keep draining other routes even when the Tasks preflight cannot reach its stream.
              taskPullFailure = { error };
            }
          }
          if (!taskPullFailure) readyTasks = await this.replica.write((tx) => reconcileTaskChecks(tx, this.services, context));
        }
        this.plannedAt = this.now();
        const batch = await planBatch(
          this.replica,
          context,
          probe,
          deferred,
          this.services,
          observeTarget,
          singles ? 1 : undefined,
          personal?.support(),
          readyTasks,
          0,
          (request) => this.prepareNextCover(context, request),
          refusedRoutes.size ? (command) => refusedRoutes.has(commandRoute(command)) : undefined,
          (id) => this.sendCommentFiles(context, id),
        );
        if (!batch.length || this.frozen) break;
        this.publish({ phase: "sending" });
        try {
          const { transport } = this.services;
          const incarnation = context.generation;
          const first = batch[0]!.command;
          const commands = batch.map(({ command }) => command);
          const replica = this.replica;
          const available = () => !this.frozen;
          const beforeSend = () => replica.prepareDispatch(function* (tx) {
            const catalog = yield* readCatalogState(tx);
            if (catalog?.session !== session || catalog.watermark.incarnation !== incarnation || (yield* recoveryLocked(tx))) {
              throw new ConnectionError("cancelled", { delivery: "unsent" });
            }
            const permitted = yield* commandDeadlineChecks(tx, replica, session, batch.map(({ entry }) => entry), true);
            for (const { entry } of batch) {
              if (!(yield* tx.all(`SELECT 1 FROM sync_outbox WHERE id = ? AND state = 'sent' AND ${visibleCommand}`, [entry.id])).length)
                throw new ConnectionError("cancelled", { delivery: "unsent" });
            }
            return () => {
              if (!available() || batch.some(({ entry }) => !permitted(entry.id))) throw new ConnectionError("cancelled", { delivery: "unsent" });
            };
          }, new Set(["sync_catalog", "sync_frames", "sync_outbox", "sync_recovery", pendingAccessChange, workspacePolicyChange]));
          // Transports without a dispatch hook still receive an already scoped batch.
          await (await beforeSend())(async () => undefined);
          const response =
            first.type === "gallery.create"
              ? await this.sendGallery(first, context, beforeSend)
              : isTimerCommand(first)
                ? await transport.timerCommand?.(
                    {
                      incarnation,
                      command: first,
                      ...(first.type === "timer.log" && batch[0]?.entry.effect.timer?.log?.retry && { retry: true }),
                    },
                    session,
                    ...(this.policies || (first.type === "timer.log" && first.payload.input.destination !== undefined) ? [{ beforeSend }] : []),
                  )
                : isPersonalCommand(first)
                  ? await personal?.commands({ incarnation, commands: commands.filter(isPersonalCommand) }, session, ...(this.policies ? [{ beforeSend }] : []))
                  : await transport.commands(
                      { incarnation, commands: commands.filter((command) => !isTimerCommand(command) && !isPersonalCommand(command)), ...newRowsOf(incarnation, batch) },
                      session,
                      ...(this.policies ? [{ beforeSend }] : []),
                    );
          if (!response) throw new ConnectionError("malformed");
          if (response === "defer_gallery") deferred.add(first.id);
          else await acknowledge(this.replica, batch, context, response, deferred, this.now(), () => newCommandId(this.services));
          if (commands.some(({ type }) => type === "page.deletePermanently" || type === "page.setCover")) await finishFilePurges(this.replica);
          taskWriteSincePull ||= commands.some(({ type }) => type === "task.check");
          otherPersonalWriteSincePull ||= commands.some((command) => command.type !== "task.check" && (isPersonalCommand(command) || isTimerCommand(command)));
          pulledAfterSend = false;
        } catch (error) {
          if (!(error instanceof ConnectionError)) throw error;
          if (error.code === "cancelled" && error.details.delivery === "unsent") {
            await restoreRejectedDispatch(this.replica, batch, true);
            await this.checkPolicyDeadlines();
            throw error;
          }
          if (error.code === "update_server" && error.details.delivery === "unsent") {
            await restoreRejectedDispatch(this.replica, batch, true);
            continue;
          }
          if (batch[0]!.command.type === "gallery.create" && (error.code === "forbidden" || error.code === "malformed" || error.details.status === 404)) {
            await reportContentFailure(this.replica, batch[0]!, error.details.serverCode ?? error.code, this.now());
            pulledAfterSend = false;
            continue;
          }
          const badContent = contentFailure(error);
          if (badContent) {
            // Older servers reject the whole batch before receipt lookup.
            // Check for a rollback before splitting the batch or recording a permanent failure.
            const { transport } = this.services;
            if (
              badContent === "invalid_input" &&
              transport.revalidateCellSupport &&
              batch.some(({ command }) => command.type === "row.setCells" && command.payload.exactBases)
            ) {
              try {
                await transport.revalidateCellSupport();
              } catch (failure) {
                await restoreRejectedDispatch(this.replica, batch);
                if (failure instanceof ConnectionError && canRetry(failure) && !transport.supportsExactCellBases?.()) continue;
                throw failure;
              }
              if (!transport.supportsExactCellBases?.()) {
                await restoreRejectedDispatch(this.replica, batch);
                continue;
              }
            }
            if (batch.length > 1) {
              await restoreRejectedDispatch(this.replica, batch, error.details.delivery === "unsent");
              singles = true;
            } else {
              await reportContentFailure(this.replica, batch[0]!, badContent, this.now());
            }
            continue;
          }
          const changedGeneration = ["commands_reset", "mobile_generation_changed"].includes(error.details.serverCode ?? "");
          const routeRefused = !changedGeneration && refusesRoute(error);
          if (changedGeneration || routeRefused || stopping.has(error.code) || ["unauthorized", "forbidden", "upgrade_required"].includes(error.code)) {
            await restoreRejectedDispatch(this.replica, batch, error.details.delivery === "unsent");
          }
          if (routeRefused) {
            // Send the other routes now and report the refusal when the pass ends.
            refusedRoutes.add(commandRoute(batch[0]!.command));
            routeFailure ??= error;
            continue;
          }
          if (!changedGeneration) throw error;
          await this.reset("generation_changed");
          singles = false;
        }
        if (delay || this.frozen) break;
        // Even when splitting a rejected batch, require a successful authenticated
        // pull after a deferred gallery POST. Global failures still stop the pass.
        const galleryDeferred = batch[0]!.command.type === "gallery.create" && deferred.has(batch[0]!.entry.id);
        if (!singles || galleryDeferred) {
          delay = await this.pull(session);
          pulledAfterSend = true;
          if (delay && galleryDeferred) break;
        }
      }
      if (!pulledAfterSend && !delay && !this.frozen) delay = await this.pull(session);
      const sendFilePage = this.services.transport.sendFilePage;
      if (!delay && !this.frozen) {
        // A queued creation can gain its exact page identity only after this pass applies its receipt.
        if (batches > 0) await this.recheckHeldDocuments(session);
        await this.filePages.refreshAccess(session, fileAccessHolds, (id) => this.policies?.confirmsWorkspace(session, id) === true);
        await this.filePages.reconcile(confirmedFiles, session);
        if (sendFilePage) await this.filePages.start(session, sendFilePage, this.services.transport.fileCreationEnabled, this.syncTaskChanges);
      }
      // Replay uncertain replies before pulling their authoritative comments. A
      // receipt maps the local reply to its server ID before either can render twice.
      if (this.personal && !delay && !this.frozen) {
        const catalog = await this.replica.readSnapshot(readCatalogState);
        // An applied Task receipt projects its checked state until the next regular stream pull.
        // Pulling it immediately costs a second batch on every tap.
        const generation = catalog?.watermark.incarnation;
        if (generation) {
          const skipStream = !!taskPullFailure || (generation === probeGeneration && streamRead && !otherPersonalWriteSincePull);
          await this.personal.pull({ session, generation }, skipStream);
        }
      }
      if (!delay && !this.frozen && this.services.transport.sidebarProjection?.()) {
        await primePageActionRevisions(this.replica, this.services.transport, session, () => !this.frozen, this.now(), this.recentPageActions).catch(
          () => undefined,
        );
      }
      // Queued edits that cannot leave matter more than a Tasks read that failed, unless
      // that read says syncing must pause (for example because the session expired).
      const taskPullStops = taskPullFailure?.error instanceof ConnectionError && stopping.has(taskPullFailure.error.code);
      if (routeFailure && !taskPullStops) throw new CommandsRefused(routeFailure, deferred.size > 0);
      if (taskPullFailure) throw taskPullFailure.error;
      this.attempts = 0;
      const coverRetry = await nextCoverRetry(this.replica, this.now());
      const fileRetry = await nextCommentFileRetry(this.replica, this.now());
      if (delay) this.publish({ phase: "retry", reason: "snapshot_only", retryAt: this.now() + delay });
      else if (deferred.size) this.publish({ phase: "retry", reason: "receipt_deferred", retryAt: this.now() + 30_000 });
      else if (batches === (singles ? MOBILE_COMMAND_BATCH_MAX + 4 : 4)) this.publish({ phase: "retry", reason: "queue_remaining", retryAt: this.now() });
      else if (fileRetry && !(coverRetry && coverRetry < fileRetry)) this.publish({ phase: "retry", reason: "comment_files", retryAt: fileRetry });
      else if (coverRetry) this.publish({ phase: "retry", reason: "cover_preparation", retryAt: coverRetry });
      else this.publish({ phase: "idle" });
    } catch (error) {
      if (policyAccessEnded(error)) {
        await this.losePolicyAccess();
        await this.filePages.lockAccess();
      }
      if (error instanceof ResetRequired) await this.reset(error.reason);
      else if (error instanceof ConnectionError && error.details.serverCode === "personal_reset" && error.details.reason === "generation_changed") {
        await this.reset("generation_changed");
      }
      const refused = error instanceof CommandsRefused;
      const cause = refused ? error.refusal : error;
      const reason = refused ? "commands_refused" : cause instanceof ConnectionError ? cause.code : "sync_failed";
      if (stopping.has(reason)) {
        this.publish({ phase: "paused", reason });
      } else {
        const requested = cause instanceof ConnectionError ? (cause.details.retryAfterMs ?? 0) : 0;
        let wait = Math.max(requested, Math.min(60_000, 500 * 2 ** Math.min(this.attempts++, 8)) * (0.5 + this.jitter()));
        // A deferred gallery receipt keeps its usual 30 second check.
        if (refused && error.receiptDeferred) wait = Math.min(wait, Math.max(requested, 30_000));
        this.publish({ phase: "retry", reason, retryAt: this.now() + wait });
      }
    }
    return this.state;
  }
}

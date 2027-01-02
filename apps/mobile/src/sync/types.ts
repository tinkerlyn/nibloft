import type { UploadTransport } from "../database/files/staged";
import type { MobileCaptureCommand } from "../reuse/capture";
import type { SendFilePage } from "../file/queue";
import type { CoverDraft, PrepareCover } from "../page-actions/covers";
import type { PageActionCapability } from "../page-actions/commands";
import type { PresentationCommand } from "../database/presentation/command";
import type { ViewCommand, ViewTarget } from "../database/view-config/command";
import type { CellValue, DatabaseProperty, DatabaseViewInfo, LinkChange, RelatedRow } from "../reuse/database";
import type { RequestOptions } from "../connection/client";
import type { PersonalTransport } from "./personal/wire";
import type { TimerCommand, TimerEffect } from "../plugins/timer/core/wire";
import type { MobilePersonalCommand } from "../reuse/personal";
import type { MobileLinkCommand, PageLinkEntry } from "../reuse/pageLinks";
import type { MobileManyRowsCommand } from "../reuse/manyRows";
import type { LeftRows } from "../database/manyRows/command";
import type { EditComparison } from "./editValues";
import type { Task, WriteTransaction } from "../storage";
import type {
  MobileCatalogChange,
  MobileCatalogChanges,
  MobileCatalogEntry,
  MobileCatalogSnapshot,
  MobileCatalogWatermark,
  MobileChangeCursor,
  MobileCommand,
  MobileDatabaseCommand,
  MobileNewRow,
  MobileSidebarCommand,
  MobilePageCommand,
  MobileGalleryCommand,
  MobileCatalogTrashedPage,
  mobileCatalogRevisionsSchema,
  MobileCatalogTrashPage,
  MobileCommandOutcome,
  MobileCommandTarget,
  MobileCommandRevisionsBatch,
} from "../reuse/contracts";

export type PageFrame = Extract<MobileCatalogEntry, { type: "page" }>;
export type SpaceFrame = Extract<MobileCatalogEntry, { type: "space" }>;
export type CatalogCursor = MobileCatalogChanges["cursor"];
export type CatalogProjection = {
  sidebarVersion?: 1 | 2;
  libraryMetadata?: 1;
};
export type ChangesRequest = CatalogProjection & {
  fingerprintVersion: 1;
  baseline?: string;
} & ({ watermark: MobileCatalogWatermark } | { cursor: MobileChangeCursor });

export type PropertyCommand = Extract<MobileDatabaseCommand, { type: `property.${string}` | `properties.${string}` }>;
export type JournalCommand =
  | MobileCommand
  | MobileSidebarCommand
  | MobilePageCommand
  | MobileGalleryCommand
  | MobileLinkCommand
  | MobileManyRowsCommand
  | MobilePersonalCommand
  | PropertyCommand
  | ViewCommand
  | PresentationCommand;
export type CommandDraft = JournalCommand extends infer C ? (C extends JournalCommand ? Omit<C, "id"> : never) : never;
export type CommandContext = { session: string; generation: string };
export type RowCommandWrite<T extends "row.create" | "row.setCells"> = {
  draft: Extract<CommandDraft, { type: T }>;
  effect?: LocalEffect;
  context: CommandContext;
  guard: (tx: WriteTransaction) => Task<void>;
};
export type RevisionObservation = CommandContext & { target: Pick<MobileCommandTarget, "id" | "fields">; editVersion?: number };
export type LocalEffect = {
  /** Of a change of many rows that the server has answered: those that don't have it. */
  leftRows?: LeftRows;
  /** Never stored: an edit of one row that is part of a change of many (`editsOfRows`). */
  ofMany?: true;
  /** Of a page link that is added: both ends as the lists name them until the server says (pageLinks/replica.ts). */
  link?: { target: PageLinkEntry; holder: PageLinkEntry };
  /** Of a change of an item's links: its database, whose grant is the item's where the catalog doesn't list it. */
  linkDatabase?: string;
  rowCopyTitle?: string;
  permanentDelete?: MobileCatalogTrashedPage;
  coverDraft?: CoverDraft;
  /** The readable target of a locally configured rollup. */
  rollupTarget?: string;
  /** Identity observed at the tap, plus any immutable attempt a later tap follows. */
  /** `checked`: a due date or assignee edit's revision of the completion on the line it was rebased onto. */
  task?: { date: string | null; repeat: string | null; after?: string; checked?: string };
  timer?: TimerEffect;
  /** Optimistic view values and the original fields for journal review. */
  /** `named`: what the rows were called that a filter names by their ids, until the server's copy has their titles. */
  view?: { created?: DatabaseViewInfo; named?: Record<string, RelatedRow>; original?: Record<string, MobileCommandTarget["fields"][string]["value"]> };
  /** Property definition seen before a dependent edit. */
  propertyName?: string;
  /** What the columns were called that a change of a task list names. */
  columnNames?: Record<string, string>;
  propertyBase?: MobileCommandTarget["fields"][string]["value"];
  /** Database projection values to check before obtaining signed row revisions. */
  /**
   * `createdAt` is missing for a row whose copy hasn't come yet. `over`: what a cell held before changes of many rows that still
   * wait, and holds if the server refuses this row in them.
   */
  rowBase?: {
    createdAt?: number;
    values?: Record<string, MobileCommandTarget["fields"][string]["value"]>;
    over?: Record<string, MobileCommandTarget["fields"][string]["value"][]>;
  };
  /** The status a new row starts with, or that followed its project before it was sent, by column: nobody chose it. */
  startingStatus?: Record<string, CellValue>;
  /** Two-way relation cells in this edit, as identified by the offline schema. */
  twinFields?: string[];
  /** Fields whose base came from a refreshed projection's retained revision at edit time. */
  projectedTwinFields?: string[];
  /** Signed observations for cells omitted from this frozen row write. */
  adoptedRowBases?: Record<string, string>;
  /** Signed bases read from cells skipped by an already settled edit. */
  skippedBaseFields?: string[];
  /** Reciprocal properties by edited field. Absent on older drafts, empty when no edited field has a twin. */
  twinProperties?: Record<string, { databaseId: string; propertyId: string }>;
  /** Original journal position when a reviewed cell edit is queued again under a fresh ID. */
  rowEditSequence?: number;
  /** Wire ID sent with its cell prerequisites in a single transaction on a legacy server. */
  atomicRowWire?: string;
  /**
   * Relation cells that this edit adds links to and removes links from, by field. The command keeps the whole list, as it
   * looks here; what is sent is the change, which has no base and goes with whatever others linked meanwhile.
   */
  links?: Record<string, LinkChange>;
  /** The creation of the row this one was put beside. Without it, the edit goes out without its place. */
  placeOn?: string;
  /** The server answered no to the edit as it was: what is left of it, or its new bases, go out under a new wire ID. */
  sentAnew?: true;
  /** IDs of new rows created alongside this relation edit. */
  relatedRowCreates?: string[];
  /** Creation command to linked row, retained when the command proof expires. */
  relatedRowTargets?: Record<string, string>;
  relatedRowCreated?: true;
  /** JSON field values owned by this command, using the server's target and field names. */
  fields?: Readonly<Record<string, MobileCommandTarget["fields"][string]["value"]>>;
  /** The temporary frame for a new page or row. Its ID must match the command. */
  create?: PageFrame;
  /** Scope and authorship of a local discussion projection. */
  personal?: {
    pageId: string;
    /**
     * Of a reminder on an item: the database or project that the item is reached by. The catalog has no items. Of a comment on
     * an item: its database, where only the copy of it says what somebody may do there (`policy/copies.ts`).
     */
    source?: string;
    authorName: string;
    authorAvatarUrl?: string | null;
    threadId?: string;
    /** A reply whose server comment ID is still provisional. */
    replyId?: string;
    /** A signed body base must be read after the create or reply receipt arrives. */
    awaitBody?: string;
  };
};

export type NotSent = {
  leftRows?: LeftRows;
  propertyName?: string;
  columnNames?: Record<string, string>;
  /** The titles of the rows a view's filters were to name. */
  filterRows?: string[];
  /** To say what the options of a column are offered for, where some have a condition. */
  offers?: { properties: DatabaseProperty[]; related: Record<string, RelatedRow>; people: Record<string, string> };
  command: JournalCommand;
  reason: string;
  outcome: MobileCommandOutcome | null;
  values: EditComparison;
  pageActionTitle?: string;
  coverDraft?: CoverDraft;
  coverPageTrashed?: boolean;
  coverCanRetry?: boolean;
  timerLog?: TimerEffect["log"];
  currentTaskText?: string;
  taskDates?: { intended: string | null; current: string | null; repeated: boolean };
  personal?: LocalEffect["personal"];
  relatedRowCreated?: boolean;
};

export type SyncState =
  | { phase: "idle" | "checking" | "snapshot" | "pulling" | "sending" }
  | { phase: "reset"; reason: string }
  | { phase: "paused"; reason: string }
  | { phase: "retry"; reason: string; retryAt: number };

export type CommandResults = {
  incarnation: string;
  outcomes: MobileCommandOutcome[];
  storageLimitedCommandIds?: ReadonlySet<string>;
};

export interface SyncTransport {
  clientPolicy?: import("../policy/device").ReadDevicePolicy;
  policyClock?: import("../policy/deadline").PolicyClock;
  bearerRevision?: () => number;
  timerLogAccountId?: string;
  fileCreationEnabled?: (session: string, signal: AbortSignal) => Promise<boolean>;
  sendFilePage?: SendFilePage;
  personal?: PersonalTransport;
  /** Revalidate the authenticated account and refresh an expired access credential. */
  session(guard?: Pick<RequestOptions, "signal" | "beforeSend">): Promise<string>;
  snapshot(cursor?: string, session?: string, sidebarVersion?: 1 | 2, options?: Omit<CatalogProjection, "sidebarVersion">): Promise<MobileCatalogSnapshot>;
  changes(input: ChangesRequest, session?: string): Promise<MobileCatalogChanges>;
  supportsGallery?(nested?: boolean): boolean;
  checkGalleryAccess?(session: string, nested?: boolean): Promise<"no_permission" | "gallery_unavailable" | undefined>;
  commands(
    input: {
      incarnation: string;
      commands: (MobileCommand | MobileSidebarCommand | MobilePageCommand | MobileGalleryCommand | MobileLinkCommand | MobileManyRowsCommand | PropertyCommand | ViewCommand | PresentationCommand)[];
      newRows?: MobileNewRow[];
    },
    session?: string,
    guard?: Pick<RequestOptions, "beforeSend">,
  ): Promise<CommandResults>;
  captureCommand?(
    input: { incarnation: string; commands: [MobileCaptureCommand] },
    session: string,
    guard: Pick<RequestOptions, "beforeSend">,
  ): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  sidebarCommands?(
    input: { incarnation: string; commands: MobileSidebarCommand[] },
    session: string,
    guard: Pick<RequestOptions, "signal" | "beforeSend">,
  ): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  timerCommand?(
    input: { incarnation: string; command: TimerCommand; retry?: true },
    session: string,
    guard?: Pick<RequestOptions, "beforeSend">,
  ): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  sidebarProjection?(): boolean;
  libraryMetadata?(): boolean;
  libraryLinks?: import("../library/links").LinkTransport;
  supportsSidebarCommands?(): boolean;
  supportsPageAction?(capability: PageActionCapability): boolean;
  lifecycleRevisions?(): boolean;
  coverRevisions?(): boolean;
  prepareCover?: PrepareCover;
  /** `checkStorageRetry` for this account. Retry of a cover a storage limit refused waits for it, and stops without it. */
  checkStorage?(workspaceId: string | undefined): Promise<void>;
  supportsPropertyCommands?(): boolean;
  supportsExactCellDependencies?(): boolean;
  supportsExactCellBases?(): boolean;
  supportsFileCellUpload?(): boolean;
  /** Whether `row.setCells` takes a row's place in the manual order (`commands.rowPlace`). */
  supportsRowPlace?(): boolean;
  /** Whether a relation cell in `row.setCells` can be a change of links (`commands.linkChanges`). */
  supportsLinkChanges?(): boolean;
  /** Whether the section "Links" of a page can be read and changed from here (`commands.links`). */
  supportsLinkCommands?(): boolean;
  /** Whether many rows can be given the same values at once (`commands.manyRows`). */
  supportsManyRows?(): boolean;
  /** Whether new rows get the default template of their database, when the batch says what was written on them (`commands.rowTemplates`). */
  supportsRowTemplates?(): boolean;
  revalidateCellSupport?(): Promise<unknown>;
  /** The present state of a column, or of the columns' order when `id` is the database itself. */
  propertyRevision?(databaseId: string, id: string, session: string): Promise<MobileCommandTarget & { incarnation: string }>;
  supportsViewCommands?(): boolean;
  presentationRevision?(databaseId: string, session: string): Promise<MobileCommandTarget & { incarnation: string }>;
  viewRevisions?(target: ViewTarget, session: string): Promise<MobileCommandTarget & { incarnation: string }>;
  catalogRevisions?(ids: string[], session: string): Promise<ReturnType<typeof mobileCatalogRevisionsSchema.parse>>;
  trash?(cursor: MobileCatalogTrashPage["cursor"], session: string): Promise<MobileCatalogTrashPage>;
  revisions(id: string, session?: string, field?: "lifecycle" | "location" | "icon" | "cover"): Promise<MobileCommandTarget & { incarnation: string }>;
  /** Whether the server announces `commands.revisionsBatch`. */
  supportsRevisionsBatch?(): boolean;
  /** The field-less bases of several pages and rows, one result per ID in order. Use only when `supportsRevisionsBatch()`. */
  revisionsBatch?(ids: string[], session: string): Promise<MobileCommandRevisionsBatch>;
}

export type SyncServices = {
  transport: SyncTransport;
  digest: (text: string) => Promise<Uint8Array>;
  randomBytes: (length: number) => Uint8Array;
  timerRecoveryRef?: () => string;
  now?: () => number;
  jitter?: () => number;
  discussionNetwork?: () => { available: boolean };
  coverPreparationAllowed?: () => boolean;
  coverPreparationFinished?: () => void;
  /** Takes the files of comments, before the comments themselves. */
  commentUploads?: UploadTransport;
};

export type CatalogState = {
  watermark: MobileCatalogWatermark;
  cursor: CatalogCursor | null;
  readAt?: number;
  extendedRevisions?: true;
  session: string;
  reset: string | null;
};

export type SpaceCatalog = CommandContext & { spaces: SpaceFrame[]; readAt?: number; reset: string | null; refreshDeferred?: boolean };

export type CompleteChanges = {
  changes: MobileCatalogChange[];
  watermark: MobileCatalogWatermark;
  cursor: CatalogCursor;
};

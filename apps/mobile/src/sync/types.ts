import type { SendFilePage } from "../file/queue";
import type { CoverDraft, PrepareCover } from "../page-actions/covers";
import type { PageActionCapability } from "../page-actions/commands";
import type { ViewCommand, ViewTarget } from "../database/view-config/command";
import type { DatabaseViewInfo } from "../reuse/database";
import type { RequestOptions } from "../connection/client";
import type { PersonalTransport } from "./personal/wire";
import type { TimerCommand, TimerEffect } from "../plugins/timer/core/wire";
import type { MobilePersonalCommand } from "../reuse/personal";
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
  MobileSidebarCommand,
  MobilePageCommand,
  MobileCatalogTrashedPage,
  mobileCatalogRevisionsSchema,
  MobileCatalogTrashPage,
  MobileCommandOutcome,
  MobileCommandTarget,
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

export type PropertyCommand = Extract<MobileDatabaseCommand, { type: "property.create" | "property.update" }>;
export type JournalCommand = MobileCommand | MobileSidebarCommand | MobilePageCommand | MobilePersonalCommand | PropertyCommand | ViewCommand;
export type CommandDraft = JournalCommand extends infer C ? (C extends JournalCommand ? Omit<C, "id"> : never) : never;
export type CommandContext = { session: string; generation: string };
export type RowCommandWrite<T extends "row.create" | "row.setCells"> = {
  draft: Extract<CommandDraft, { type: T }>;
  context: CommandContext;
  guard: (tx: WriteTransaction) => Task<void>;
};
export type RevisionObservation = CommandContext & { target: Pick<MobileCommandTarget, "id" | "fields">; editVersion?: number };
export type LocalEffect = {
  rowCopyTitle?: string;
  permanentDelete?: MobileCatalogTrashedPage;
  coverDraft?: CoverDraft;
  /** The readable target of a locally configured rollup. */
  rollupTarget?: string;
  /** Identity observed at the tap, plus any immutable attempt a later tap follows. */
  task?: { date: string | null; repeat: string | null; after?: string };
  timer?: TimerEffect;
  /** Optimistic view values and the original fields for journal review. */
  view?: { created?: DatabaseViewInfo; original?: Record<string, MobileCommandTarget["fields"][string]["value"]> };
  /** Property definition seen before a dependent edit. */
  propertyName?: string;
  propertyBase?: MobileCommandTarget["fields"][string]["value"];
  /** Database projection values to check before obtaining signed row revisions. */
  rowBase?: { createdAt: number; values?: Record<string, MobileCommandTarget["fields"][string]["value"]> };
  /** Wire ID sent with its cell prerequisites in a single transaction on a legacy server. */
  atomicRowWire?: string;
  /** IDs of new rows created alongside this relation edit. */
  relatedRowCreates?: string[];
  relatedRowCreated?: true;
  /** JSON field values owned by this command, using the server's target and field names. */
  fields?: Readonly<Record<string, MobileCommandTarget["fields"][string]["value"]>>;
  /** The temporary frame for a new page or row. Its ID must match the command. */
  create?: PageFrame;
  /** Scope and authorship of a local discussion projection. */
  personal?: {
    pageId: string;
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
  propertyName?: string;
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

export interface SyncTransport {
  fileCreationEnabled?: (session: string, signal: AbortSignal) => Promise<boolean>;
  sendFilePage?: SendFilePage;
  personal?: PersonalTransport;
  /** Revalidate the authenticated account and refresh an expired access credential. */
  session(): Promise<string>;
  snapshot(cursor?: string, session?: string, sidebarVersion?: 1 | 2, options?: Omit<CatalogProjection, "sidebarVersion">): Promise<MobileCatalogSnapshot>;
  changes(input: ChangesRequest, session?: string): Promise<MobileCatalogChanges>;
  commands(
    input: { incarnation: string; commands: (MobileCommand | MobileSidebarCommand | MobilePageCommand | PropertyCommand | ViewCommand)[] },
    session?: string,
  ): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  sidebarCommands?(
    input: { incarnation: string; commands: MobileSidebarCommand[] },
    session: string,
    guard: Pick<RequestOptions, "signal" | "beforeSend">,
  ): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  timerCommand?(
    input: { incarnation: string; command: TimerCommand; retry?: true },
    session: string,
  ): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  sidebarProjection?(): boolean;
  libraryMetadata?(): boolean;
  libraryLinks?: import("../library/links").LinkTransport;
  supportsSidebarCommands?(): boolean;
  supportsPageAction?(capability: PageActionCapability): boolean;
  lifecycleRevisions?(): boolean;
  coverRevisions?(): boolean;
  prepareCover?: PrepareCover;
  supportsPropertyCommands?(): boolean;
  supportsExactCellDependencies?(): boolean;
  propertyRevision?(databaseId: string, id: string, session: string, signal?: AbortSignal): Promise<MobileCommandTarget & { incarnation: string }>;
  supportsViewCommands?(): boolean;
  viewRevisions?(target: ViewTarget, session: string): Promise<MobileCommandTarget & { incarnation: string }>;
  catalogRevisions?(ids: string[], session: string): Promise<ReturnType<typeof mobileCatalogRevisionsSchema.parse>>;
  trash?(cursor: MobileCatalogTrashPage["cursor"], session: string): Promise<MobileCatalogTrashPage>;
  revisions(id: string, session?: string, field?: "lifecycle" | "location" | "icon" | "cover"): Promise<MobileCommandTarget & { incarnation: string }>;
}

export type SyncServices = {
  transport: SyncTransport;
  digest: (text: string) => Promise<Uint8Array>;
  randomBytes: (length: number) => Uint8Array;
  now?: () => number;
  jitter?: () => number;
  coverPreparationAllowed?: () => boolean;
  coverPreparationFinished?: () => void;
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

import type { RequestOptions } from "../connection/client";
import type { PersonalTransport } from "./personal/wire";
import type { TimerCommand, TimerEffect } from "../plugins/timer/core/wire";
import type { MobilePersonalCommand } from "../reuse/personal";
import type { EditComparison } from "./editValues";
import type {
  MobileCatalogChange,
  MobileCatalogChanges,
  MobileCatalogEntry,
  MobileCatalogSnapshot,
  MobileCatalogWatermark,
  MobileChangeCursor,
  MobileCommand,
  MobileCommandBatch,
  MobileSidebarCommand,
  MobileCommandOutcome,
  MobileCommandTarget,
} from "../reuse/contracts";

export type PageFrame = Extract<MobileCatalogEntry, { type: "page" }>;
export type SpaceFrame = Extract<MobileCatalogEntry, { type: "space" }>;
export type CatalogCursor = MobileCatalogChanges["cursor"];
export type ChangesRequest = {
  fingerprintVersion: 1;
  baseline?: string;
} & ({ watermark: MobileCatalogWatermark } | { cursor: MobileChangeCursor });

export type JournalCommand = MobileCommand | MobilePersonalCommand;
export type CommandDraft = JournalCommand extends infer C ? (C extends JournalCommand ? Omit<C, "id"> : never) : never;
export type CommandContext = { session: string; generation: string };
export type RevisionObservation = CommandContext & { target: MobileCommandTarget };
export type LocalEffect = {
  timer?: TimerEffect;
  /** Database projection values to check before obtaining signed row revisions. */
  rowBase?: { createdAt: number; updatedAt: number; values?: Record<string, MobileCommandTarget["fields"][string]["value"]> };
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
  command: JournalCommand;
  reason: string;
  outcome: MobileCommandOutcome | null;
  values: EditComparison;
  personal?: LocalEffect["personal"];
};

export type SyncState =
  | { phase: "idle" | "checking" | "snapshot" | "pulling" | "sending" }
  | { phase: "reset"; reason: string }
  | { phase: "paused"; reason: string }
  | { phase: "retry"; reason: string; retryAt: number };

export interface SyncTransport {
  personal?: PersonalTransport;
  /** Revalidate the authenticated account and refresh an expired access credential. */
  session(): Promise<string>;
  snapshot(cursor?: string, session?: string): Promise<MobileCatalogSnapshot>;
  changes(input: ChangesRequest, session?: string): Promise<MobileCatalogChanges>;
  commands(input: MobileCommandBatch, session?: string): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  sidebarCommands?(
    input: { incarnation: string; commands: MobileSidebarCommand[] },
    session: string,
    guard: Pick<RequestOptions, "signal" | "beforeSend">,
  ): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  timerCommand?(input: { incarnation: string; command: TimerCommand }, session: string): Promise<{ incarnation: string; outcomes: MobileCommandOutcome[] }>;
  revisions(id: string, session?: string): Promise<MobileCommandTarget & { incarnation: string }>;
}

export type SyncServices = {
  transport: SyncTransport;
  digest: (text: string) => Promise<Uint8Array>;
  randomBytes: (length: number) => Uint8Array;
  now?: () => number;
  jitter?: () => number;
};

export type CatalogState = {
  watermark: MobileCatalogWatermark;
  cursor: CatalogCursor | null;
  readAt?: number;
  session: string;
  reset: string | null;
};

export type SpaceCatalog = CommandContext & { spaces: SpaceFrame[]; readAt?: number; reset: string | null; refreshDeferred?: boolean };

export type CompleteChanges = {
  changes: MobileCatalogChange[];
  watermark: MobileCatalogWatermark;
  cursor: CatalogCursor;
};

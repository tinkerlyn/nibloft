import { commandsWithFilesToSend, sendFilesAgain } from "../discussion/uploads";
import { commandDeadlineChecks, holdEdit, pendingAccessSalvage, visibleCommand } from "../policy/pending";
import { copiedFrom, readCopyRights, type CopyRights } from "../policy/copies";
import { galleryDestination, galleryEnvelope } from "../gallery/creation";
import { canRetryCoverPreparation, coverRetryDelay, readCoverDraft, readPreparedCover, type CoverPreparation } from "../page-actions/covers";
import { canEditPageTitle } from "../reuse/sidebar";
import { isSavedSearchCommand } from "../library/savedSearchCommands";
import { isPresentationCommand, presentationCommandSql } from "../database/presentation/command";
import { isPropertyCommand, propertyCommandSql, propertyDatabase } from "../database/schema/definition";
import { mobileTimerLogReuseFieldsSchema } from "../reuse/timer";
import { confirmTimerLogPrerequisite, hasTimerLogRun, releaseTimerRun } from "../plugins/timer/tracking/journal";
import { isLinkChange, writtenCell, type ViewConfig } from "../reuse/database";
import { withoutGoneGroups } from "../database/view-config/rebase";
import { foreignFilter, isViewCommand, viewCommandSql, viewScopeKey, viewScopeSql, type ViewCommand } from "../database/view-config/command";
import { hasUnsentTrashDocument } from "../page-actions/trashGuard";
import { saveLifecycleReceipt } from "../page-actions/revisions";
import { isPageActionCommand, isSidebarCommand, pageActionCapabilities } from "../page-actions/commands";
import { receiveTimerOutcome, reviewTimerConflict } from "../plugins/timer/core/store";
import { patchesUnchanged } from "../plugins/timer/core/preferences";
import { isTimerCommand, parseTimerCommand, usesTimerSync } from "../plugins/timer/core/wire";
import { mobilePersonalCommandSchema, mobileTimerPreferences } from "../reuse/personal";
import { isCommentWrite, isDiscussionCommand, isPersonalCommand } from "./personal/commands";
import { hasCommentHead, readCommentHead } from "./personal/store";
import { differentTaskOccurrence, isTaskCommand, isTaskEdit } from "../tasks/model";
import { hasDocumentBody } from "../reuse/sidebar";
import { isInboxCommand } from "../reminders/model";
import { isNoticeCommand, isWatchCommand } from "../notices/commands";
import { isManyRowsCommand, leftRows } from "../database/manyRows/command";
import { mobileManyRowsCommandSchema } from "../reuse/manyRows";
import { isLinkCommand } from "../pageLinks/commands";
import { receiveLinkChange } from "../pageLinks/replica";
import { forgetPageLinks } from "../pageLinks/store";
import { mobileLinkCommandSchema } from "../reuse/pageLinks";
import { forgetWatching, receiveWatching } from "../notices/watching/store";
import { receiveViewWatching } from "../notices/watching/views/store";
import type { PersonalTransport } from "./personal/wire";
import {
  MOBILE_COMMAND_BATCH_MAX,
  MOBILE_COMMAND_FILE_PREPARATION,
  MOBILE_COMMAND_FUTURE_MS,
  MOBILE_COMMAND_RETENTION_MS,
  MOBILE_COMMAND_REORDER_IDS_MAX,
  mobileCommandSchema,
  mobileDatabaseCommandSchema,
  mobileSidebarCommandSchema,
  mobilePageCommandSchema,
  mobileGalleryCommandSchema,
  GALLERY_BLUEPRINT_VERSION,
  type MobileCatalogEntry,
  type MobileCommandOutcome,
  type MobileCommandTarget,
  type MobileNewRow,
} from "../reuse/contracts";
import { ConnectionError } from "../connection/errors";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { frameKey, purgeConfirmedPermanentDelete, readCatalogState, readFrames } from "./catalog";
import { compareEdit, editedValues, equalValue, fieldValues, matchesIntent, projectedFields, stillAsSeen, type FieldValues } from "./editValues";
import { dropFollower, refusedFollower } from "./followedStatus";
import { roomForRow, writtenOnRow } from "./newRows";
import { dropPlace, forgetsPlace, rowPlace, withoutBase, withoutPlace } from "./rowPlace";
import type { CommandContext, CommandDraft, CommandResults, JournalCommand, LocalEffect, NotSent, PageFrame, RevisionObservation, SyncServices, SyncTransport } from "./types";

export type Entry = {
  id: string;
  sequence: number;
  command: JournalCommand;
  effect: LocalEffect;
  generation: string;
  session: string;
  state: "queued" | "sent" | "applied" | "not_sent";
  reason: string | null;
  receipt: MobileCommandOutcome | null;
  receipt_visible: number;
  wire_command: JournalCommand | null;
  base_values: FieldValues;
  review_values: FieldValues;
};
type EntryRow = Omit<Entry, "command" | "effect" | "receipt" | "wire_command" | "base_values" | "review_values"> & {
  command: string;
  effect: string;
  receipt: string | null;
  wire_command: string | null;
  base_values: string;
  review_values: string;
};
type CommandProof = {
  id: string;
  wire_id: string;
  generation: string;
  session: string;
  target_id: string;
  // A partial row write has both observed bases and a disjoint server receipt.
  adopted_bases: string | null;
  row_revisions: string | null;
};
export type Dispatch = {
  entry: Entry;
  command: JournalCommand;
  adoptedRowBases?: Record<string, string>;
  /** For a new row, when the server makes it from a template: what was written on it so far. */
  newRow?: MobileNewRow;
};

const pending = (entry: Entry) => entry.state === "queued" || entry.state === "sent";
const change = { table: "sync_outbox" };

function outboxChange(command: JournalCommand) {
  if (isViewCommand(command) || isPresentationCommand(command)) return { ...change, key: JSON.stringify(["database-view", viewScopeKey(command.payload)]) };
  if (isPropertyCommand(command)) return { ...change, key: JSON.stringify(["database-schema", propertyDatabase(command)]) };
  if (command.type === "row.create" || command.type === "row.setCells") {
    const { databaseId, id, values } = command.payload;
    // A place counts for every view in the manual order, as a new row does.
    return { ...change, key: JSON.stringify(["database-row", databaseId, id, command.type === "row.create" || rowPlace(command) ? null : Object.keys(values)]) };
  }
  if (isManyRowsCommand(command)) {
    const { databaseId, ids, values } = command.payload;
    return { ...change, key: JSON.stringify(["database-row", databaseId, ids, Object.keys(values)]) };
  }
  return change;
}

export function* readOutbox(tx: ReadTransaction, recovery = false, pageId?: string, includeHeld = false): Task<Entry[]> {
  const conditions = [...(includeHeld ? [] : [visibleCommand]), ...(recovery ? ["state <> 'applied'"] : []), ...(pageId === undefined ? [] : ["json_extract(effect, '$.personal.pageId') = ?"])];
  const filter = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
  return decodeOutbox(yield* tx.all<EntryRow>("SELECT * FROM sync_outbox" + filter + " ORDER BY sequence", pageId === undefined ? [] : [pageId]));
}

export function decodeOutbox(rows: EntryRow[]): Entry[] {
  return rows.map((row) => ({
    ...row,
    command: JSON.parse(row.command),
    effect: JSON.parse(row.effect),
    receipt: row.receipt ? JSON.parse(row.receipt) : null,
    wire_command: row.wire_command ? JSON.parse(row.wire_command) : null,
    base_values: JSON.parse(row.base_values),
    review_values: JSON.parse(row.review_values),
  }));
}

/** The commands storage keeps as unsent work. A conflicted edit of any other kind counts as settled. */
export const unsentCommand =
  `state IN ('queued', 'sent') OR (state = 'not_sent' AND (reason IS NOT 'conflicted' OR ${propertyCommandSql} OR ${presentationCommandSql}
    OR json_extract(command, '$.type') IN ('comment.edit', 'view.create', 'view.update', 'view.delete', 'page.setCover', 'page.setIcon')
    OR json_extract(command, '$.type') GLOB 'savedSearch.*'))`;
// An arrangement that wasn't sent is part of one made on top of it, which has everything of it: only the last one is reviewed.
export const notSentFilter = `(state = 'not_sent' OR (state = 'sent' AND reason = 'clock_skew')) AND json_extract(effect, '$.timer.log.promptSession') IS NULL
  AND NOT (${presentationCommandSql} AND EXISTS (
    SELECT 1 FROM (SELECT json_extract(command, '$.dependsOn[0]') AS former FROM sync_outbox WHERE state = 'not_sent' AND ${presentationCommandSql})
    WHERE former = sync_outbox.id))`;

export const pendingSyncWork = {
  owner: "R02",
  query: `SELECT 1 FROM sync_outbox WHERE (${unsentCommand}) OR (state <> 'applied' AND NOT (${visibleCommand})) UNION ALL SELECT 1 FROM sync_detached_updates LIMIT 1`,
  salvage: [
    { table: "sync_outbox", columns: ["command", "effect", "reason"], where: unsentCommand },
    pendingAccessSalvage,
    { table: "page_cover_drafts", columns: ["command_id", "hash", "size", "filename", "content_type"], where: "hash IS NOT NULL" },
    // sync_detached_updates is salvaged by the storage layer itself (QuarantineSalvage.detachedUpdates).
  ],
};

/** The first of the arrangements that weren't sent and that this one was made on top of: the others only follow from it. */
export function arrangementCause(entries: readonly Entry[], entry: Entry): Entry {
  const former = entries.find(({ id, state }) => state === "not_sent" && entry.command.dependsOn.includes(id));
  return former ? arrangementCause(entries, former) : entry;
}

export function notSent(entries: Entry[], frames: MobileCatalogEntry[]): NotSent[] {
  const trash = new Set(frames.find((frame) => frame.type === "sidebar")?.trash?.pages.map(({ id }) => id));
  const continued = new Set(entries.flatMap(({ state, command }) => (state === "not_sent" && isPresentationCommand(command) ? command.dependsOn : [])));
  return entries.flatMap((entry) => {
    if (continued.has(entry.id) && isPresentationCommand(entry.command)) return [];
    if ((entry.state !== "not_sent" && !(pending(entry) && entry.reason === "clock_skew")) || entry.effect.timer?.log?.promptSession !== undefined) return [];
    if (isTaskCommand(entry.command) && !frames.some((frame) => frame.type === "page" && frame.id === entry.effect.personal?.pageId)) return [];
    const receiptTarget = entry.receipt && "current" in entry.receipt ? entry.receipt.current : undefined;
    const current = {
      ...fieldValues(receiptTarget),
      ...projectedFields(frames, targetId(entry.command)),
      ...entry.review_values,
    };
    const { reason, receipt } = isPresentationCommand(entry.command) ? arrangementCause(entries, entry) : entry;
    const task = isTaskCommand(entry.command) ? entry.effect.task : undefined;
    const date = current.date;
    const taskDates =
      task && (date === null || typeof date === "string")
        ? {
            intended: task.date,
            current: date,
            repeated: differentTaskOccurrence(task, { date, repeat: typeof current.repeat === "string" ? current.repeat : null }),
          }
        : undefined;
    const coverPage = entry.command.type === "page.setCover" && entry.effect.coverDraft && canRetryCoverPreparation(entry.reason, entry.effect.coverDraft.kind)
      ? entry.command.payload.id
      : undefined;
    const liveCoverPage = coverPage ? frames.find((frame) => frame.type === "page" && frame.id === coverPage) : undefined;
    return [
      {
        command: isTaskCommand(entry.command) || entry.command.type === "timer.log" ? { ...entry.command, id: entry.id } : entry.command,
        reason: reason!,
        outcome: receipt,
        values: compareHeld(entry, current),
        ...(isTaskCommand(entry.command) && typeof current.taskText === "string" && { currentTaskText: current.taskText }),
        ...(taskDates && { taskDates }),
        ...(entry.effect.personal && { personal: entry.effect.personal }),
        ...(entry.effect.permanentDelete && { pageActionTitle: entry.effect.permanentDelete.title }),
        ...(entry.effect.coverDraft && { coverDraft: entry.effect.coverDraft }),
        ...(coverPage && trash.has(coverPage) && { coverPageTrashed: true }),
        ...(liveCoverPage?.type === "page" && canEditPageTitle(liveCoverPage) && { coverCanRetry: true }),
        ...(entry.effect.propertyName && { propertyName: entry.effect.propertyName }),
        ...(entry.effect.columnNames && { columnNames: entry.effect.columnNames }),
        ...(entry.effect.view?.named && { filterRows: Object.values(entry.effect.view.named).map(({ title }) => title) }),
        ...(entry.effect.timer?.log && {
          timerLog: {
            ...entry.effect.timer.log,
            ...(entry.wire_command && (!entry.receipt || (entry.receipt.outcome === "refused" && entry.receipt.reason === "expired"))
              && { deliveryUnconfirmed: true }),
          },
        }),
        ...(entry.effect.leftRows && { leftRows: entry.effect.leftRows }),
        ...(entry.effect.relatedRowCreated && { relatedRowCreated: true }),
      },
    ];
  });
}

export function targetId(command: JournalCommand): string {
  if (command.type === "favorites.reorder") return "favorites";
  if (command.type === "spaces.reorder") return "spaces";
  if ("id" in command.payload) return command.payload.id;
  if ("source" in command.payload) {
    return command.payload.source.kind === "block" ? command.payload.source.pageId : command.payload.source.rowId;
  }
  return ("rowId" in command.payload && command.payload.rowId) || command.payload.databaseId;
}

function creation(command: JournalCommand) {
  return command.type === "page.create" || command.type === "row.create";
}

export function uuid7(bytes: Uint8Array, time: number) {
  if (bytes.length !== 16 || !Number.isSafeInteger(time) || time < 0 || time >= 2 ** 48) throw new RangeError("Invalid command clock or random data.");
  for (let i = 5; i >= 0; i--) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = (bytes[6]! & 15) | 112;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function payloadBytes(value: string) {
  let count = 0;
  for (const char of value) {
    const point = char.codePointAt(0)!;
    count += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return count;
}

const maxPayload = 256 * 1024;
const batchBytes = (incarnation: string, commands: JournalCommand[], newRows: MobileNewRow[] = []) =>
  payloadBytes(JSON.stringify({ incarnation, commands, ...(newRows.length && { newRows }) }));

/**
 * A view keeps the conditions this app doesn't know, as a newer server or browser wrote them: the schema would drop what it
 * doesn't know of one, or refuse the whole edit. Those it knows are checked, and the lists go out as they were. So do those
 * that pick the columns of a board.
 */
function parseViewEdit(command: Extract<ViewCommand, { type: "view.update" }>): JournalCommand | undefined {
  const { config } = command.payload;
  if (!config) return;
  const checked: ViewConfig = { ...config };
  const kept: ViewConfig = {};
  for (const setting of ["filters", "simpleFilters"] as const) {
    const list = config[setting];
    if (!list?.some(foreignFilter)) continue;
    kept[setting] = list;
    checked[setting] = list.filter((filter) => !foreignFilter(filter));
  }
  for (const setting of ["relatedGroups", "relatedSubGroups"] as const) {
    const chosen = config[setting];
    if (typeof chosen !== "object" || !chosen.filters.some(foreignFilter)) continue;
    kept[setting] = chosen;
    const filters = chosen.filters.filter((filter) => !foreignFilter(filter));
    if (filters.length) checked[setting] = { ...chosen, filters };
    else delete checked[setting];
  }
  if (!Object.keys(kept).length) return;
  const parsed = mobileDatabaseCommandSchema.parse({ ...command, payload: { ...command.payload, config: checked } }) as typeof command;
  return { ...parsed, payload: { ...parsed.payload, config: { ...parsed.payload.config, ...kept } } };
}

function parseDatabaseEdit<T extends JournalCommand>(command: T, generation?: string): T {
  const view = isViewCommand(command) && command.type === "view.update" ? parseViewEdit(command) : undefined;
  if (view) return view as T;
  const parsed = mobileDatabaseCommandSchema.safeParse(command);
  if (parsed.success) return parsed.data as T;
  // Keep the command-size feedback when the shared schema rejects the raw config first.
  if (command.type === "property.update" && command.payload.config?.button && batchBytes(generation ?? "", [command]) > maxPayload) {
    throw new RangeError("The command exceeds the server's request limit.");
  }
  throw parsed.error;
}

export function* recoveryLocked(tx: ReadTransaction): Task<boolean> {
  const [recovery] = yield* tx.all("SELECT 1 FROM sync_recovery");
  return Boolean(recovery);
}

function* assertEditable(tx: ReadTransaction): Task<void> {
  if (yield* recoveryLocked(tx)) throw new Error("Finish account recovery before editing.");
}

export async function enqueue(
  replica: Replica,
  services: SyncServices,
  draft: CommandDraft,
  effect: LocalEffect,
  context?: CommandContext | RevisionObservation,
  supersedes?: string,
  project?: (tx: WriteTransaction, id: string) => Task<void>,
  guard?: (tx: WriteTransaction) => Task<void>,
): Promise<string> {
  return replica.write(function* (tx) {
    const id = yield* enqueueIn(tx, services, draft, effect, context, supersedes, function* (tx) {
      if (guard) yield* guard(tx);
      if (replica.restoredFromBackup) throw new Error("Refresh the account before editing.");
    });
    if (project) yield* project(tx, id);
    return id;
  });
}

export const newCommandId = (services: Pick<SyncServices, "randomBytes" | "now">) => uuid7(services.randomBytes(16), (services.now ?? Date.now)());

export function* enqueueIn(
  tx: WriteTransaction,
  services: Pick<SyncServices, "randomBytes" | "now">,
  draft: CommandDraft,
  effect: LocalEffect,
  context?: CommandContext | RevisionObservation,
  supersedes?: string,
  guard?: (tx: WriteTransaction) => Task<void> | void,
  timerLogClaimId?: string,
): Task<string> {
  const candidate = { ...draft, id: draft.type === "timer.log" && timerLogClaimId ? timerLogClaimId : newCommandId(services) };
  const command = isTimerCommand(candidate)
    ? parseTimerCommand(candidate)
    : isPersonalCommand(candidate)
      ? mobilePersonalCommandSchema.parse(candidate)
      : isSidebarCommand(candidate)
        ? mobileSidebarCommandSchema.parse(candidate)
        : isPageActionCommand(candidate)
          ? mobilePageCommandSchema.parse(candidate)
          : candidate.type === "gallery.create"
            ? mobileGalleryCommandSchema.parse(candidate)
            : isLinkCommand(candidate)
              ? mobileLinkCommandSchema.parse(candidate)
            : isManyRowsCommand(candidate)
              ? mobileManyRowsCommandSchema.parse(candidate)
            : isViewCommand(candidate) || isPresentationCommand(candidate) || isPropertyCommand(candidate)
              ? parseDatabaseEdit(candidate, context?.generation)
              : mobileCommandSchema.parse(candidate);
  if (
    isPersonalCommand(command) &&
    !isSavedSearchCommand(command) &&
    !isNoticeCommand(command) &&
    (!(isDiscussionCommand(command) || isInboxCommand(command) || isTaskCommand(command)) || !effect.personal?.pageId)
  ) {
    throw new Error("The personal command needs a supported local scope.");
  }
  const reached = isDiscussionCommand(command) && effect.personal ? yield* copiedFrom(tx, effect.personal.pageId) : undefined;
  const serializedEffect = JSON.stringify({
    ...effect,
    ...(reached && { personal: { ...effect.personal, source: reached } }),
    // A reviewed replacement starts at its newly confirmed live revision.
    twinFields: supersedes ? undefined : effect.twinFields,
    projectedTwinFields: supersedes ? undefined : effect.projectedTwinFields,
    skippedBaseFields: supersedes ? undefined : effect.skippedBaseFields,
    sentAnew: undefined,
    adoptedRowBases: undefined,
    propertyBase: undefined,
    view: (effect.view?.created || effect.view?.named) && { created: effect.view.created, named: effect.view.named },
    rowBase: effect.rowBase && { createdAt: effect.rowBase.createdAt, over: effect.rowBase.over },
  });
  if (effect.create && (!creation(command) || effect.create.id !== targetId(command))) throw new Error("The new frame must match its command.");
  const bases = Object.values(command.base);
  const dependencyIds = [...new Set(command.dependsOn)];
  if (dependencyIds.length !== command.dependsOn.length) throw new Error("Command dependencies must be unique.");
  for (const base of bases) {
    if (typeof base !== "string" && !dependencyIds.includes(base.commandId)) throw new Error("A base reference must be a command dependency.");
  }

  yield* assertEditable(tx);
  const guarded = guard?.(tx);
  if (guarded) yield* guarded;
  const catalog = yield* readCatalogState(tx);
  if (!catalog || (catalog.reset && (isSidebarCommand(command) || isPageActionCommand(command)))) throw new Error("Refresh the account before editing.");
  const {
    session,
    watermark: { incarnation },
  } = catalog;
  if ((bases.some((base) => typeof base === "string") && !context) || (context && (context.session !== session || context.generation !== incarnation))) {
    throw new Error("The edit base belongs to a different sync session.");
  }
  if (batchBytes(incarnation, [command]) > maxPayload) throw new RangeError("The command exceeds the server's request limit.");
  if (command.type === "gallery.create") {
    if (
      !context ||
      catalog.reset ||
      supersedes ||
      bases.length ||
      dependencyIds.length ||
      command.id === command.payload.id ||
      command.payload.blueprintVersion !== GALLERY_BLUEPRINT_VERSION ||
      serializedEffect !== "{}"
    )
      throw new ConnectionError("cancelled");
    const [existing] = yield* tx.all("SELECT 1 FROM sync_outbox WHERE json_extract(command, '$.type') = 'gallery.create' LIMIT 1");
    const [space] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["space:" + command.payload.workspaceId]);
    if (existing || !space || !galleryDestination(JSON.parse(space.frame))) throw new ConnectionError("cancelled");
  }
  const placement = isViewCommand(command) || isPresentationCommand(command) ? viewScopeKey(command.payload) : null;
  for (const id of dependencyIds) {
    // An edit of a view or of the presentation may wait behind a still-outstanding edit from the previous sign-in
    // in the same placement. The planner must rebind that prerequisite before sending.
    const [dependency] = yield* tx.all(
      `SELECT id FROM sync_outbox WHERE id = ? AND state <> 'not_sent' AND generation = ?
         AND (session = ? OR (state IN ('queued', 'sent') AND (${viewCommandSql} OR ${presentationCommandSql}) AND ${viewScopeSql} = ?))
         UNION ALL SELECT id FROM sync_command_proofs WHERE id = ? AND generation = ? AND session = ?`,
      [id, incarnation, session, placement, id, incarnation, session],
    );
    if (!dependency) throw new Error("The prerequisite must be queued or confirmed in this sync session.");
  }
  if (supersedes && !(yield* discardNotSent(tx, supersedes))) throw new Error("The edit is no longer available for review.");
  const observation = context && "target" in context ? context.target : undefined;
  const base: FieldValues = { ...effect.rowBase?.values, ...effect.view?.original };
  if (effect.propertyBase !== undefined) base.property = effect.propertyBase;
  if (effect.personal?.awaitBody !== undefined) base.body = effect.personal.awaitBody;
  for (const [field, reference] of Object.entries(command.base)) {
    if (typeof reference !== "string") continue;
    const observed = observation?.id === targetId(command) ? observation.fields[field] : undefined;
    if (observed?.revision === reference) base[field] = observed.value;
  }
  yield* tx.run(
    outboxChange(command),
    "INSERT INTO sync_outbox(sequence, id, command, effect, generation, session, state, base_values) VALUES (NULL, ?, ?, ?, ?, ?, 'queued', ?)",
    [command.id, JSON.stringify(command), serializedEffect, incarnation, session, JSON.stringify(base)],
  );

  return command.id;
}

export function* discardNotSent(tx: WriteTransaction, id: string): Task<boolean> {
  const [entry] = yield* tx.all<{ command: string; reason: string }>(`SELECT command, reason FROM sync_outbox WHERE id = ? AND state = 'not_sent' AND ${visibleCommand}`, [id]);
  if (!entry || JSON.parse(entry.command).type === "gallery.create") return false;
  if (entry.reason === "timer_log_generation_changed") yield* releaseTimerRun(tx, id);
  const command = JSON.parse(entry.command) as JournalCommand;
  if (isManyRowsCommand(command)) {
    // The rows that took it show it until the copy has it.
    const shown = yield* tx.run(outboxChange(command), "UPDATE sync_outbox SET state = 'applied', reason = NULL WHERE id = ? AND state = 'not_sent' AND receipt_visible = 1", [id]);
    if (shown.changes) return true;
  }
  const result = yield* tx.run(outboxChange(command), "DELETE FROM sync_outbox WHERE id = ? AND state = 'not_sent'", [id]);
  // The arrangements that this one was made on top of go with it: they aren't listed (see `notSentFilter`).
  if (isPresentationCommand(command)) for (const former of command.dependsOn) yield* discardNotSent(tx, former);
  return result.changes > 0;
}

/** Keeps what the server has now with a change that waits for a decision, so that it is shown beside it. */
export function* reviewed(tx: WriteTransaction, id: string, values: FieldValues): Task<void> {
  if (yield* recoveryLocked(tx)) return;
  yield* tx.run(change, "UPDATE sync_outbox SET review_values = ? WHERE id = ? AND state = 'not_sent'", [JSON.stringify(values), id]);
}

/** Run in the transaction that resolves the reviewed draft, even when it already matches the server. */
export function* supersedeHeldCells(tx: WriteTransaction, reviewed: Entry): Task<void> {
  if (reviewed.command.type !== "row.setCells") return;
  const { databaseId, id, values } = reviewed.command.payload;
  const held = decodeOutbox(
    yield* tx.all<EntryRow>(
      `SELECT * FROM sync_outbox WHERE state = 'not_sent' AND json_extract(command, '$.type') = 'row.setCells'
       AND json_extract(command, '$.payload.databaseId') = ? AND json_extract(command, '$.payload.id') = ? AND ${visibleCommand}`,
      [databaseId, id],
    ),
  );
  // Another confirmation can narrow a multi-cell draft while revisions are in flight.
  const current = held.find((entry) => entry.id === reviewed.id);
  if (!current || JSON.stringify(current.command) !== JSON.stringify(reviewed.command)) throw new Error("The edit is no longer available for review.");
  const sequence = reviewed.effect.rowEditSequence ?? reviewed.sequence;
  for (const entry of held) {
    const { command, effect } = entry;
    if (command.type !== "row.setCells" || (effect.rowEditSequence ?? entry.sequence) >= sequence) continue;
    const keys = Object.keys(command.payload.values);
    const overlap = keys.filter((key) => Object.hasOwn(values, key));
    if (!overlap.length) continue;
    if (overlap.length === keys.length) {
      yield* discardNotSent(tx, entry.id);
      continue;
    }

    // Keep the original wire envelope and receipt intact. Only the remaining draft can be resubmitted.
    const change = outboxChange(command);
    const fields = effect.fields && { ...effect.fields };
    const removed = new Set<string>();
    const droppedLinks = new Set<string>();
    for (const key of overlap) {
      const field = "p:" + key;
      const value = command.payload.values[key];
      if (Array.isArray(value)) for (const link of value) if (typeof link === "string") droppedLinks.add(link);
      const reference = command.base[field];
      if (reference && typeof reference !== "string") removed.add(reference.commandId);
      delete command.payload.values[key];
      delete command.base[field];
      delete entry.base_values[field];
      delete entry.review_values[field];
      delete fields?.[field];
      delete effect.twinProperties?.[field];
      delete effect.links?.[field];
    }
    const retained = (field: string) => Object.hasOwn(command.payload.values, field.slice(2));
    effect.twinFields = effect.twinFields?.filter(retained);
    effect.projectedTwinFields = effect.projectedTwinFields?.filter(retained);
    effect.skippedBaseFields = effect.skippedBaseFields?.filter(retained);
    // A create can supply several links, or also be the base of another
    // cell. Compaction may have left only its proof, or neither record.
    if (droppedLinks.size && (command.dependsOn.length || effect.relatedRowCreates?.length)) {
      const remaining = Object.values(command.payload.values).filter(Array.isArray);
      const dependencies = JSON.stringify([...command.dependsOn, ...(effect.relatedRowCreates ?? [])]);
      const targets = yield* tx.all<{ id: string; row: string }>(
        `SELECT id, command->>'$.payload.id' AS row FROM sync_outbox
           WHERE id IN (SELECT value FROM json_each(?)) AND command->>'$.type' = 'row.create'
         UNION SELECT id, target_id AS row FROM sync_command_proofs WHERE id IN (SELECT value FROM json_each(?))`,
        [dependencies, dependencies],
      );
      for (const [id, row] of Object.entries(effect.relatedRowTargets ?? {})) targets.push({ id, row });
      for (const { id, row } of targets) {
        if (remaining.some((links) => links.includes(row))) removed.delete(id);
        else if (droppedLinks.has(row)) removed.add(id);
      }
      if (effect.relatedRowCreates) {
        // Old drafts may have outlived both the create and its proof. A row.create
        // target must be a UUID. Keep ambiguous arrays until we can prove the link is gone.
        if (!remaining.some((links) => links.some((link) => typeof link === "string" && link.length === 36))) {
          for (const id of effect.relatedRowCreates) removed.add(id);
        }
        effect.relatedRowCreates = effect.relatedRowCreates.filter((id) => !removed.has(id));
        if (!effect.relatedRowCreates.length) {
          delete effect.relatedRowCreates;
          delete effect.relatedRowCreated;
        }
      }
      if (effect.relatedRowTargets) {
        for (const id of removed) delete effect.relatedRowTargets[id];
        if (!Object.keys(effect.relatedRowTargets).length) delete effect.relatedRowTargets;
      }
    }
    for (const reference of Object.values(command.base)) if (typeof reference !== "string") removed.delete(reference.commandId);
    command.dependsOn = command.dependsOn.filter((dependency) => !removed.has(dependency));
    // A narrowed draft must never resume an old envelope containing superseded cells.
    yield* tx.run(change, `UPDATE sync_outbox SET command = ?, effect = ?, base_values = ?, review_values = ?,
      reason = CASE WHEN reason = 'exact_cell_bases_unavailable' THEN 'edit_base_requires_review' ELSE reason END WHERE id = ?`, [
      JSON.stringify(command),
      JSON.stringify({ ...effect, fields }),
      JSON.stringify(entry.base_values),
      JSON.stringify(entry.review_values),
      entry.id,
    ]);
  }
}

export type CancelPermanentDelete = "cancelled" | "sent" | "unavailable";
const deleteDispatchUnsent = "delete_dispatch_unsent";

export function* cancelPermanentDelete(tx: WriteTransaction, pageId: string): Task<CancelPermanentDelete> {
  const result = yield* tx.run(change,
    `DELETE FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.deletePermanently'
      AND json_extract(command, '$.payload.id') = ? AND state = 'queued' AND wire_command IS NULL AND ${visibleCommand}`,
    [pageId],
  );
  if (result.changes) return "cancelled";
  const [dispatched] = yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.deletePermanently'
      AND json_extract(command, '$.payload.id') = ? AND wire_command IS NOT NULL AND reason IS NOT ?`,
    [pageId, deleteDispatchUnsent],
  );
  return dispatched ? "sent" : "unavailable";
}

/** Drops what hasn't gone out yet for a comment that is deleted: edits of it and reactions to it. */
export function* discardCommentChanges(tx: WriteTransaction, pageId: string, id: string): Task<void> {
  yield* tx.run(
    change,
    `DELETE FROM sync_outbox WHERE json_extract(command, '$.type') IN ('comment.edit', 'comment.react')
      AND json_extract(effect, '$.personal.pageId') = ? AND json_extract(command, '$.payload.id') = ?
      AND (state = 'not_sent' OR (state = 'queued' AND wire_command IS NULL)) AND ${visibleCommand}`,
    [pageId, id],
  );
}

export function* report(tx: WriteTransaction, id: string, reason: string, command: JournalCommand): Task<void> {
  yield* tx.run(outboxChange(command), "UPDATE sync_outbox SET state = 'not_sent', reason = ?, receipt_visible = 0 WHERE id = ?", [reason, id]);
}

const rowWrites = new Set<JournalCommand["type"]>(["row.create", "row.setCells", "row.duplicate", "page.trash", "button.press"]);
const pageWritable = (page?: PageFrame) => page?.role === "full" || page?.role === "editor";

async function canReplay(
  entry: Entry,
  frames: Map<string, MobileCatalogEntry>,
  creates: Map<string, Entry>,
  selected: Map<string, Dispatch>,
  probeRow: (id: string) => Promise<boolean>,
  copies: CopyRights,
): Promise<boolean> {
  const { command } = entry;
  const page = (id: string) => frames.get("page:" + id) as PageFrame | undefined;
  const local = (id: string) => {
    const entry = creates.get(id);
    if (!entry) return false;
    if (command.dependsOn.includes(entry.id)) return true;
    // Later edits name their preceding cell edit. Follow only this batch's
    // same-row chain, before the create can be visible to a revisions probe.
    if (command.type !== "row.setCells" || entry.command.type !== "row.create") return false;
    const ancestors = new Set(command.dependsOn);
    for (const dependency of ancestors) {
      if (dependency === entry.id) return true;
      const prior = selected.get(dependency)?.entry.command;
      if (prior?.type === "row.setCells" && prior.payload.id === id) {
        for (const parent of prior.dependsOn) ancestors.add(parent);
      }
    }
    return false;
  };
  const editor = (id: string) => pageWritable(page(id)) || Boolean(local(id));
  const workspace = (id: string) => {
    const frame = frames.get("space:" + id);
    return frame?.type === "space" && (frame.role === "owner" || frame.role === "editor");
  };
  const row = (id: string) => (page(id) || local(id) ? editor(id) : probeRow(id));

  if (isSidebarCommand(command) || isPageActionCommand(command) || isSavedSearchCommand(command)) return true;
  switch (command.type) {
    case "task.check":
    case "task.setDueDate":
    case "task.setAssignees": {
      const frame = page(command.payload.pageId);
      return !!frame && pageWritable(frame) && !frame.locked && hasDocumentBody(frame);
    }
    case "reminder.dismiss":
    case "notification.read": {
      const { pageId, source } = entry.effect.personal ?? {};
      return (!!pageId && !!page(pageId)) || (!!source && !!page(source));
    }
    case "timer.start":
    case "timer.stop":
    case "timer.pause":
    case "timer.resume":
    case "timer.prefs.set":
    case "timer.log":
    case "preferences.set":
      return true;
    case "history.restore":
    case "content.import":
    case "content.export":
      return false;
    case "page.create": {
      const { parentId, workspaceId } = command.payload;
      const parent = parentId && page(parentId);
      // A database row is not a catalog frame. Probe it like a cell edit and let the server check the grant.
      return parentId ? (await row(parentId)) && (!parent || parent.workspaceId === workspaceId) : workspace(workspaceId);
    }
    case "page.rename":
      return row(command.payload.id);
    case "page.move": {
      const { id, parentId, workspaceId } = command.payload;
      const source = page(id);
      const prerequisite = creates.get(id)?.command;
      const sourceSpace = source?.workspaceId ?? (prerequisite?.type === "page.create" ? prerequisite.payload.workspaceId : undefined);
      if (!sourceSpace || (source?.role !== "full" && !local(id))) return false;
      const destination = workspaceId ?? sourceSpace;
      if (destination !== sourceSpace && (!workspace(sourceSpace) || !workspace(destination))) return false;
      const parent = parentId && page(parentId);
      return parentId ? (await row(parentId)) && (!parent || parent.workspaceId === destination) : workspace(destination);
    }
    case "property.create":
    case "property.update":
    case "property.setMeaning":
    case "property.delete":
    case "properties.reorder":
    case "properties.setTaskColumns": {
      const database = page(propertyDatabase(command));
      if (database?.kind !== "database" || database.locked || !pageWritable(database)) return false;
      if (entry.effect.rollupTarget && page(entry.effect.rollupTarget)?.kind !== "database") return false;
      if (command.type === "property.create" && command.payload.type === "relation") {
        const target = command.payload.config.databaseId && page(command.payload.config.databaseId);
        return !!target && target.kind === "database" && (!command.payload.twoWay || (!target.locked && pageWritable(target)));
      }
      return true;
    }
    case "presentation.update": {
      const database = page(command.payload.databaseId);
      return database?.kind === "database" && !database.locked && pageWritable(database);
    }
    case "view.create":
    case "view.update":
    case "view.delete": {
      const { databaseId, owner } = command.payload;
      if (!owner) return editor(databaseId);
      if (!page(databaseId)) return false;
      // The page of a database row is not a catalog frame: ask whether it is still there, and let the server check the grant.
      return page(owner.pageId) ? editor(databaseId) || editor(owner.pageId) : row(owner.pageId);
    }
    case "row.create":
      // Without a copy to tell where they may make rows, the server does.
      return editor(command.payload.databaseId) || (!!page(command.payload.databaseId) && copies.makes(command.payload) === true);
    case "row.setCells":
      return row(command.payload.id);
    case "button.press":
    case "form.submit": {
      const { source } = command.payload;
      return source.kind === "block" ? editor(source.pageId) : !!page(source.databaseId) && (await row(source.rowId));
    }
    case "automation.run":
    case "automation.pause":
    case "automation.resume":
      return (
        page(command.payload.databaseId)?.role === "full" && (!("rowId" in command.payload) || !command.payload.rowId || (await row(command.payload.rowId)))
      );
    default:
      return false;
  }
}

export class ResetRequired extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** A pass probes each uncatalogued row once, through the pass's revisions reader. */
export function rowAccessProbe(transport: Pick<SyncTransport, "revisions">, context: CommandContext) {
  const checked = new Map<string, Promise<boolean>>();
  return (id: string) => {
    let probe = checked.get(id);
    if (!probe) {
      probe = transport
        .revisions(id, context.session)
        .then((target) => {
          if (target.incarnation !== context.generation) throw new ResetRequired("generation_changed");
          return target.id === id;
        })
        .catch((error: unknown) => {
          if (error instanceof ConnectionError && (error.details.status === 404 || error.details.serverCode === "target_trashed")) return false;
          throw error;
        });
      checked.set(id, probe);
    }
    return probe;
  };
}

export const commandTime = (id: string) => Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);

/**
 * Replica migration 101 gave the proofs of commands confirmed before it 30 days from the
 * upgrade. The server keeps a receipt for 30 days from the command time, so a dependent
 * edit could wait on a receipt the server no longer has. Proofs written since then
 * already expire at that time, and adopted proofs keep their own expiry.
 */
export function* limitProofExpiry(tx: WriteTransaction): Task<void> {
  const proofs = yield* tx.all<{ id: string; wire_id: string; expires_at: number }>(
    "SELECT id, wire_id, expires_at FROM sync_command_proofs WHERE adopted_bases IS NULL",
  );
  for (const proof of proofs) {
    const limit = commandTime(proof.wire_id) + MOBILE_COMMAND_RETENTION_MS;
    if (Number.isSafeInteger(limit) && limit < proof.expires_at) {
      yield* tx.run({ table: "sync_command_proofs" }, "UPDATE sync_command_proofs SET expires_at = ? WHERE id = ?", [limit, proof.id]);
    }
  }
}

const revisionBody = (token: string) => token.slice(0, token.lastIndexOf("."));

function sameContext(proof: CommandContext, context: CommandContext) {
  return proof.session === context.session && proof.generation === context.generation;
}

export function needsExactCellDependencies({ wire_command: wire, effect }: Entry) {
  return wire && effect.atomicRowWire !== wire.id && Object.values(wire.base).some((base) => typeof base !== "string");
}

function fieldRevisions(fields: MobileCommandTarget["fields"]) {
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, value.revision]));
}

function storedRevision(revisions: string | null, field: string) {
  return revisions ? (JSON.parse(revisions) as Record<string, string>)[field] : undefined;
}

// Older drafts cannot distinguish relations from other cells. Keep the
// whole draft and protect every signed field in that case.
function mayBeTwin({ twinProperties, twinFields }: LocalEffect, field: string) {
  return twinProperties === undefined || !!twinProperties[field] || !!twinFields?.includes(field);
}

// An older draft has no property types. Links are arrays of row IDs, and
// clearing one can be a null write. A recorded scalar rules out a link clear.
function possibleRelation(entry: Entry, field: string, value: unknown) {
  if (!mayBeTwin(entry.effect, field)) return false;
  const before = entry.base_values[field];
  const links = (items: unknown) => Array.isArray(items) && items.every((item) => typeof item === "string");
  return links(value) || (value === null && (before == null || links(before)));
}

// An earlier twin can invalidate the observed match. A later one matters
// only if a subsequent edit needs this receipt across the backlink change.
function backlinkConstraint(entries: Entry[], rejected: ReadonlyMap<string, string>, current: Entry, target: RevisionObservation["target"], field: string) {
  const twin = current.effect.twinProperties?.[field];
  const value = target.fields[field]?.value;
  if (!twin && (!mayBeTwin(current.effect, field) || (value !== null && !Array.isArray(value)))) return;
  let laterTwin = false;
  for (const entry of entries) {
    if (!pending(entry) || rejected.has(entry.id) || entry.id === current.id) continue;
    // An earlier attempt may already have omitted this property.
    const command = entry.wire_command ?? entry.command;
    if (command.type !== "row.setCells" && command.type !== "row.create") continue;
    const reference = command.base[field];
    if (laterTwin && typeof reference === "object" && reference.commandId === current.id) return "receipt";
    const { databaseId, id, values } = command.payload;
    if (!values || (twin && databaseId !== twin.databaseId)) continue;
    const linked = Array.isArray(value) && value.includes(id);
    // A pre-upgrade draft can lack the property pair. Use the other end's
    // metadata if present, otherwise conservatively check possible link arrays.
    const changesLink = (links: unknown) =>
      isLinkChange(links)
        ? !!(linked ? links.remove : links.add)?.includes(target.id)
        : (links === null || Array.isArray(links)) && linked !== (Array.isArray(links) && links.includes(target.id));
    if (twin) {
      if (!changesLink(values[twin.propertyId])) continue;
    } else {
      const pairs = entry.effect.twinProperties;
      if (!Object.entries(values).some(([key, links]) => (!pairs || pairs["p:" + key]?.propertyId === field.slice(2)) && changesLink(links))) continue;
    }
    if (entry.sequence < current.sequence) return "earlier";
    laterTwin = true;
  }
}

export function hasEarlierBacklink(entries: Entry[], current: Entry, target: RevisionObservation["target"], rejected: ReadonlyMap<string, string> = new Map()) {
  if (current.command.type !== "row.setCells") return false;
  return Object.keys(current.command.payload.values).some((key) => backlinkConstraint(entries, rejected, current, target, "p:" + key) === "earlier");
}

/** A held edit beside what the server has, as somebody reviews it: links are added to and removed from what is there now. */
export function compareHeld({ command, effect, base_values }: Entry, current: FieldValues) {
  const compared = compareEdit(command, base_values, current);
  for (const [field, change] of Object.entries(effect.links ?? {})) {
    const cell = compared[field];
    if (cell && Object.hasOwn(cell, "current")) cell.intent = writtenCell(cell.current as string[] | null, change) as string[] | null;
  }
  return compared;
}

/** An edit beside what the server has. Links that are added and removed aren't compared: they go with whatever is there. */
function compareBased({ command, effect, base_values }: Entry, current: FieldValues) {
  const compared = compareEdit(command, base_values, current);
  for (const field of Object.keys(effect.links ?? {})) delete compared[field];
  return compared;
}

function* saveAdoptedRowBases(tx: WriteTransaction, id: string, bases?: Record<string, string>): Task<void> {
  if (bases) {
    yield* tx.run(change, "UPDATE sync_outbox SET effect = json_set(effect, '$.adoptedRowBases', json(?)) WHERE id = ?", [JSON.stringify(bases), id]);
  } else {
    yield* tx.run(change, "UPDATE sync_outbox SET effect = json_remove(effect, '$.adoptedRowBases') WHERE id = ?", [id]);
  }
}

/** Preserve the authored command. A changed wire dependency requires a new wire ID. */
function resolveCommand(
  entry: Entry,
  context: CommandContext,
  selected: Map<string, Dispatch>,
  proofs: Map<string, CommandProof>,
  newId: () => string,
  now: number,
  exactCellBases: boolean,
  adoptedRowBases?: Dispatch["adoptedRowBases"],
) {
  const { command } = entry;
  const ids = new Map<string, string>();
  for (const id of command.dependsOn) {
    const proof = proofs.get(id);
    // A partial write still has a server receipt and must succeed before its children.
    if (!proof?.adopted_bases || proof.row_revisions) ids.set(id, selected.get(id)?.command.id ?? proof?.wire_id ?? id);
  }
  const base: JournalCommand["base"] = {};
  for (const [field, value] of Object.entries(command.base)) {
    if (typeof value === "string") {
      const bound = sameContext(entry, context) ? entry.wire_command?.base[field] : undefined;
      base[field] = typeof bound === "string" ? bound : value;
    } else {
      const { commandId } = value;
      const proof = proofs.get(commandId);
      const prior = selected.get(commandId);
      const revision = proof ? storedRevision(proof.adopted_bases, field) : prior?.adoptedRowBases?.[field];
      if (revision) {
        const target = proof?.target_id ?? (prior && targetId(prior.command));
        if (target !== targetId(command)) return undefined;
        base[field] = revision;
      } else {
        const wireId = ids.get(commandId);
        if (!wireId) return undefined;
        base[field] = { commandId: wireId };
      }
    }
  }
  const resolved = { ...command, dependsOn: [...ids.values()], base };
  if (resolved.type === "row.setCells") {
    const values = { ...resolved.payload.values };
    for (const [field, change] of Object.entries(entry.effect.links ?? {})) {
      if (Object.hasOwn(values, field.slice(2))) values[field.slice(2)] = change;
    }
    resolved.payload = { ...resolved.payload, values };
    // Check final signed bases, including revisions reissued after sign-in
    // and dependencies satisfied by a skipped cell instead of a receipt.
    const requireExact = Object.entries(base).some(([field, ref]) => {
      if (typeof ref !== "string") return false;
      if (adoptedRowBases || typeof command.base[field] === "object" || entry.effect.skippedBaseFields?.includes(field)) return true;
      // Even on first delivery in the original session, a browser edit
      // can land after preflight and lose to a fast iPad's timestamp.
      return exactCellBases || !sameContext(entry, context)
        ? mayBeTwin(entry.effect, field)
        : possibleRelation(entry, field, resolved.payload.values[field.slice(2)]);
    });
    if (requireExact && !exactCellBases) return undefined;
    if (requireExact) resolved.payload = { ...resolved.payload, exactBases: true };
  }
  const equivalent = (candidate: JournalCommand) =>
    JSON.stringify([resolved.dependsOn, resolved.base]) === JSON.stringify([candidate.dependsOn, candidate.base]);
  if (
    entry.receipt?.outcome === "refused" &&
    entry.receipt.reason === "clock_skew" &&
    commandTime(entry.wire_command?.id ?? command.id) > now + MOBILE_COMMAND_FUTURE_MS
  ) {
    return command.type === "timer.log" ? (entry.wire_command ?? command) : withCommandId(resolved, newId());
  }
  if (entry.wire_command && sameContext(entry, context)) {
    const protectedWire = entry.wire_command.type === "row.setCells" && entry.wire_command.payload.exactBases;
    if (equivalent(entry.wire_command) && (resolved.type !== "row.setCells" || !resolved.payload.exactBases || protectedWire)) return entry.wire_command;
    // The server binds a blocked command to its old bytes. Rebuild only once
    // we know that attempt was blocked and therefore made no edit.
    if (entry.receipt?.outcome !== "blocked") return undefined;
    return withCommandId(resolved, newId());
  }
  // The server answered this ID as it was: what is sent now is another command.
  return equivalent(command) && !entry.effect.sentAnew ? resolved : withCommandId(resolved, newId());
}

function withCommandId(command: JournalCommand, id: string): JournalCommand {
  return isTimerCommand(command) ? parseTimerCommand({ ...command, id }) : { ...command, id };
}

// Reserve the intervening commands too. A write through the reciprocal
// property has a different row ID and no explicit dependency on this cell.
function twinSpans(entries: Entry[]) {
  const spans = new Map<string, number>();
  if (!entries.some((entry) => entry.effect.twinFields && pending(entry))) return spans;
  const queue = entries.filter(pending);
  const positions = new Map(queue.map(({ id }, index) => [id, index]));
  for (let i = queue.length - 1; i >= 0; i--) {
    const entry = queue[i]!;
    for (const field of entry.effect.twinFields ?? []) {
      const ref = entry.command.base[field];
      if (typeof ref !== "object") continue;
      const id = ref.commandId;
      const start = positions.get(id);
      if (start !== undefined) spans.set(id, Math.max(spans.get(id) ?? 0, i - start + (spans.get(entry.id) ?? 1)));
    }
  }
  return spans;
}

// A pre-upgrade app may have saved a signed receipt without marking
// its property pair. An exact dependency can still protect that edit.
function receiptCandidates(entry: Entry, exactCellBases: boolean) {
  const { command, effect } = entry;
  if (exactCellBases || entry.wire_command || effect.twinProperties || command.type !== "row.setCells") return effect.twinFields;
  return Object.entries(command.payload.values).flatMap(([key, value]) => (possibleRelation(entry, "p:" + key, value) ? ["p:" + key] : []));
}

// Projection refresh can compact the visible receipt. Index only the cells
// we need, and require the exact signed revision on the same row and field.
function twinProofs(entries: Entry[], proofs: Map<string, CommandProof>, exactCellBases: boolean) {
  type FieldReceipts = Map<string, Map<string, string>>;
  const cells = new Map<string, FieldReceipts>();
  for (const entry of entries) {
    const { command } = entry;
    if (command.type !== "row.setCells" || !pending(entry)) continue;
    const candidates = receiptCandidates(entry, exactCellBases);
    if (!candidates?.length) continue;
    const row = command.payload.id;
    const fields: FieldReceipts = cells.get(row) ?? new Map();
    for (const field of candidates) fields.set(field, new Map());
    cells.set(row, fields);
  }
  if (!cells.size) return cells;
  for (const proof of proofs.values()) {
    const fields = cells.get(proof.target_id);
    if (!fields || !proof.row_revisions) continue;
    const revisions: Record<string, string> = JSON.parse(proof.row_revisions);
    for (const [field, ids] of fields) {
      const revision = revisions[field];
      if (revision) ids.set(revision, proof.id);
    }
  }
  return cells;
}

function* replayableOutbox(tx: ReadTransaction, replica: Replica, session: string): Task<Entry[]> {
  const entries = yield* readOutbox(tx);
  const permitted = yield* commandDeadlineChecks(tx, replica, session, entries, true);
  const blocked = new Set(entries.filter((entry) => !permitted(entry.id)).map(({ id }) => id));
  return entries.filter(({ id, command }) => {
    if (command.dependsOn.some((prior) => blocked.has(prior))) blocked.add(id);
    return !blocked.has(id);
  });
}

export async function planBatch(
  replica: Replica,
  context: CommandContext,
  probeRow: (id: string) => Promise<boolean>,
  deferred: Set<string>,
  services: Pick<SyncServices, "now" | "randomBytes"> & Partial<Pick<SyncServices, "transport">>,
  observeTarget: (entry: Entry) => Promise<MobileCommandTarget | undefined>,
  limit = MOBILE_COMMAND_BATCH_MAX,
  personalSupport?: ReturnType<PersonalTransport["support"]>,
  readyTasks?: ReadonlySet<string>,
  replans = 0,
  scheduleCover?: (request: CoverPreparation) => void,
  skipRoute?: (command: JournalCommand) => boolean,
  sendFiles?: (commandId: string) => void,
): Promise<Dispatch[]> {
  const now = (services.now ?? Date.now)();
  const { entries, frames, copies, generationProofs, earlierProofs, unsentFiles } = await replica.readSnapshot(function* (tx) {
    yield* assertEditable(tx);
    return {
      copies: yield* readCopyRights(tx, []),
      // Prerequisites the server confirmed before a restore started this generation.
      earlierProofs: new Set((yield* tx.all<{ id: string }>("SELECT id FROM sync_command_proofs WHERE generation <> ?", [context.generation])).map(({ id }) => id)),
      entries: yield* replayableOutbox(tx, replica, context.session),
      unsentFiles: yield* commandsWithFilesToSend(tx),
      frames: new Map((yield* readFrames(tx)).map((frame) => [frameKey(frame), frame])),
      generationProofs: new Map(
        (yield* tx.all<CommandProof>("SELECT * FROM sync_command_proofs WHERE generation = ? AND expires_at > ?", [context.generation, now])).map((proof) => [
          proof.id,
          proof,
        ]),
      ),
    };
  });
  const proofs = new Map([...generationProofs].filter(([, proof]) => proof.session === context.session));
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const batch: Dispatch[] = [];
  let reorderedIds = 0;
  const selected = new Map<string, Dispatch>();
  const creates = new Map(
    entries.flatMap((entry) =>
      entry.state === "applied" && proofs.has(entry.id) && creation(entry.command) ? [[targetId(entry.command), entry] as const] : [],
    ),
  );
  const rejected = new Map<string, string>();
  const unavailableTargets = new Set<string>();
  const observed = new Map<string, FieldValues>();
  const boundBases = new Map<string, FieldValues>();
  const rowConflicts = new Map<string, MobileCommandTarget>();
  const delivered = new Map<string, MobileCommandTarget>();
  function adopt(id: string, target: MobileCommandTarget) {
    delivered.set(id, target);
    proofs.set(id, {
      id,
      wire_id: id,
      generation: context.generation,
      session: context.session,
      target_id: target.id,
      adopted_bases: JSON.stringify(fieldRevisions(target.fields)),
      row_revisions: null,
    });
  }
  const earlierCovers = new Set<string>();
  const coverAncestors = new Set<string>();
  let unresolvedCoverAncestry = false;
  let coverToPrepare: CoverPreparation | undefined;
  let filesToSend: string | undefined;
  /** Threads with an answer that waits for its files. Those after it wait with it, so that they keep their order. */
  const waitingThreads = new Set<string>();
  const newId = () => uuid7(services.randomBytes(16), now);
  const exactCellDependencies = services.transport?.supportsExactCellDependencies?.() === true;
  const exactCellBases = services.transport?.supportsExactCellBases?.() === true;
  const rowTemplates = services.transport?.supportsRowTemplates?.() === true;
  const atomicRowWires = new Set<string>();
  const waitingForReplay = new Set<string>();
  const spans = twinSpans(entries);
  const twinReceipts = twinProofs(entries, proofs, exactCellBases);
  let preparesFiles = false;
  const newRows: MobileNewRow[] = [];
  const displaced: Entry[] = [];
  // A change of many rows has no base: only the order of sending says what comes first. It waits until whatever was done to one
  // of its rows before has an answer, and what was done to one after it waits for its own.
  const rowEdits = new Map<string, string[]>();
  const manyRowEdits = new Map<string, string[]>();
  const unsettled = (edits: readonly string[] | undefined, but?: string) => !!edits?.some((id) => id !== but && !rejected.has(id) && !delivered.has(id));
  const addEdit = (edits: Map<string, string[]>, row: string, id: string) => void edits.set(row, [...(edits.get(row) ?? []), id]);

  for (const planned of entries) {
    let entry = planned;
    const { placeOn } = entry.effect;
    if (placeOn && pending(entry) && !proofs.has(placeOn) && !(entry.state === "sent" && !entry.receipt && sameContext(entry, context))) {
      const neighbour = byId.get(placeOn);
      if (generationProofs.has(placeOn) || earlierProofs.has(placeOn)) {
        // Made in an earlier session: it needs no waiting for, and the server knows whether it is still there.
        entry = { ...entry, command: { ...entry.command, dependsOn: entry.command.dependsOn.filter((id) => id !== placeOn) } };
      } else if (!neighbour || neighbour.state === "not_sent" || rejected.has(placeOn)) {
        displaced.push(entry);
        const kept = withoutPlace(entry);
        if (!kept) continue;
        entry = kept;
      }
    }
    const { command, id } = entry;
    const notice = isNoticeCommand(command);
    const inbox = isInboxCommand(command) || notice;
    const savedSearch = isSavedSearchCommand(command);
    const supported =
      command.type === "task.check"
        ? personalSupport?.tasks
        : isTaskEdit(command)
          ? personalSupport?.tasks === true && (command.type === "task.setDueDate" ? personalSupport.taskSetDueDate : personalSupport.taskSetAssignees)
          : command.type === "reminder.dismiss"
          ? personalSupport?.reminders
          : command.type === "notification.read"
            ? personalSupport?.notifications
            : notice
              ? command.type === "view.watch"
                ? personalSupport?.watchedViews
                : personalSupport?.notices
              : savedSearch
                ? personalSupport?.savedSearches
                : command.type === "comment.react"
                  ? personalSupport?.commentReactions
                : personalSupport?.comments;
    const retryUnavailable = inbox && supported && entry.state === "not_sent" && entry.reason === "inbox_unavailable";
    const timerLog = command.type === "timer.log";
    if (timerLog && (
      entry.effect.timer?.log?.originUnverified ||
      (command.payload.input.destination !== undefined && personalSupport?.timerLogDestination !== true) ||
      (command.payload.input.destination === undefined && personalSupport?.timerLogDestination === true)
    )) continue;
    const logPrerequisite = entry.effect.timer?.log?.prerequisite;
    const timestamp = commandTime(entry.wire_command?.id ?? (timerLog ? command.id : id));
    const expired = timestamp <= now - MOBILE_COMMAND_RETENTION_MS;
    const checkHeldLog =
      timerLog &&
      entry.state === "not_sent" &&
      entry.reason !== "dependency_failed" &&
      ((!entry.wire_command && !entry.receipt && !!logPrerequisite && entry.generation === context.generation && entry.reason !== "timer_log_expired") ||
        (entry.generation !== context.generation && entry.reason !== "timer_log_generation_changed" && entry.reason !== "delivery_unconfirmed_after_reset"));
    const retryExact = command.type === "row.setCells" && entry.state === "not_sent" && entry.reason === "exact_cell_bases_unavailable";
    if (!pending(entry) && !retryExact && !retryUnavailable && !checkHeldLog) continue;
    if (isManyRowsCommand(command)) {
      for (const row of command.payload.ids) for (const edits of [rowEdits, manyRowEdits]) addEdit(edits, row, id);
    } else if (rowWrites.has(command.type)) {
      const row = targetId(command);
      addEdit(rowEdits, row, id);
      if (unsettled(manyRowEdits.get(row))) continue;
    }
    // Copies and removals affect the whole subtree. A later cover only depends on its own page.
    if (entry.state === "queued" && !entry.wire_command) {
      if (command.type === "page.setCover" && earlierCovers.has(command.payload.id)) continue;
      if ((command.type === "page.duplicate" || command.type === "row.duplicate" || command.type === "page.trash" ||
        command.type === "page.deletePermanently") && (unresolvedCoverAncestry || coverAncestors.has(command.payload.id))) continue;
    }
    if (command.type === "page.setCover" && pending(entry)) {
      earlierCovers.add(command.payload.id);
      let ancestor: string | null = command.payload.id;
      const visited = new Set<string>();
      while (ancestor !== null) {
        if (visited.has(ancestor)) {
          unresolvedCoverAncestry = true;
          break;
        }
        if (coverAncestors.has(ancestor)) break;
        visited.add(ancestor);
        coverAncestors.add(ancestor);
        const page = frames.get("page:" + ancestor);
        if (page?.type !== "page") {
          unresolvedCoverAncestry = true;
          break;
        }
        ancestor = page.parentId;
      }
    }
    if (deferred.has(id) || skipRoute?.(command)) continue;
    const span = spans.get(id);
    if (span && batch.length && (preparesFiles || (span <= limit && batch.length + span > limit))) break;
    if (isLinkCommand(command)) {
      if (batch.length && isPersonalCommand(batch[0]!.command)) break;
      // A server without these commands would refuse the whole batch: they wait for one that has them.
      if (services.transport?.supportsLinkCommands?.() !== true) continue;
      // What it waits for and the server doesn't have yet. The rest has taken effect.
      const waiting = command.dependsOn.filter((dependency) => !proofs.has(dependency) && byId.has(dependency) && byId.get(dependency)!.state !== "applied");
      if (expired) rejected.set(id, "expired");
      else if (waiting.some((dependency) => rejected.has(dependency) || byId.get(dependency)!.state === "not_sent")) rejected.set(id, "dependency_failed");
      else if (waiting.every((dependency) => selected.has(dependency))) {
        // Without a base, and the same again changes nothing: it goes whatever sign-in it was made under.
        const wire = entry.wire_command && sameContext(entry, context) ? entry.wire_command : { ...command, dependsOn: waiting };
        if (batchBytes(context.generation, [...batch.map((next) => next.command), wire]) > maxPayload) break;
        const dispatch = { entry, command: wire };
        batch.push(dispatch);
        selected.set(id, dispatch);
        if (batch.length === limit) break;
      }
      continue;
    }
    if (isManyRowsCommand(command)) {
      const { databaseId, ids } = command.payload;
      const uncertain = entry.state === "sent" && !entry.receipt;
      const waiting = command.dependsOn.filter((dependency) => !proofs.has(dependency) && byId.has(dependency) && byId.get(dependency)!.state !== "applied");
      if (services.transport?.supportsManyRows?.() !== true) rejected.set(id, "many_rows_unavailable");
      else if (expired) rejected.set(id, uncertain ? "delivery_unconfirmed_after_expiry" : "expired");
      else if (waiting.some((dependency) => rejected.has(dependency) || byId.get(dependency)!.state === "not_sent")) rejected.set(id, "dependency_failed");
      else if (!frames.has("page:" + databaseId)) rejected.set(id, "access_changed");
      else {
        // It has a request of its own, after everything earlier about its rows has an answer.
        const ready = !waiting.length && !ids.some((row) => unsettled(rowEdits.get(row), id));
        if (ready && batch.length) break;
        if (ready) {
          // The server has nothing under an id that it found too far in the future. Any other goes as it was made.
          const ahead = entry.receipt?.outcome === "refused" && entry.receipt.reason === "clock_skew" && timestamp > now + MOBILE_COMMAND_FUTURE_MS;
          const wire = ahead ? { ...command, id: newId(), dependsOn: [] } : (entry.wire_command ?? { ...command, dependsOn: [] });
          const dispatch = { entry, command: wire };
          batch.push(dispatch);
          selected.set(id, dispatch);
          break;
        }
      }
      continue;
    }
    // A later tap waits while its earlier wire envelope is still in flight.
    if (isTaskCommand(command) && supported && (entry.effect.task?.after || !sameContext(entry, context) || !readyTasks?.has(id))) continue;
    const commentWrite = isCommentWrite(command);
    const lineageChanged = !sameContext(entry, context);
    if (command.type === "gallery.create") {
      // Isolate this POST from legacy batches and bypass every ID replacement,
      // dependency repair and already_created adoption path.
      const wire = galleryEnvelope(entry);
      if (!wire) rejected.set(id, "invalid_gallery_command");
      else if (lineageChanged) rejected.set(id, "delivery_unconfirmed_after_reset");
      else if (expired) rejected.set(id, "expired");
      else if (wire.payload.blueprintVersion !== GALLERY_BLUEPRINT_VERSION) rejected.set(id, "definition_edited");
      else if (!services.transport?.supportsGallery?.(!!wire.payload.parentId) || !services.transport.checkGalleryAccess) rejected.set(id, "gallery_unavailable");
      else if (!galleryDestination(frames.get("space:" + wire.payload.workspaceId))) rejected.set(id, "no_permission");
      else {
        if (batch.length) break;
        batch.push({ entry, command: wire });
        break;
      }
      continue;
    }
    if (notice) {
      if (batch.length && !isPersonalCommand(batch[0]!.command)) break;
      if (!supported) rejected.set(id, "inbox_unavailable");
      else if (expired) rejected.set(id, "expired");
      else {
        // Without a base, and the same again changes nothing: it goes as it was made, whatever sign-in that was under. Its id
        // tells the server when the person did it.
        const wire = entry.wire_command ?? command;
        if (batchBytes(context.generation, [...batch.map((next) => next.command), wire]) > maxPayload) break;
        const dispatch = { entry, command: wire };
        batch.push(dispatch);
        selected.set(id, dispatch);
        if (batch.length === limit) break;
      }
      continue;
    }
    const rebindComment =
      lineageChanged &&
      entry.generation === context.generation &&
      !entry.wire_command &&
      (command.type === "comment.create" || command.type === "comment.delete");
    if (commentWrite && lineageChanged && !rebindComment) {
      rejected.set(
        id,
        entry.wire_command && !entry.receipt
          ? "delivery_unconfirmed_after_reset"
          : entry.generation !== context.generation
            ? "comment_generation_changed"
            : "comment_session_changed",
      );
      continue;
    }
    // Timer routes take single commands. Settle an earlier refusal before sending its dependent edit.
    const timer = isTimerCommand(command);
    if (timer && batch.length) break;
    // A pull may remove the source or a cached prerequisite before a lost reply is retried.
    // The device server looks up a receipt before checking current page access.
    const sidebar = isSidebarCommand(command);
    const view = isViewCommand(command);
    const presentation = isPresentationCommand(command);
    const pageAction = isPageActionCommand(command);
    const property = isPropertyCommand(command);
    const rowEdit = command.type === "row.setCells";
    if (rowEdit && command.payload.fileUploadId && services.transport?.supportsFileCellUpload?.() !== true) {
      waitingForReplay.add(id);
      continue;
    }
    if (
      (rowPlace(command) && services.transport?.supportsRowPlace?.() === false) ||
      (rowEdit && entry.effect.links && services.transport?.supportsLinkChanges?.() === false)
    ) {
      waitingForReplay.add(id);
      continue;
    }
    const cellDependencies = rowEdit ? Object.values(command.base).flatMap((base) => (typeof base === "string" ? [] : [base.commandId])) : [];
    const previousWire = entry.wire_command;
    const projectedTwinFields = previousWire ? undefined : entry.effect.projectedTwinFields;
    const replayRow = rowEdit && (exactCellDependencies || (previousWire && !needsExactCellDependencies(entry)));
    // Let dependent drafts wait for the receipt instead of failing them
    // permanently during a temporary server downgrade.
    if (rowEdit && command.dependsOn.some((dependency) => waitingForReplay.has(dependency))) {
      waitingForReplay.add(id);
      continue;
    }
    if (retryExact) waitingForReplay.add(id);
    if (retryExact && lineageChanged) {
      rejected.set(id, "edit_base_requires_review");
      continue;
    }
    // Check the envelope before preflight or rebinding. Partial writes and
    // skipped-cell revisions can require exactBases even for scalars.
    if (previousWire?.type === "row.setCells" && previousWire.payload.exactBases && (!exactCellBases || !replayRow)) {
      if (lineageChanged || entry.receipt) rejected.set(id, "edit_base_requires_review");
      else if (!retryExact) {
        waitingForReplay.add(id);
        rejected.set(id, "exact_cell_bases_unavailable");
      }
      continue;
    }
    const uncertain =
      (((sidebar || view || presentation || property || pageAction || replayRow) && !lineageChanged) || (savedSearch && entry.generation === context.generation)) &&
      (entry.state === "sent" || retryExact) &&
      !entry.receipt
        ? entry.wire_command
        : null;
    // A lost reply and a request that never arrived have the same local state.
    // Never change a frozen envelope to add exactBases. A legacy server could
    // apply its signed relation by timestamp before returning any receipt.
    if (
      uncertain?.type === "row.setCells" &&
      !exactCellBases &&
      Object.entries(uncertain.payload.values).some(([key, value]) =>
        possibleRelation(entry, "p:" + key, value) && typeof uncertain.base["p:" + key] === "string",
      )
    ) {
      rejected.set(id, "edit_base_requires_review");
      continue;
    }
    if (property && services.transport?.supportsPropertyCommands?.() !== true) {
      rejected.set(id, uncertain ? "delivery_unconfirmed_after_reset" : "edit_base_requires_review");
      continue;
    }
    if (sidebar && services.transport?.supportsSidebarCommands?.() !== true) {
      rejected.set(id, uncertain ? "sidebar_delivery_unconfirmed" : "sidebar_commands_unavailable");
      continue;
    }
    if (pageAction && services.transport?.supportsPageAction?.(pageActionCapabilities[command.type]) !== true) {
      rejected.set(id, uncertain ? "sidebar_delivery_unconfirmed" : "sidebar_commands_unavailable");
      continue;
    }
    if (view && services.transport?.supportsViewCommands?.() !== true) {
      rejected.set(id, uncertain ? "delivery_unconfirmed_after_reset" : "view_commands_unavailable");
      continue;
    }
    if (pageAction && lineageChanged) {
      rejected.set(id, entry.wire_command && !entry.receipt ? "delivery_unconfirmed_after_reset" : "edit_base_requires_review");
      continue;
    }
    const knownUnapplied =
      entry.state === "queued" || entry.receipt?.outcome === "blocked" || (entry.receipt?.outcome === "refused" && entry.receipt.reason === "clock_skew");
    if (timerLog && entry.generation !== context.generation) {
      rejected.set(
        id,
        entry.wire_command && (!entry.receipt || entry.reason === "timer_log_expired") ? "delivery_unconfirmed_after_reset" : "timer_log_generation_changed",
      );
      continue;
    }
    if (timerLog && logPrerequisite && !generationProofs.has(logPrerequisite)) {
      const prerequisite = byId.get(logPrerequisite);
      if (prerequisite?.state !== "applied") {
        if (!prerequisite && expired && hasTimerLogRun(command)) rejected.set(id, "timer_log_expired");
        else if (!prerequisite || prerequisite.state === "not_sent" || rejected.has(logPrerequisite)) rejected.set(id, "dependency_failed");
        continue;
      }
    }
    if (checkHeldLog || (timerLog && (entry.effect.timer?.log?.candidate || entry.effect.timer?.log?.promptSession !== undefined))) continue;
    if (timerLog && entry.effect.timer?.log?.renewed && personalSupport?.timerLogRenewal !== true) {
      rejected.set(id, "timer_log_expired");
      continue;
    }
    const timerCanRebind = timer && knownUnapplied && entry.generation === context.generation;
    // Unsent favourites have no field base. Duplicate keeps its client-assigned copy ID.
    const sidebarCanRebind =
      entry.generation === context.generation &&
      entry.state === "queued" &&
      !entry.wire_command &&
      Object.keys(command.base).length === 0 &&
      (command.type === "favorite.add" || command.type === "favorite.remove" || command.type === "page.duplicate");
    // A place holds for whoever sends it last, and links are added and removed whatever else is linked: neither has a base
    // that another session could miss, and either can be sent twice.
    const placeCanRebind = withoutBase(entry);
    // The new session cannot use old proof IDs. Applied prerequisites already took effect.
    const accountScopedSearch = savedSearch && entry.generation === context.generation;
    const dependencies =
      uncertain || (accountScopedSearch && lineageChanged)
        ? []
        : lineageChanged && (timerCanRebind || sidebarCanRebind)
          ? command.dependsOn.filter((id) => generationProofs.get(id)?.session !== entry.session)
          : lineageChanged && placeCanRebind
            ? command.dependsOn.filter((id) => proofs.has(id) || !(generationProofs.has(id) || earlierProofs.has(id)))
            : command.dependsOn;
    if (
      dependencies.some((dependency) => {
        const prerequisite = byId.get(dependency);
        return (
          !proofs.has(dependency) &&
          (!prerequisite || prerequisite.state === "not_sent" || rejected.has(dependency) || ((view || presentation || property) && prerequisite.state === "applied"))
        );
      })
    ) {
      const expiredTimerDependency =
        timer &&
        !timerLog &&
        entry.generation === context.generation &&
        dependencies.some((dependency) => {
          const prerequisite = byId.get(dependency);
          const reason = rejected.get(dependency) ?? prerequisite?.reason;
          return prerequisite?.generation === context.generation && (reason === "expired" || reason === "delivery_unconfirmed_after_expiry");
        });
      // A prerequisite confirmed before a restore may still exist. Let the person compare
      // the edit with the live value instead of reporting that its prerequisite failed.
      const confirmedBeforeReset = dependencies.some((dependency) => !proofs.has(dependency) && !byId.has(dependency) && earlierProofs.has(dependency));
      rejected.set(
        id,
        expiredTimerDependency
          ? "expired"
          : confirmedBeforeReset && !timer
            ? knownUnapplied
              ? "edit_base_requires_review"
              : "delivery_unconfirmed_after_reset"
            : "dependency_failed",
      );
      continue;
    }
    if (dependencies.some((dependency) => !proofs.has(dependency) && !selected.has(dependency))) continue;
    // Send a fresh chain together. After a lost reply, replay only the prerequisite
    // so the dependent can check its receipt against the live field.
    if (
      !uncertain &&
      cellDependencies.some((dependency) => {
        if (proofs.has(dependency)) return false;
        const prerequisite = selected.get(dependency)?.entry;
        return prerequisite?.state !== "queued" || prerequisite.wire_command !== null;
      })
    )
      continue;
    const legacyFreshChain = !exactCellDependencies && !uncertain && cellDependencies.some((dependency) => !proofs.has(dependency));
    // File preparation can commit a prefix. Preserve the copy's position
    // and recover the prerequisite before continuing a split chain.
    if (preparesFiles && !uncertain && entry.effect.twinFields) break;
    if (preparesFiles && legacyFreshChain) continue;
    // A legacy signed base can win by timestamp. Check it after earlier
    // reciprocal writes settle when its direct prerequisite already synced.
    const twins = rowEdit ? twinReceipts.get(command.payload.id) : undefined;
    if (
      !uncertain &&
      batch.length &&
      entry.effect.twinFields?.some((field) => {
        const ref = command.base[field];
        if (typeof ref === "object") {
          const proof = proofs.get(ref.commandId);
          return !selected.has(ref.commandId) && !(exactCellDependencies && proof && storedRevision(proof.row_revisions, field));
        }
        // Reissued signed bases can follow verified backlinks within this transaction.
        if (ref) return !(lineageChanged && exactCellBases) && (!exactCellDependencies || !twins?.get(field)?.has(ref));
        return !exactCellDependencies && !!twins?.get(field)?.size;
      })
    )
      break;
    if (!uncertain && command.type === "page.trash" && (await replica.readSnapshot((tx) => hasUnsentTrashDocument(tx, command.payload.id)))) {
      rejected.set(id, "trash_unsent_document");
      continue;
    }

    if (isPersonalCommand(command) && (!supported || (commentWrite && !personalSupport?.commentWrites))) {
      rejected.set(
        id,
        savedSearch
          ? "saved_searches_unavailable"
          : inbox
            ? "inbox_unavailable"
            : isTaskCommand(command)
              ? "tasks_unavailable"
              : entry.state === "sent" && !entry.receipt
                ? "comment_delivery_unconfirmed"
                : "comments_unavailable",
      );
      continue;
    }
    if (
      timer &&
      (personalSupport?.timer === false ||
        (personalSupport?.timerSync === false && usesTimerSync(command)) ||
        (timerLog && personalSupport?.timerTracking !== true))
    ) {
      rejected.set(id, "timer_unavailable");
      continue;
    }

    const safeToRebind =
      accountScopedSearch ||
      (!Object.values(command.base).some((base) => typeof base === "string") &&
        (rebindComment ||
          timerCanRebind ||
          sidebarCanRebind ||
          placeCanRebind ||
          creation(command) ||
          command.type === "view.create" ||
          // An ID can be created once: the server refuses a second delivery without saying what became of the first.
          (command.type === "property.create" && knownUnapplied) ||
          (command.type === "comment.reply" && entry.generation === context.generation) ||
          // Says how the sign should be, whatever became of an earlier delivery.
          command.type === "comment.react" ||
          (knownUnapplied &&
            dependencies.length > 0 &&
            (command.type === "page.rename" || command.type === "page.move" || command.type === "row.setCells" || view || presentation || property))));
    // A server command batch is scoped to one route. Checking first leaves a command of the other route,
    // and the row its access check would read, to the batch that can send it.
    if (batch.length && isPersonalCommand(batch[0]!.command) !== isPersonalCommand(command)) break;
    if (isDiscussionCommand(command)) {
      const pageId = entry.effect.personal?.pageId;
      const frame = pageId ? frames.get("page:" + pageId) : undefined;
      const head = pageId ? await replica.readSnapshot((tx) => readCommentHead(tx, pageId)) : undefined;
      if (!pageId || (frame?.type === "page" && frame.role === "viewer") || head?.unavailable) {
        rejected.set(id, commentWrite && head?.unavailable ? "comment_page_gone" : "access_changed");
        continue;
      }
      // Changing sessions clears the head sequence but keeps the page marker.
      // These two baseless writes are checked against the live grant on the server, and so is one that waited until the item came back.
      if (commentWrite && entry.state === "queued" && !hasCommentHead(head, context) && !((rebindComment || entry.effect.personal?.source) && head)) {
        rejected.set(id, "comment_not_cached");
        continue;
      }
      if ("files" in command.payload && command.payload.files && !personalSupport?.commentFileWrites) {
        // This server would store it without them.
        rejected.set(id, "comments_unavailable");
        continue;
      }
      const retryAt = unsentFiles.get(id);
      if (retryAt !== undefined || (command.type === "comment.reply" && waitingThreads.has(command.payload.id))) {
        if (retryAt !== undefined && retryAt <= now) filesToSend ??= id;
        if (command.type === "comment.reply") waitingThreads.add(command.payload.id);
        continue;
      }
    } else if ((!uncertain || (rowEdit && services.transport?.clientPolicy)) && !(await canReplay(entry, frames, creates, selected, probeRow, copies))) {
      rejected.set(id, "access_changed");
      continue;
    }

    // S14 keeps account-scoped receipts for these writes. A root command with a
    // lost reply can recover it under a new session using the original bytes.
    const recoverTimer =
      entry.generation === context.generation &&
      entry.session !== context.session &&
      entry.state === "sent" &&
      !entry.receipt &&
      dependencies.length === 0 &&
      timer &&
      usesTimerSync(command)
        ? entry.wire_command
        : null;
    let sentAlready: Record<string, string> | undefined;
    let rebased = dependencies.length !== command.dependsOn.length ? { ...entry, command: { ...command, dependsOn: dependencies }, wire_command: null } : entry;
    if (entry.effect.personal?.replyId) continue; // The prerequisite receipt replaces the provisional ID in this queued command.
    if (command.type === "comment.edit" && entry.effect.personal?.awaitBody !== undefined) {
      // Creation and reply receipts describe the thread. Their command IDs are
      // dependencies, but cannot supply an edit's body base.
      if (dependencies.some((dependency) => !proofs.has(dependency))) continue;
      let base = entry.wire_command?.base.body;
      if (!base) {
        const target = await observeTarget(entry);
        const body = target?.fields.body;
        if (!body) {
          rejected.set(id, "target_deleted");
          continue;
        }
        if (body.value !== entry.effect.personal.awaitBody) {
          observed.set(id, { body: body.value });
          rejected.set(id, "conflicted");
          continue;
        }
        base = body.revision;
        boundBases.set(id, { body: body.value });
      }
      rebased = { ...entry, command: { ...command, base: { body: base } } };
    }
    if (
      lineageChanged &&
      timerCanRebind &&
      command.type === "timer.prefs.set" &&
      (typeof command.base.prefs === "string" || (command.base.prefs && !dependencies.includes(command.base.prefs.commandId)))
    ) {
      const observedPrefs = (await observeTarget(entry))?.fields.prefs;
      const base = entry.effect.timer?.prefsBase;
      const signed = typeof command.base.prefs === "string" && observedPrefs && revisionBody(command.base.prefs) === revisionBody(observedPrefs.revision);
      if (!observedPrefs || (!signed && (!base || !patchesUnchanged(command.payload.input, base, mobileTimerPreferences.parse(observedPrefs.value))))) {
        rejected.set(id, "edit_base_requires_review");
        continue;
      }
      rebased = { ...entry, command: { ...command, dependsOn: dependencies, base: { prefs: observedPrefs.revision } }, wire_command: null };
    } else if (lineageChanged && !safeToRebind && !recoverTimer) {
      const comparison = compareBased(entry, {});
      // A column's cells and the order are checked too, not only the values a person compares. An earlier edit of the
      // same column that goes out again first proves its own part.
      const fields = property ? Object.keys(command.base).filter((field) => typeof command.base[field] === "string") : Object.keys(comparison);
      let target: MobileCommandTarget | undefined;
      try {
        if (fields.length && (!isPersonalCommand(command) || entry.generation === context.generation)) target = await observeTarget(entry);
      } catch (error) {
        if (!(view && error instanceof ConnectionError && error.code === "locked")) throw error;
        rejected.set(id, "locked");
        continue;
      }
      const values = fieldValues(target);
      if (target) observed.set(id, values);
      const newSession = entry.generation === context.generation && entry.session !== context.session;
      const earlierBacklink = newSession && target && hasEarlierBacklink(entries, entry, target, rejected);
      if (newSession && target && !earlierBacklink && !(property && dependencies.length) && matchesIntent(compareBased(entry, values), [...frames.values()])) {
        if (!rowPlace(command) && !entry.effect.links) {
          adopt(id, target);
          continue;
        }
        // The cells are there already. Only the place, and the links to add and remove, are still to be sent.
        sentAlready = fieldRevisions(Object.fromEntries(fields.flatMap((field) => (target.fields[field] ? [[field, target.fields[field]]] : []))));
      }
      const previous = entry.wire_command ?? command;
      if (
        !sentAlready && (!newSession ||
        !target ||
        !fields.every((field) => {
          const before = previous.base[field];
          const live = target.fields[field];
          if (!live) return false;
          // A first, projected edit may need to follow a pending inverse write.
          // Bind only on the original row and value, then let the server verify
          // the entire edit against that revision and the intervening backlink.
          if (!before && earlierBacklink && exactCellBases && knownUnapplied && !entry.wire_command) {
            return Number(live.revision.split(".")[1]) === entry.effect.rowBase?.createdAt &&
              Object.hasOwn(entry.base_values, field) && stillAsSeen(entry.base_values[field], live);
          }
          if (typeof before !== "string") return false;
          // The signed body includes the field clock, target birth stamp and value hash.
          // Match it exactly when the original delivery was uncertain.
          return (
            revisionBody(before) === revisionBody(live.revision) ||
            (knownUnapplied &&
              field !== "cells" &&
              !entry.effect.skippedBaseFields?.includes(field) &&
              (!rowEdit || !mayBeTwin(entry.effect, field) || projectedTwinFields?.includes(field)) &&
              before.split(".")[1] === live.revision.split(".")[1] &&
              Object.hasOwn(entry.base_values, field) &&
              stillAsSeen(entry.base_values[field], live))
          );
        }))
      ) {
        rejected.set(id, knownUnapplied ? "edit_base_requires_review" : "delivery_unconfirmed_after_reset");
        continue;
      }
      rebased = {
        ...entry,
        command: {
          ...command,
          base: {
            ...command.base,
            ...Object.fromEntries(fields.map((field) => [field, target!.fields[field]!.revision])),
          },
        },
        wire_command: null,
      };
      if (sentAlready && command.type === "row.setCells") {
        const links = Object.fromEntries(Object.entries(command.payload.values).filter(([key]) => entry.effect.links?.["p:" + key]));
        rebased.command = { ...command, payload: { ...command.payload, values: links }, base: {}, dependsOn: dependencies };
      }
    }
    let adoptedRowBases = rowEdit && !lineageChanged && previousWire ? entry.effect.adoptedRowBases : sentAlready;
    if (!lineageChanged && !uncertain && rowEdit) {
      const rowBase = entry.effect.rowBase;
      const base = { ...command.base };
      const rowDependencies = new Set(command.dependsOn);
      const intent = Object.fromEntries(Object.entries(compareBased(entry, {})).map(([field, edited]) => [field, edited.intent]));
      // An earlier write in this batch has no receipt yet, but cells it
      // skipped already have signed bases. Check those like any other edit.
      const observedBase = (field: string) => {
        const reference = base[field];
        if (typeof reference !== "object") return reference;
        const prior = selected.get(reference.commandId);
        return prior?.adoptedRowBases && targetId(prior.command) === command.payload.id ? (prior.adoptedRowBases[field] ?? reference) : reference;
      };
      const fields = Object.keys(intent).filter((field) => {
        if (adoptedRowBases?.[field]) return false;
        const reference = observedBase(field);
        return reference === undefined ? !!rowBase : typeof reference === "string" || proofs.has(reference.commandId);
      });
      if (fields.length) {
        const target = await observeTarget(entry);
        if (!target) {
          rejected.set(id, "access_changed");
          unavailableTargets.add(id);
          continue;
        }
        // Only a projection hint may be replaced on equal values. A direct
        // receipt still guards against a later add and removal of the same link.
        for (const field of projectedTwinFields ?? []) {
          const value = target.fields[field];
          if (
            typeof base[field] === "string" &&
            value &&
            Number(value.revision.split(".")[1]) === rowBase?.createdAt &&
            Object.hasOwn(entry.base_values, field) &&
            stillAsSeen(entry.base_values[field], value)
          )
            delete base[field];
        }
        // A linked row that went to the trash changes the signature and not the cell. Its clock moves with every write.
        for (const field of fields) {
          const [seen, value] = [base[field], target.fields[field]];
          const written = (revision: string) => revision.split(".", 2).join(".");
          if (
            typeof seen === "string" &&
            value?.trashed?.length &&
            written(seen) === written(value.revision) &&
            stillAsSeen(entry.base_values[field], value)
          )
            base[field] = value.revision;
        }
        let missingLegacyProof = false;
        const canNarrow = exactCellBases && entry.effect.twinProperties !== undefined;
        const matching: MobileCommandTarget["fields"] = {};
        const lost = fields.filter((field) => {
          const value = target.fields[field];
          if (!value) return true;
          const reference = observedBase(field);
          const birth = Number(value.revision.split(".")[1]);
          let unchanged: boolean;
          if (!reference) {
            // A projection carries a value and row identity. The field clock
            // can be ahead of the server timestamp in the frame.
            if ((rowBase!.createdAt !== undefined && birth !== rowBase!.createdAt) || !Object.hasOwn(entry.base_values, field)) return true;
            unchanged = stillAsSeen(entry.base_values[field], value) || !!rowBase!.over?.[field]?.some((before) => stillAsSeen(before, value));
          } else {
            let revision: string | undefined;
            if (typeof reference === "string") revision = reference;
            else {
              const proof = proofs.get(reference.commandId)!;
              // A migrated replica may have compacted the receipt before keeping its revisions.
              // The server can still compare its stored receipt when sending the reference.
              if (!proof.row_revisions && !proof.adopted_bases) {
                missingLegacyProof ||= !exactCellDependencies;
                return false;
              }
              revision = storedRevision(proof.row_revisions, field) ?? storedRevision(proof.adopted_bases, field);
              if (proof.target_id !== target.id) return true;
            }
            if (birth !== Number(revision?.split(".")[1])) return true;
            unchanged = revision === value.revision;
          }
          // Only a first attempt can change shape. A retry is bound to the
          // original values and the observations saved with its wire command.
          if (!previousWire && equalValue(intent[field], value.value)) {
            const constraint = backlinkConstraint(entries, rejected, entry, target, field);
            if (constraint === "earlier") return !unchanged;
            // Older drafts and servers retain the whole-draft check. A
            // changed base still conflicts unless every cell matches.
            if (!canNarrow) {
              if (!exactCellBases && unchanged && constraint === "receipt") return false;
              matching[field] = value;
              return !unchanged;
            }
            if (unchanged && (typeof reference === "object" || constraint === "receipt")) return false;
            matching[field] = value;
            return false;
          }
          return !unchanged;
        });
        const matched = Object.keys(matching);
        const matchingRelation = !exactCellBases && matched.some((field) => possibleRelation(entry, field, intent[field]));
        // With a place or links to add and remove, the cells that match are left out and the rest goes on its own.
        if (matched.length === Object.keys(command.payload.values).length && !(canNarrow && rowPlace(command)) && (canNarrow || lost.length || matchingRelation)) {
          if (dependencies.some((dependency) => !proofs.has(dependency))) continue;
          adopt(id, { ...target, fields: matching });
          continue;
        }
        // A signed base can name its original receipt. For a projection,
        // bind only after the row identity and original value matched above.
        if (exactCellDependencies && twins) {
          for (const field of receiptCandidates(entry, exactCellBases) ?? []) {
            const ref = base[field];
            if (typeof ref === "object" || adoptedRowBases?.[field] || (matching[field] && canNarrow)) continue;
            const revision = ref ?? (!lost.includes(field) && target.fields[field]?.revision);
            const prior = revision && twins.get(field)?.get(revision);
            if (!prior) continue;
            base[field] = { commandId: prior };
            rowDependencies.add(prior);
          }
          if (rowDependencies.size > MOBILE_COMMAND_BATCH_MAX) {
            rejected.set(id, "edit_base_requires_review");
            continue;
          }
        }
        // Only the server can prove which reciprocal writes advanced this
        // revision. Keep the original reference for its exact comparison.
        const checkTwins =
          exactCellDependencies &&
          lost.every((field) => {
            const ref = base[field];
            if (!target.fields[field] || typeof ref !== "object" || !entry.effect.twinFields?.includes(field)) return false;
            const proof = proofs.get(ref.commandId);
            return proof?.target_id === command.payload.id && !!storedRevision(proof.row_revisions, field);
          });
        if (lost.length && !checkTwins) {
          rowConflicts.set(id, {
            ...target,
            fields: Object.fromEntries(lost.flatMap((field) => (target.fields[field] ? [[field, target.fields[field]]] : []))),
          });
          rejected.set(id, "conflicted");
          continue;
        }
        if (missingLegacyProof) {
          observed.set(id, fieldValues(target));
          rejected.set(id, "edit_base_requires_review");
          continue;
        }
        if (canNarrow && matched.length) adoptedRowBases = fieldRevisions(matching);
        for (const field of fields) {
          const reference = base[field];
          const legacyReceipt = !exactCellDependencies && typeof reference === "object" && proofs.get(reference.commandId);
          if (!reference || (legacyReceipt && !storedRevision(legacyReceipt.adopted_bases, field))) {
            base[field] = target.fields[field]!.revision;
          }
        }
      }
      const values = { ...command.payload.values };
      for (const field of Object.keys(adoptedRowBases ?? {})) {
        delete base[field];
        delete values[field.slice(2)];
      }
      rebased = { ...entry, command: { ...command, payload: { ...command.payload, values }, base, dependsOn: [...rowDependencies] } };
    }
    if ((view || presentation) && !uncertain && Object.keys(editedValues(command, entry.base_values)).some((field) => !Object.hasOwn(rebased.command.base, field))) {
      rejected.set(id, "edit_base_requires_review");
      continue;
    }
    if (expired) {
      rejected.set(id, timerLog && hasTimerLogRun(command) ? "timer_log_expired" : entry.state === "sent" ? "delivery_unconfirmed_after_expiry" : "expired");
      continue;
    }

    const savedSearchReplay = accountScopedSearch && lineageChanged ? (entry.wire_command ?? command) : undefined;
    const resolved =
      uncertain ?? savedSearchReplay ?? recoverTimer ?? resolveCommand(rebased, context, selected, proofs, newId, now, exactCellBases, adoptedRowBases);
    let wire = resolved && !savedSearchReplay && rebased !== entry && lineageChanged ? withCommandId(resolved, newId()) : resolved;
    if (wire?.type === "page.setCover" && entry.effect.coverDraft && !uncertain) {
      // Let the server settle a preceding cover before reserving another attachment.
      if (dependencies.some((dependency) => !proofs.has(dependency))) continue;
      try {
        const draft = await readCoverDraft(replica, id);
        if (!draft) {
          rejected.set(id, "cover_local_missing");
          continue;
        }
        if (draft.retry_at > now) continue;
        if (!draft.prepared) {
          coverToPrepare ??= { id, pageId: wire.payload.id, draft: entry.effect.coverDraft };
          continue;
        }
        const prepared = readPreparedCover(draft.prepared);
        wire = { ...wire, payload: { ...wire.payload, cover: prepared.cover, coverCredit: prepared.credit } };
      } catch (error) {
        if (coverRetryDelay(error) !== undefined) coverToPrepare ??= { id, pageId: wire.payload.id, draft: entry.effect.coverDraft, readFailure: error };
        else rejected.set(id, "cover_local_missing");
        continue;
      }
    }
    if (!wire || (wire.type === "row.setCells" && wire.payload.exactBases && !exactCellBases)) {
      rejected.set(id, "edit_base_requires_review");
      continue;
    }
    if (batchBytes(context.generation, [wire]) > maxPayload) {
      rejected.set(id, "content_too_large");
      continue;
    }
    const newRow = rowTemplates && wire.type === "row.create" ? roomForRow(entries.map((next) => next.command), wire.payload.id) : undefined;
    const rows = newRow ? [...newRows, newRow] : newRows;
    if (batch.length && batchBytes(context.generation, [...batch.map((next) => next.command), wire], rows) > maxPayload) break;
    const orderSize = wire.type === "favorites.reorder" ? wire.payload.pageIds.length : wire.type === "spaces.reorder" ? wire.payload.workspaceIds.length : 0;
    if (reorderedIds + orderSize > MOBILE_COMMAND_REORDER_IDS_MAX) break;
    reorderedIds += orderSize;
    const dispatch = { entry, command: wire, adoptedRowBases };
    batch.push(dispatch);
    if (newRow) newRows.push(newRow);
    // A server that makes new rows blank has no files to copy for them.
    preparesFiles ||= (wire.type !== "row.create" || rowTemplates) && MOBILE_COMMAND_FILE_PREPARATION.some((type) => type === wire.type);
    selected.set(id, dispatch);
    if (legacyFreshChain) atomicRowWires.add(id);
    if (creation(command)) creates.set(targetId(command), entry);
    if (timer || batch.length === limit) break;
  }

  const cancelled = new Set<string>();
  const planned = await replica.write(function* (tx) {
    yield* assertEditable(tx);
    // Planning can await network and SQLite reads. A fold that wins this
    // transaction must invalidate the entire stale plan, including its dependents.
    const plannedIds = [...new Set([...rejected.keys(), ...batch.map(({ entry }) => entry.id), ...displaced.map(({ id }) => id)])];
    if (coverToPrepare) plannedIds.push(coverToPrepare.id);
    const permitted = yield* commandDeadlineChecks(tx, replica, context.session, plannedIds.map((id) => byId.get(id)!), true);
    for (const id of plannedIds) {
      if (!permitted(id) || !(yield* tx.all(`SELECT 1 FROM sync_outbox WHERE id = ? AND ${visibleCommand}`, [id])).length) return false;
    }
    for (const id of plannedIds) {
      const entry = byId.get(id)!;
      if (
        entry.reason !== "exact_cell_bases_unavailable" &&
        !isDiscussionCommand(entry.command) &&
        !isPageActionCommand(entry.command) &&
        !isTaskCommand(entry.command) &&
        entry.command.type !== "timer.log"
      )
        continue;
      const [current] = yield* tx.all(
        `SELECT 1 FROM sync_outbox WHERE id = ? AND state = ? AND json(command) = json(?) AND json(effect) = json(?)
          AND json(base_values) = json(?)`,
        [id, entry.state, JSON.stringify(entry.command), JSON.stringify(entry.effect), JSON.stringify(entry.base_values)],
      );
      if (!current) return false;
      const pageId = entry.effect.personal?.pageId;
      if (isDiscussionCommand(entry.command) && !rejected.has(id) && pageId && (yield* readCommentHead(tx, pageId))?.unavailable) return false;
    }
    yield* tx.run({ table: "sync_command_proofs" }, "DELETE FROM sync_command_proofs WHERE expires_at <= ?", [now]);
    for (const entry of displaced) yield* dropPlace(tx, outboxChange(entry.command), entry);
    for (const [id, target] of delivered) {
      const proof = proofs.get(id)!;
      const command = byId.get(id)!.command;
      yield* tx.run(
        { table: "sync_command_proofs" },
        "INSERT OR REPLACE INTO sync_command_proofs (id, wire_id, generation, session, target_id, scope_id, adopted_bases, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          id,
          proof.wire_id,
          proof.generation,
          proof.session,
          proof.target_id,
          "databaseId" in command.payload && typeof command.payload.databaseId === "string" ? command.payload.databaseId : null,
          proof.adopted_bases,
          now + MOBILE_COMMAND_RETENTION_MS,
        ],
      );
      if (command.type === "row.setCells" && sameContext(byId.get(id)!, context)) {
        // Keep the observed cells visible until the database projection catches up.
        yield* tx.run(outboxChange(command),
          "UPDATE sync_outbox SET state = 'applied', reason = NULL, receipt_visible = 1, receipt = ? WHERE id = ? AND state IN ('queued', 'sent')",
          [JSON.stringify({ id, outcome: "applied", target }), id],
        );
      } else {
        yield* tx.run(outboxChange(command), "DELETE FROM sync_outbox WHERE id = ? AND state IN ('queued', 'sent')", [id]);
      }
    }
    for (const [id, reason] of rejected) {
      const entry = byId.get(id)!;
      if (forgetsPlace(entry.command, reason)) {
        yield* dropPlace(tx, outboxChange(entry.command), entry);
        continue;
      }
      if (reason === "timer_log_generation_changed" || reason === "delivery_unconfirmed_after_reset") {
        if (entry.command.type === "timer.log" && entry.effect.timer?.log?.promptSession !== undefined) {
          yield* tx.run(change, "UPDATE sync_outbox SET effect = json_remove(effect, '$.timer.log.promptSession') WHERE id = ?", [id]);
        }
      }
      if (reason === "access_changed" || reason === "comment_page_gone") {
        yield* tx.run(change, "UPDATE sync_outbox SET receipt = NULL, base_values = '{}', review_values = '{}' WHERE id = ?", [id]);
        const pageId = entry.effect.personal?.pageId;
        if (unavailableTargets.has(id) || (reason === "comment_page_gone" && pageId && !frames.has("page:" + pageId))) {
          yield* holdEdit(tx, "command", id);
        }
      }
      if (entry.command.type === "timer.log" && reason === "dependency_failed") {
        const [held] = yield* tx.all("SELECT 1 FROM sync_outbox WHERE id = ? AND reason = 'timer_log_expired'", [id]);
        if (held) continue;
      }
      if (observed.has(id)) yield* tx.run(change, "UPDATE sync_outbox SET review_values = ? WHERE id = ?", [JSON.stringify(observed.get(id)), id]);
      yield* report(tx, id, reason, byId.get(id)!.command);
      const conflict = rowConflicts.get(id);
      if (conflict)
        yield* tx.run(outboxChange(byId.get(id)!.command), "UPDATE sync_outbox SET receipt = ?, receipt_visible = 1 WHERE id = ?", [
          JSON.stringify({ id, outcome: "conflicted", current: conflict }),
          id,
        ]);
      const { command } = byId.get(id)!;
      if (command.type === "timer.log" && reason === "dependency_failed" && !byId.get(id)!.wire_command) yield* releaseTimerRun(tx, id);
      if (isTimerCommand(command)) {
        yield* receiveTimerOutcome(
          tx,
          id,
          now,
          undefined,
          usesTimerSync(command),
          undefined,
          reason === "expired" || reason === "delivery_unconfirmed_after_expiry",
        );
      }
    }
    for (const dispatch of batch) {
      const { entry, command, adoptedRowBases } = dispatch;
      const replaced = command.id !== (entry.wire_command?.id ?? entry.id);
      const result = yield* tx.run(
        change,
        "UPDATE sync_outbox SET state = 'sent', generation = ?, session = ?, wire_command = ?, reason = ?, receipt = ?, base_values = ? WHERE id = ? AND state = ?",
        [
          context.generation,
          context.session,
          JSON.stringify(command),
          replaced || entry.reason === "inbox_unavailable" || entry.reason === "exact_cell_bases_unavailable" || entry.reason === deleteDispatchUnsent ? null : entry.reason,
          replaced || !entry.receipt ? null : JSON.stringify(entry.receipt),
          JSON.stringify(boundBases.get(entry.id) ?? entry.base_values),
          entry.id,
          entry.state,
        ],
      );
      if (!result.changes) {
        cancelled.add(entry.id);
        continue;
      }
      if (rowTemplates && command.type === "row.create") dispatch.newRow = yield* writtenOnRow(tx, command.payload.id);
      if (adoptedRowBases !== entry.effect.adoptedRowBases) yield* saveAdoptedRowBases(tx, entry.id, adoptedRowBases);
      if (atomicRowWires.has(entry.id)) {
        yield* tx.run(change, "UPDATE sync_outbox SET effect = json_set(effect, '$.atomicRowWire', ?) WHERE id = ?", [command.id, entry.id]);
      }
    }
    return true;
  });
  if (!planned) {
    if (replans === 3) throw new Error("A queued action changed while preparing commands.");
    return planBatch(replica, context, probeRow, deferred, services, observeTarget, limit, personalSupport, readyTasks, replans + 1, scheduleCover, skipRoute, sendFiles);
  }
  if (coverToPrepare) scheduleCover?.(coverToPrepare);
  if (filesToSend) sendFiles?.(filesToSend);
  return batch.filter(({ entry }) => !cancelled.has(entry.id));
}

/** What goes with the commands of a batch about its new rows. Without it, in a request that has no room left, they start blank. */
export function newRowsOf(incarnation: string, batch: Dispatch[]): { newRows?: MobileNewRow[] } {
  const newRows = batch.flatMap(({ newRow }) => newRow ?? []);
  return newRows.length && batchBytes(incarnation, batch.map(({ command }) => command), newRows) <= maxPayload ? { newRows } : {};
}

function adoptedCreate(dispatch: Dispatch, outcome: MobileCommandOutcome) {
  return (creation(dispatch.command) || dispatch.command.type === "view.create" || dispatch.command.type === "property.create") &&
    outcome.outcome === "refused" &&
    outcome.reason === "already_created" &&
    outcome.current.id === targetId(dispatch.command)
    ? outcome.current
    : undefined;
}

export async function acknowledge(
  replica: Replica,
  batch: Dispatch[],
  context: CommandContext,
  response: CommandResults,
  deferred: Set<string>,
  now: number,
  newId?: () => string,
): Promise<void> {
  const single = batch[0];
  const result = response.outcomes[0];
  if (
    single?.command.type === "gallery.create" &&
    (response.incarnation !== context.generation ||
      response.outcomes.length !== 1 ||
      result?.id !== single.command.id ||
      (result.outcome === "applied" && (result.target.id !== single.command.payload.id || Object.keys(result.target.fields).length)))
  ) {
    await reportContentFailure(replica, single, "gallery_invalid_receipt", now);
    return;
  }
  if (
    response.incarnation !== context.generation ||
    response.outcomes.length !== batch.length ||
    response.outcomes.some((outcome, i) => outcome.id !== batch[i]!.command.id)
  )
    throw new ConnectionError("malformed");

  await replica.write(function* (tx) {
    const holds = new Map<string, "retry" | "adopted">();
    for (const [index, outcome] of response.outcomes.entries()) {
      const dispatch = batch[index]!;
      const { id } = dispatch.entry;
      const adopted = adoptedCreate(dispatch, outcome);
      if (adopted) holds.set(outcome.id, "adopted");
      // Only a fresh, matching refusal can release a future gallery UUID for
      // explicit review. An earlier refusal may precede a lost applied reply.
      const reviewClock = dispatch.command.type === "gallery.create" && commandTime(outcome.id) > now + MOBILE_COMMAND_FUTURE_MS;
      let hold =
        (outcome.outcome === "refused" && outcome.reason === "clock_skew" && !reviewClock) ||
        (outcome.outcome === "blocked" && outcome.reason === "dependency_missing")
          ? ("retry" as const)
          : undefined;
      if (outcome.outcome === "blocked" && outcome.reason === "dependency_failed") {
        const [outsideBatch] = yield* tx.all(
          `SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent') AND coalesce(json_extract(wire_command, '$.id'), id) = ?
             AND coalesce(json_extract(wire_command, '$.id'), id) NOT IN (SELECT value FROM json_each(?))`,
          [outcome.dependencyId, JSON.stringify(batch.map(({ command }) => command.id))],
        );
        const prerequisite = holds.get(outcome.dependencyId);
        hold = prerequisite === "retry" || outsideBatch ? "retry" : undefined;
        if (prerequisite === "adopted") {
          holds.set(outcome.id, "adopted");
          yield* tx.run(change, "UPDATE sync_outbox SET reason = ?, receipt = ? WHERE id = ?", [outcome.reason, JSON.stringify(outcome), id]);
          continue;
        }
      }
      const { entry } = dispatch;
      const reasonGiven = "reason" in outcome ? outcome.reason : null;
      if (!hold && rowPlace(entry.command)) {
        // The row beside it was moved to the trash, or never made. The cells go out again without the place, and whatever
        // was refused only because it follows them goes with them.
        const neighbourFailed = outcome.outcome === "blocked" && reasonGiven === "dependency_failed" && !!entry.effect.placeOn &&
          batch.some((prior) => prior.entry.id === entry.effect.placeOn && prior.command.id === outcome.dependencyId);
        if (forgetsPlace(entry.command, reasonGiven) || neighbourFailed || (outcome.outcome === "refused" && reasonGiven === "unknown_place")) {
          holds.set(outcome.id, "adopted");
          yield* dropPlace(tx, outboxChange(entry.command), entry, true);
          continue;
        }
      }
      const follower = hold ? undefined : refusedFollower(entry, outcome);
      if (follower) {
        holds.set(outcome.id, "adopted");
        yield* dropFollower(tx, outboxChange(entry.command), entry, follower);
        continue;
      }
      if (outcome.outcome === "refused" && outcome.reason === "comment_file_missing" && newId && (yield* sendFilesAgain(tx, id, newId))) {
        holds.set(outcome.id, "adopted");
        yield* tx.run(
          change,
          `UPDATE sync_outbox SET effect = json_set(effect, '$.sentAnew', json('true')), state = 'queued', wire_command = NULL, reason = NULL, receipt = NULL,
             receipt_visible = 0 WHERE id = ? AND state = 'sent'`,
          [id],
        );
        continue;
      }
      const regrouped = outcome.outcome === "conflicted" ? withoutGoneGroups(entry, outcome.current) : undefined;
      if (regrouped) {
        holds.set(outcome.id, "adopted");
        yield* tx.run(
          outboxChange(entry.command),
          `UPDATE sync_outbox SET command = ?, effect = ?, base_values = ?, state = 'queued', wire_command = NULL, reason = NULL, receipt = NULL, receipt_visible = 0
           WHERE id = ? AND state = 'sent'`,
          [JSON.stringify(regrouped.command), JSON.stringify(regrouped.effect), JSON.stringify(regrouped.base_values), id],
        );
        continue;
      }
      if (hold) {
        holds.set(outcome.id, hold);
        yield* tx.run(change, "UPDATE sync_outbox SET reason = ?, receipt = ? WHERE id = ?", [
          "reason" in outcome ? outcome.reason : null,
          JSON.stringify(outcome),
          id,
        ]);
        deferred.add(id);
        continue;
      }

      if (outcome.outcome === "conflicted" && isTimerCommand(dispatch.command)) {
        const decision = yield* reviewTimerConflict(tx, id, dispatch.command, dispatch.entry.effect.timer, outcome);
        if (decision === "satisfied") {
          if (dispatch.entry.effect.timer?.trackedState) {
            yield* confirmTimerLogPrerequisite(tx, id, context.generation);
            yield* tx.run(
              { table: "sync_command_proofs" },
              "INSERT OR REPLACE INTO sync_command_proofs (id, wire_id, generation, session, target_id, scope_id, adopted_bases, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              [id, outcome.id, context.generation, context.session, outcome.current.id, null, null, commandTime(outcome.id) + MOBILE_COMMAND_RETENTION_MS],
            );
          }
          yield* tx.run(change, "DELETE FROM sync_outbox WHERE id = ?", [id]);
          continue;
        }
        if (decision && newId) {
          const command = { ...dispatch.entry.command, id: newId(), base: { prefs: decision.revision } };
          const effect = { ...dispatch.entry.effect, timer: { prefsBase: decision.prefs } };
          yield* tx.run(
            change,
            "UPDATE sync_outbox SET command = ?, effect = ?, state = 'queued', wire_command = NULL, reason = NULL, receipt = NULL, receipt_visible = 0 WHERE id = ? AND state = 'sent'",
            [JSON.stringify(command), JSON.stringify(effect), id],
          );
          continue;
        }
      }
      if (isLinkCommand(dispatch.command)) {
        const { type, payload } = dispatch.command;
        if (outcome.outcome === "applied") {
          yield* receiveLinkChange(tx, { type, payload, link: dispatch.entry.effect.link });
          yield* tx.run(change, "DELETE FROM sync_outbox WHERE id = ?", [id]);
        } else {
          const refusal = "reason" in outcome ? outcome.reason : "conflicted";
          if (refusal === "no_permission") yield* forgetPageLinks(tx, payload.id);
          // Nothing of the other page stays with what wasn't accepted.
          yield* tx.run(change, "UPDATE sync_outbox SET effect = json_remove(effect, '$.link'), receipt = ? WHERE id = ?", [JSON.stringify(outcome), id]);
          yield* report(tx, id, refusal, dispatch.command);
        }
        continue;
      }
      if (isManyRowsCommand(dispatch.command) && outcome.outcome === "applied") {
        const left = leftRows(outcome.rows);
        yield* tx.run(
          outboxChange(dispatch.command),
          "UPDATE sync_outbox SET state = ?, reason = ?, receipt = ?, receipt_visible = 1, effect = CASE WHEN ? IS NULL THEN effect ELSE json_set(effect, '$.leftRows', json(?)) END WHERE id = ?",
          [left ? "not_sent" : "applied", left ? "rows_refused" : null, JSON.stringify(outcome), left ? 1 : null, left ? JSON.stringify(left) : null, id],
        );
        continue;
      }
      if (isWatchCommand(dispatch.command)) {
        // Whether somebody watches comes with no list. What was kept of it here changes with the answer.
        const { type, payload } = dispatch.command;
        if (outcome.outcome === "applied") {
          const now = outcome.target.fields.watching?.value;
          const watching = typeof now === "boolean" ? now : payload.watching;
          if (type === "page.watch") yield* receiveWatching(tx, payload.id, watching);
          else yield* receiveViewWatching(tx, payload.id, { databaseId: payload.databaseId, watching });
          yield* tx.run(change, "DELETE FROM sync_outbox WHERE id = ?", [id]);
        } else {
          const refusal = "reason" in outcome ? outcome.reason : "conflicted";
          if (refusal === "no_permission") yield* type === "page.watch" ? forgetWatching(tx, payload.id) : receiveViewWatching(tx, payload.id, { databaseId: payload.databaseId, watching: false });
          yield* report(tx, id, refusal, dispatch.command);
        }
        continue;
      }
      const alreadyDeleted = dispatch.command.type === "page.deletePermanently" && outcome.outcome === "refused" && outcome.reason === "target_deleted";
      const applied = outcome.outcome === "applied" || Boolean(adopted) || alreadyDeleted;
      const expired = outcome.outcome === "refused" && outcome.reason === "expired";
      const alreadySaved = dispatch.command.type === "timer.log" && dispatch.entry.effect.timer?.log?.reviewEdited &&
        outcome.outcome === "applied" && mobileTimerLogReuseFieldsSchema.safeParse(outcome.target.fields).success;
      const storageLimited = dispatch.command.type === "row.setCells" && dispatch.command.payload.fileUploadId &&
        outcome.outcome === "refused" && outcome.reason === "validation" && response.storageLimitedCommandIds?.has(outcome.id);
      // Mostly a comment that was deleted meanwhile, and nothing of what was written on the page: said, but not locked away like
      // an edit of a page that access was lost to, which would also stand in the way of signing out.
      const reactionRefused = dispatch.command.type === "comment.react" && outcome.outcome === "refused" && outcome.reason === "no_permission";
      const reason = storageLimited ? "storage_limit" : reactionRefused ? "reaction_refused" : alreadySaved ? "timer_log_already_saved" : applied
        ? null
        : expired && dispatch.command.type === "timer.log" && hasTimerLogRun(dispatch.command)
          ? "timer_log_expired"
          : outcome.outcome === "conflicted"
            ? "conflicted"
            : "reason" in outcome
              ? outcome.reason
              : null;
      if (dispatch.command.type === "comment.delete" && (applied || reason === "target_deleted")) {
        yield* discardCommentChanges(tx, dispatch.entry.effect.personal!.pageId, dispatch.command.payload.id);
        if (!applied) {
          yield* tx.run(change, "DELETE FROM sync_outbox WHERE id = ?", [id]);
          continue;
        }
      }
      if (dispatch.command.type === "page.deletePermanently" && outcome.outcome === "applied") {
        if (outcome.target.id !== dispatch.command.payload.id) throw new ConnectionError("malformed");
        yield* purgeConfirmedPermanentDelete(tx, outcome.target.id, now);
      }
      if (alreadyDeleted && dispatch.command.type === "page.deletePermanently") {
        // A signed proof can also refer to an older creation of the same ID. Leave a live replacement alone.
        const [live] = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["page:" + dispatch.command.payload.id]);
        if (!live) yield* purgeConfirmedPermanentDelete(tx, dispatch.command.payload.id, now);
      }
      if (dispatch.command.type === "page.setCover" && applied && dispatch.entry.effect.coverDraft) {
        yield* tx.run({ table: "page_cover_drafts", key: id }, "DELETE FROM page_cover_drafts WHERE command_id = ?", [id]);
      }
      if (outcome.outcome === "refused" && outcome.reason === "no_permission" && !reactionRefused &&
          (!isTimerCommand(dispatch.command) || dispatch.command.type === "timer.log")) {
        const [inTrash] = yield* tx.all(
          `SELECT 1 FROM sync_frames, json_each(frame, '$.trash.pages') AS entry
           WHERE sync_frames.key = 'sidebar' AND entry.value->>'id' = ?`, [targetId(dispatch.command)],
        );
        if (!inTrash) yield* holdEdit(tx, "command", id);
      }
      const visible = (applied && !alreadySaved) || outcome.outcome === "conflicted";
      yield* tx.run(outboxChange(dispatch.entry.command), "UPDATE sync_outbox SET state = ?, reason = ?, receipt = ?, receipt_visible = ? WHERE id = ?", [
        applied && !alreadySaved ? "applied" : "not_sent",
        reason,
        JSON.stringify(outcome),
        visible ? 1 : 0,
        id,
      ]);
      if (dispatch.command.type === "page.trash" || dispatch.command.type === "page.restore" || dispatch.command.type === "page.deletePermanently") {
        yield* saveLifecycleReceipt(tx, dispatch.command.payload.id, context, outcome);
      }
      if (isTimerCommand(dispatch.command))
        yield* receiveTimerOutcome(tx, id, now, outcome, usesTimerSync(dispatch.command), dispatch.entry.effect.timer?.intent);
      if (applied && isTimerCommand(dispatch.command) && dispatch.command.type !== "timer.log") {
        yield* confirmTimerLogPrerequisite(tx, id, context.generation);
      }
      if (applied) {
        if (dispatch.command.type === "row.create" && outcome.outcome === "applied") {
          yield* tx.run(
            change,
            `UPDATE sync_outbox SET effect = json_set(effect, '$.relatedRowCreated', json('true'))
            WHERE generation = ? AND session = ? AND state <> 'applied'
            AND EXISTS (SELECT 1 FROM json_each(effect, '$.relatedRowCreates') WHERE value = ?)`,
            [context.generation, context.session, id],
          );
        }
        const commentId = dispatch.command.type === "comment.reply" && outcome.outcome === "applied" ? outcome.target.fields.commentId?.value : undefined;
        if (typeof commentId === "string") {
          yield* tx.run(
            change,
            `UPDATE sync_outbox SET command = json_set(command, '$.payload.id', ?), effect = json_remove(effect, '$.personal.replyId')
              WHERE state IN ('queued', 'not_sent') AND json_extract(effect, '$.personal.replyId') = ?`,
            [commentId, id],
          );
        }
        const payload = dispatch.command.payload;
        const scope = dispatch.entry.effect.personal?.pageId ??
          (isPropertyCommand(dispatch.command) ? propertyDatabase(dispatch.command) : "databaseId" in payload && typeof payload.databaseId === "string" ? payload.databaseId : null);
        const rowReceipt =
          (dispatch.command.type === "row.create" || dispatch.command.type === "row.setCells") && outcome.outcome === "applied"
            ? JSON.stringify(fieldRevisions(outcome.target.fields))
            : null;
        // A recovered database create can supply its original field proofs on the server.
        // Replacing references with current revisions would bypass intervening browser changes.
        const adoptedBases = adopted && creation(dispatch.command) ? fieldRevisions(adopted.fields) : dispatch.adoptedRowBases;
        yield* tx.run(
          { table: "sync_command_proofs" },
          "INSERT OR REPLACE INTO sync_command_proofs (id, wire_id, generation, session, target_id, scope_id, adopted_bases, expires_at, row_revisions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            id,
            outcome.id,
            context.generation,
            context.session,
            typeof commentId === "string" ? commentId : targetId(dispatch.command),
            scope,
            adoptedBases ? JSON.stringify(adoptedBases) : null,
            commandTime(outcome.id) + MOBILE_COMMAND_RETENTION_MS,
            rowReceipt,
          ],
        );
      }
    }
  });
}

export async function reportContentFailure(replica: Replica, { entry }: Dispatch, reason: string, now: number) {
  await replica.write(function* (tx) {
    yield* report(tx, entry.id, reason, entry.command);
    if (isTimerCommand(entry.command)) yield* receiveTimerOutcome(tx, entry.id, now, undefined, usesTimerSync(entry.command));
  });
}

export async function restoreRejectedDispatch(replica: Replica, batch: Dispatch[], knownUnsent = false) {
  await replica.write(function* (tx) {
    for (const {
      entry: { id, session, generation, state, wire_command, reason, receipt, effect }, command, adoptedRowBases,
    } of batch) {
      // Even an unsent 401 leaves the confirmed delete reserved until sign-in can reconcile its original envelope.
      if (command.type === "page.deletePermanently") {
        if (knownUnsent) yield* tx.run(change, "UPDATE sync_outbox SET reason = ? WHERE id = ? AND state = 'sent'", [deleteDispatchUnsent, id]);
        continue;
      }
      yield* tx.run(change, "UPDATE sync_outbox SET state = ?, generation = ?, session = ?, wire_command = ?, reason = ?, receipt = ? WHERE id = ?", [
        state,
        generation,
        session,
        wire_command ? JSON.stringify(wire_command) : null,
        reason,
        receipt ? JSON.stringify(receipt) : null,
        id,
      ]);
      if (adoptedRowBases !== effect.adoptedRowBases) yield* saveAdoptedRowBases(tx, id, effect.adoptedRowBases);
    }
  });
}

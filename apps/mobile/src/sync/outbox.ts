import { canRetryCoverPreparation, coverRetryDelay, readCoverDraft, readPreparedCover, type CoverPreparation } from "../page-actions/covers";
import { canEditPageTitle } from "../reuse/sidebar";
import { isSavedSearchCommand } from "../library/savedSearchCommands";
import { propertyCommandSql } from "../database/schema/definition";
import { mobileTimerLogReuseFieldsSchema } from "../reuse/timer";
import { confirmTimerLogPrerequisite, hasTimerLogRun, releaseTimerRun } from "../plugins/timer/tracking/journal";
import { isViewCommand, viewCommandSql, viewScopeKey, viewScopeSql } from "../database/view-config/command";
import { hasUnsentTrashDocument } from "../page-actions/trashGuard";
import { saveLifecycleReceipt } from "../page-actions/revisions";
import { isPageActionCommand, isSidebarCommand, pageActionCapabilities } from "../page-actions/commands";
import { receiveTimerOutcome, reviewTimerConflict } from "../plugins/timer/core/store";
import { patchesUnchanged } from "../plugins/timer/core/preferences";
import { isTimerCommand, parseTimerCommand, usesTimerSync } from "../plugins/timer/core/wire";
import { mobilePersonalCommandSchema, mobileTimerPreferences } from "../reuse/personal";
import { isCommentWrite, isDiscussionCommand, isPersonalCommand } from "./personal/commands";
import { hasCommentHead, readCommentHead } from "./personal/store";
import { differentTaskOccurrence } from "../tasks/model";
import { hasDocumentBody } from "../reuse/sidebar";
import { isInboxCommand } from "../reminders/model";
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
  type MobileCatalogEntry,
  type MobileCommandOutcome,
  type MobileCommandTarget,
} from "../reuse/contracts";
import { ConnectionError } from "../connection/errors";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { frameKey, purgeConfirmedPermanentDelete, readCatalogState, readFrames } from "./catalog";
import { compareEdit, editedValues, equalValue, fieldValues, matchesIntent, projectedFields, type FieldValues } from "./editValues";
import type { CommandContext, CommandDraft, JournalCommand, LocalEffect, NotSent, PageFrame, RevisionObservation, SyncServices, SyncTransport } from "./types";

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
  adopted_bases: string | null;
  row_revisions: string | null;
};
export type Dispatch = { entry: Entry; command: JournalCommand };

const pending = (entry: Entry) => entry.state === "queued" || entry.state === "sent";
const change = { table: "sync_outbox" };

function outboxChange(command: JournalCommand) {
  if (isViewCommand(command)) return { ...change, key: JSON.stringify(["database-view", viewScopeKey(command.payload)]) };
  if (command.type === "row.create" || command.type === "row.setCells") {
    const { databaseId, id, values } = command.payload;
    return { ...change, key: JSON.stringify(["database-row", databaseId, id, command.type === "row.create" ? null : Object.keys(values)]) };
  }
  return change;
}

export function* readOutbox(tx: ReadTransaction, recovery = false, pageId?: string): Task<Entry[]> {
  const conditions = [...(recovery ? ["state <> 'applied'"] : []), ...(pageId === undefined ? [] : ["json_extract(effect, '$.personal.pageId') = ?"])];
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

const unsent =
  `state IN ('queued', 'sent') OR (state = 'not_sent' AND (reason IS NOT 'conflicted' OR ${propertyCommandSql}
    OR json_extract(command, '$.type') IN ('comment.edit', 'view.create', 'view.update', 'view.delete', 'page.setCover', 'page.setIcon')
    OR json_extract(command, '$.type') GLOB 'savedSearch.*'))`;
export const notSentFilter = "(state = 'not_sent' OR (state = 'sent' AND reason = 'clock_skew')) AND json_extract(effect, '$.timer.log.promptSession') IS NULL";

export const pendingSyncWork = {
  owner: "R02",
  query: `SELECT 1 FROM sync_outbox WHERE ${unsent} UNION ALL SELECT 1 FROM sync_detached_updates LIMIT 1`,
  salvage: [
    { table: "sync_outbox", columns: ["command", "effect", "reason"], where: unsent },
    { table: "page_cover_drafts", columns: ["command_id", "hash", "size", "filename", "content_type"], where: "hash IS NOT NULL" },
    { table: "sync_detached_updates", columns: ["page_id", "operation_id", "bytes"] },
  ],
};

export function notSent(entries: Entry[], frames: MobileCatalogEntry[]): NotSent[] {
  const trash = new Set(frames.find((frame) => frame.type === "sidebar")?.trash?.pages.map(({ id }) => id));
  return entries.flatMap((entry) => {
    if ((entry.state !== "not_sent" && !(pending(entry) && entry.reason === "clock_skew")) || entry.effect.timer?.log?.promptSession !== undefined) return [];
    if (entry.command.type === "task.check" && !frames.some((frame) => frame.type === "page" && frame.id === entry.effect.personal?.pageId)) return [];
    const receiptTarget = entry.receipt && "current" in entry.receipt ? entry.receipt.current : undefined;
    const current = {
      ...fieldValues(receiptTarget),
      ...projectedFields(frames, targetId(entry.command)),
      ...entry.review_values,
    };
    const task = entry.command.type === "task.check" ? entry.effect.task : undefined;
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
        command: entry.command.type === "task.check" || entry.command.type === "timer.log" ? { ...entry.command, id: entry.id } : entry.command,
        reason: entry.reason!,
        outcome: entry.receipt,
        values: compareEdit(entry.command, entry.base_values, current),
        ...(entry.command.type === "task.check" && typeof current.taskText === "string" && { currentTaskText: current.taskText }),
        ...(taskDates && { taskDates }),
        ...(entry.effect.personal && { personal: entry.effect.personal }),
        ...(entry.effect.permanentDelete && { pageActionTitle: entry.effect.permanentDelete.title }),
        ...(entry.effect.coverDraft && { coverDraft: entry.effect.coverDraft }),
        ...(coverPage && trash.has(coverPage) && { coverPageTrashed: true }),
        ...(liveCoverPage?.type === "page" && canEditPageTitle(liveCoverPage) && { coverCanRetry: true }),
        ...(entry.effect.propertyName && { propertyName: entry.effect.propertyName }),
        ...(entry.effect.timer?.log && {
          timerLog: {
            ...entry.effect.timer.log,
            ...(entry.wire_command && (!entry.receipt || (entry.receipt.outcome === "refused" && entry.receipt.reason === "expired"))
              && { deliveryUnconfirmed: true }),
          },
        }),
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
const batchBytes = (incarnation: string, commands: JournalCommand[]) => payloadBytes(JSON.stringify({ incarnation, commands }));

function parseDatabaseEdit<T extends JournalCommand>(command: T, generation?: string): T {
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
          : isViewCommand(candidate) || candidate.type === "property.create" || candidate.type === "property.update"
            ? parseDatabaseEdit(candidate, context?.generation)
            : mobileCommandSchema.parse(candidate);
  if (
    isPersonalCommand(command) &&
    !isSavedSearchCommand(command) &&
    (!(isDiscussionCommand(command) || isInboxCommand(command) || command.type === "task.check") || !effect.personal?.pageId)
  ) {
    throw new Error("The personal command needs a supported local scope.");
  }
  const serializedEffect = JSON.stringify({
    ...effect,
    propertyBase: undefined,
    view: effect.view?.created && { created: effect.view.created },
    rowBase: effect.rowBase && { createdAt: effect.rowBase.createdAt },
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
  const placement = isViewCommand(command) ? viewScopeKey(command.payload) : null;
  for (const id of dependencyIds) {
    // A view edit may wait behind a still-outstanding edit from the previous sign-in
    // in the same placement. The planner must rebind that prerequisite before sending.
    const [dependency] = yield* tx.all(
      `SELECT id FROM sync_outbox WHERE id = ? AND state <> 'not_sent' AND generation = ?
         AND (session = ? OR (state IN ('queued', 'sent') AND ${viewCommandSql} AND ${viewScopeSql} = ?))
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
  const [entry] = yield* tx.all<{ command: string; reason: string }>("SELECT command, reason FROM sync_outbox WHERE id = ? AND state = 'not_sent'", [id]);
  if (!entry) return false;
  if (entry.reason === "timer_log_generation_changed") yield* releaseTimerRun(tx, id);
  const result = yield* tx.run(outboxChange(JSON.parse(entry.command) as JournalCommand), "DELETE FROM sync_outbox WHERE id = ? AND state = 'not_sent'", [id]);
  return result.changes > 0;
}

export type CancelPermanentDelete = "cancelled" | "sent" | "unavailable";
const deleteDispatchUnsent = "delete_dispatch_unsent";

export function* cancelPermanentDelete(tx: WriteTransaction, pageId: string): Task<CancelPermanentDelete> {
  const result = yield* tx.run(change,
    `DELETE FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.deletePermanently'
      AND json_extract(command, '$.payload.id') = ? AND state = 'queued' AND wire_command IS NULL`,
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

export function* discardCommentEdits(tx: WriteTransaction, pageId: string, id: string): Task<void> {
  yield* tx.run(
    change,
    `DELETE FROM sync_outbox WHERE json_extract(command, '$.type') = 'comment.edit'
      AND json_extract(effect, '$.personal.pageId') = ? AND json_extract(command, '$.payload.id') = ?
      AND (state = 'not_sent' OR (state = 'queued' AND wire_command IS NULL))`,
    [pageId, id],
  );
}

export function* report(tx: WriteTransaction, id: string, reason: string, command: JournalCommand): Task<void> {
  yield* tx.run(outboxChange(command), "UPDATE sync_outbox SET state = 'not_sent', reason = ?, receipt_visible = 0 WHERE id = ?", [reason, id]);
}

const pageWritable = (page?: PageFrame) => page?.role === "full" || page?.role === "editor";

async function canReplay(
  entry: Entry,
  frames: Map<string, MobileCatalogEntry>,
  creates: Map<string, Entry>,
  selected: Map<string, Dispatch>,
  probeRow: (id: string) => Promise<boolean>,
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
    case "task.check": {
      const frame = page(command.payload.pageId);
      return !!frame && pageWritable(frame) && !frame.locked && hasDocumentBody(frame);
    }
    case "reminder.dismiss":
    case "notification.read": {
      const id = entry.effect.personal?.pageId;
      return !!id && !!page(id);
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
      return parentId ? editor(parentId) && (!parent || parent.workspaceId === workspaceId) : workspace(workspaceId);
    }
    case "page.rename":
      return editor(command.payload.id);
    case "page.move": {
      const { id, parentId, workspaceId } = command.payload;
      const source = page(id);
      const prerequisite = creates.get(id)?.command;
      const sourceSpace = source?.workspaceId ?? (prerequisite?.type === "page.create" ? prerequisite.payload.workspaceId : undefined);
      if (!sourceSpace || (source?.role !== "full" && !local(id))) return false;
      const destination = workspaceId ?? sourceSpace;
      if (destination !== sourceSpace && (!workspace(sourceSpace) || !workspace(destination))) return false;
      const parent = parentId && page(parentId);
      return parentId ? editor(parentId) && (!parent || parent.workspaceId === destination) : workspace(destination);
    }
    case "property.create":
    case "property.update": {
      const database = page(command.payload.databaseId);
      if (database?.kind !== "database" || database.locked || !pageWritable(database)) return false;
      if (entry.effect.rollupTarget && page(entry.effect.rollupTarget)?.kind !== "database") return false;
      if (command.type === "property.create" && command.payload.type === "relation") {
        const target = command.payload.config.databaseId && page(command.payload.config.databaseId);
        return !!target && target.kind === "database" && (!command.payload.twoWay || (!target.locked && pageWritable(target)));
      }
      return true;
    }
    case "view.create":
    case "view.update":
    case "view.delete": {
      const { databaseId, owner } = command.payload;
      return owner ? !!page(databaseId) && !!page(owner.pageId) && (editor(databaseId) || editor(owner.pageId)) : editor(databaseId);
    }
    case "row.create":
      return editor(command.payload.databaseId);
    case "row.setCells":
      return row(command.payload.id);
    case "button.press":
    case "form.submit": {
      const { source } = command.payload;
      return source.kind === "block" ? editor(source.pageId) : editor(source.databaseId) && (await row(source.rowId));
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

/** The revisions endpoint accepts one ID. A pass probes each uncatalogued row once. */
export function rowAccessProbe(transport: SyncTransport, context: CommandContext) {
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
const revisionBody = (token: string) => token.slice(0, token.lastIndexOf("."));

function sameContext(proof: CommandContext, context: CommandContext) {
  return proof.session === context.session && proof.generation === context.generation;
}

/** Preserve the authored command. A changed wire dependency requires a new wire ID. */
function resolveCommand(
  entry: Entry,
  context: CommandContext,
  selected: Map<string, Dispatch>,
  proofs: Map<string, CommandProof>,
  newId: () => string,
  now: number,
) {
  const { command } = entry;
  const adopted = new Map<string, Record<string, string>>();
  const ids = new Map<string, string>();
  for (const id of command.dependsOn) {
    const proof = proofs.get(id);
    if (proof?.adopted_bases) adopted.set(id, JSON.parse(proof.adopted_bases));
    else ids.set(id, selected.get(id)?.command.id ?? proof?.wire_id ?? id);
  }
  const base: JournalCommand["base"] = {};
  for (const [field, value] of Object.entries(command.base)) {
    if (typeof value === "string") {
      const bound = sameContext(entry, context) ? entry.wire_command?.base[field] : undefined;
      base[field] = typeof bound === "string" ? bound : value;
    } else if (adopted.has(value.commandId)) {
      const proof = proofs.get(value.commandId)!;
      const revision = adopted.get(value.commandId)?.[field];
      if (!revision || proof.target_id !== targetId(command)) return undefined;
      base[field] = revision;
    } else base[field] = { commandId: ids.get(value.commandId)! };
  }
  const resolved = { ...command, dependsOn: [...ids.values()], base };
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
    if (equivalent(entry.wire_command)) return entry.wire_command;
    // The server binds a blocked command to its old bytes. Rebuild only once
    // we know that attempt was blocked and therefore made no edit.
    if (entry.receipt?.outcome !== "blocked") return undefined;
    return withCommandId(resolved, newId());
  }
  return equivalent(command) ? command : withCommandId(resolved, newId());
}

function withCommandId(command: JournalCommand, id: string): JournalCommand {
  return isTimerCommand(command) ? parseTimerCommand({ ...command, id }) : { ...command, id };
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
): Promise<Dispatch[]> {
  const now = (services.now ?? Date.now)();
  const { entries, frames, generationProofs } = await replica.readSnapshot(function* (tx) {
    yield* assertEditable(tx);
    return {
      entries: yield* readOutbox(tx),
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
      adopted_bases: JSON.stringify(Object.fromEntries(Object.entries(target.fields).map(([field, value]) => [field, value.revision]))),
      row_revisions: null,
    });
  }
  const earlierCovers = new Set<string>();
  const coverAncestors = new Set<string>();
  let unresolvedCoverAncestry = false;
  let coverToPrepare: CoverPreparation | undefined;
  const newId = () => uuid7(services.randomBytes(16), now);
  const exactCellDependencies = services.transport?.supportsExactCellDependencies?.() === true;
  const atomicRowWires = new Set<string>();

  for (const entry of entries) {
    const { command, id } = entry;
    const inbox = isInboxCommand(command);
    const savedSearch = isSavedSearchCommand(command);
    const supported =
      command.type === "task.check"
        ? personalSupport?.tasks
        : command.type === "reminder.dismiss"
          ? personalSupport?.reminders
          : command.type === "notification.read"
            ? personalSupport?.notifications
            : savedSearch
              ? personalSupport?.savedSearches
              : personalSupport?.comments;
    const retryUnavailable = inbox && supported && entry.state === "not_sent" && entry.reason === "inbox_unavailable";
    const timerLog = command.type === "timer.log";
    const logPrerequisite = entry.effect.timer?.log?.prerequisite;
    const timestamp = commandTime(entry.wire_command?.id ?? (timerLog ? command.id : id));
    const expired = timestamp <= now - MOBILE_COMMAND_RETENTION_MS;
    const checkHeldLog =
      timerLog &&
      entry.state === "not_sent" &&
      entry.reason !== "dependency_failed" &&
      ((!entry.wire_command && !entry.receipt && !!logPrerequisite && entry.generation === context.generation && entry.reason !== "timer_log_expired") ||
        (entry.generation !== context.generation && entry.reason !== "timer_log_generation_changed" && entry.reason !== "delivery_unconfirmed_after_reset"));
    if (!pending(entry) && !retryUnavailable && !checkHeldLog) continue;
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
    if (deferred.has(id)) continue;
    // A later tap waits while its earlier wire envelope is still in flight.
    if (command.type === "task.check" && supported && (entry.effect.task?.after || !sameContext(entry, context) || !readyTasks?.has(id))) continue;
    const commentWrite = isCommentWrite(command);
    const lineageChanged = !sameContext(entry, context);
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
    const pageAction = isPageActionCommand(command);
    const property = command.type === "property.create" || command.type === "property.update";
    const rowEdit = command.type === "row.setCells";
    const cellDependencies = rowEdit ? Object.values(command.base).flatMap((base) => (typeof base === "string" ? [] : [base.commandId])) : [];
    const previousWire = entry.wire_command;
    const replayRow =
      rowEdit &&
      (exactCellDependencies ||
        (previousWire && (entry.effect.atomicRowWire === previousWire.id || Object.values(previousWire.base).every((base) => typeof base === "string"))));
    const uncertain =
      (((sidebar || view || property || pageAction || replayRow) && !lineageChanged) || (savedSearch && entry.generation === context.generation)) &&
      entry.state === "sent" &&
      !entry.receipt
        ? entry.wire_command
        : null;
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
    // The new session cannot use old proof IDs. Applied prerequisites already took effect.
    const accountScopedSearch = savedSearch && entry.generation === context.generation;
    const dependencies =
      uncertain || (accountScopedSearch && lineageChanged)
        ? []
        : lineageChanged && (timerCanRebind || sidebarCanRebind)
          ? command.dependsOn.filter((id) => generationProofs.get(id)?.session !== entry.session)
          : command.dependsOn;
    if (
      dependencies.some((dependency) => {
        const prerequisite = byId.get(dependency);
        return (
          !proofs.has(dependency) &&
          (!prerequisite || prerequisite.state === "not_sent" || rejected.has(dependency) || ((view || property) && prerequisite.state === "applied"))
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
      rejected.set(id, expiredTimerDependency ? "expired" : "dependency_failed");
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
    // Keep an unconfirmed legacy chain within one transaction. Other commands
    // can commit a prefix of the request before preparing files.
    if (legacyFreshChain && batch.some(({ command }) => MOBILE_COMMAND_FILE_PREPARATION.some((type) => type === command.type))) continue;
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
            : command.type === "task.check"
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
          creation(command) ||
          command.type === "view.create" ||
          (command.type === "comment.reply" && entry.generation === context.generation) ||
          (knownUnapplied &&
            dependencies.length > 0 &&
            (command.type === "page.rename" || command.type === "page.move" || command.type === "row.setCells" || view))));
    if (isDiscussionCommand(command)) {
      const pageId = entry.effect.personal?.pageId;
      const frame = pageId ? frames.get("page:" + pageId) : undefined;
      const head = pageId ? await replica.readSnapshot((tx) => readCommentHead(tx, pageId)) : undefined;
      if (!pageId || (frame?.type === "page" && frame.role === "viewer") || head?.unavailable) {
        rejected.set(id, commentWrite && head?.unavailable ? "comment_page_gone" : "access_changed");
        continue;
      }
      // Changing sessions clears the head sequence but keeps the page marker.
      // These two baseless writes are checked against the live grant on the server.
      if (commentWrite && entry.state === "queued" && !hasCommentHead(head, context) && !(rebindComment && head)) {
        rejected.set(id, "comment_not_cached");
        continue;
      }
    } else if (!uncertain && !(await canReplay(entry, frames, creates, selected, probeRow))) {
      rejected.set(id, "access_changed");
      continue;
    }

    // A server command batch is scoped to one route.
    if (batch.length && isPersonalCommand(batch[0]!.command) !== isPersonalCommand(command)) break;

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
      const comparison = compareEdit(command, entry.base_values, {});
      const fields = Object.keys(comparison);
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
      if (newSession && target && matchesIntent(compareEdit(command, entry.base_values, values), [...frames.values()])) {
        adopt(id, target);
        continue;
      }
      const previous = entry.wire_command ?? command;
      if (
        !newSession ||
        !target ||
        !fields.every((field) => {
          const before = previous.base[field];
          const live = target.fields[field];
          if (typeof before !== "string" || !live) return false;
          // The signed body includes the field clock, target birth stamp and value hash.
          // Match it exactly when the original delivery was uncertain.
          return (
            revisionBody(before) === revisionBody(live.revision) ||
            (knownUnapplied &&
              before.split(".")[1] === live.revision.split(".")[1] &&
              Object.hasOwn(entry.base_values, field) &&
              equalValue(entry.base_values[field], live.value))
          );
        })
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
            ...Object.fromEntries(fields.map((field) => [field, target.fields[field]!.revision])),
          },
        },
        wire_command: null,
      };
    }
    if (!lineageChanged && !uncertain && rowEdit) {
      const rowBase = entry.effect.rowBase;
      const base = { ...command.base };
      const intent = editedValues(command, entry.base_values);
      const fields = Object.keys(intent).filter((field) => {
        const reference = base[field];
        return reference === undefined ? !!rowBase : typeof reference === "string" || proofs.has(reference.commandId);
      });
      if (fields.length) {
        const target = await observeTarget(entry);
        if (!target) {
          rejected.set(id, "access_changed");
          continue;
        }
        let missingLegacyProof = false;
        let satisfied = fields.length === Object.keys(intent).length;
        const lost = fields.filter((field) => {
          const value = target.fields[field];
          if (!value) {
            satisfied = false;
            return true;
          }
          const reference = base[field];
          const birth = Number(value.revision.split(".")[1]);
          satisfied &&= equalValue(intent[field], value.value);
          if (!reference) {
            // A projection carries a value and row identity. The field clock
            // can be ahead of the server timestamp in the frame.
            const observed = birth === rowBase!.createdAt && Object.hasOwn(entry.base_values, field);
            satisfied &&= observed;
            return !observed || !equalValue(entry.base_values[field], value.value);
          }
          let revision: string | undefined;
          if (typeof reference === "string") revision = reference;
          else {
            const proof = proofs.get(reference.commandId)!;
            const stored = proof.row_revisions ?? proof.adopted_bases;
            // A migrated replica may have compacted the receipt before keeping its revisions.
            // The server can still compare its stored receipt when sending the reference.
            if (!stored) {
              satisfied = false;
              missingLegacyProof ||= !exactCellDependencies;
              return false;
            }
            revision = (JSON.parse(stored) as Record<string, string>)[field];
          }
          satisfied &&= birth === Number(revision?.split(".")[1]);
          return revision !== value.revision;
        });
        // A changed base can already contain our entire draft. Keep its signed
        // revisions for dependents without repeating the write or its effects.
        if (satisfied && lost.length) {
          adopt(id, { ...target, fields: Object.fromEntries(fields.map((field) => [field, target.fields[field]!])) });
          continue;
        }
        if (lost.length) {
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
        for (const field of fields) {
          if (base[field] === undefined || (!exactCellDependencies && typeof base[field] === "object")) {
            base[field] = target.fields[field]!.revision;
          }
        }
      }
      rebased = { ...entry, command: { ...command, base } };
    }
    if (view && !uncertain && Object.keys(editedValues(command, entry.base_values)).some((field) => !Object.hasOwn(rebased.command.base, field))) {
      rejected.set(id, "edit_base_requires_review");
      continue;
    }
    if (expired) {
      rejected.set(id, timerLog && hasTimerLogRun(command) ? "timer_log_expired" : entry.state === "sent" ? "delivery_unconfirmed_after_expiry" : "expired");
      continue;
    }

    const savedSearchReplay = accountScopedSearch && lineageChanged ? (entry.wire_command ?? command) : undefined;
    const resolved = uncertain ?? savedSearchReplay ?? recoverTimer ?? resolveCommand(rebased, context, selected, proofs, newId, now);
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
    if (!wire) {
      rejected.set(id, "edit_base_requires_review");
      continue;
    }
    if (batchBytes(context.generation, [wire]) > maxPayload) {
      rejected.set(id, "content_too_large");
      continue;
    }
    if (batchBytes(context.generation, [...batch.map((next) => next.command), wire]) > maxPayload) break;
    const orderSize = wire.type === "favorites.reorder" ? wire.payload.pageIds.length : wire.type === "spaces.reorder" ? wire.payload.workspaceIds.length : 0;
    if (reorderedIds + orderSize > MOBILE_COMMAND_REORDER_IDS_MAX) break;
    reorderedIds += orderSize;
    const dispatch = { entry, command: wire };
    batch.push(dispatch);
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
    const plannedIds = [...rejected.keys(), ...batch.map(({ entry }) => entry.id)];
    if (coverToPrepare) plannedIds.push(coverToPrepare.id);
    for (const id of plannedIds) {
      const entry = byId.get(id)!;
      if (!isDiscussionCommand(entry.command) && !isPageActionCommand(entry.command) && entry.command.type !== "task.check" && entry.command.type !== "timer.log") continue;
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
      if (reason === "timer_log_generation_changed" || reason === "delivery_unconfirmed_after_reset") {
        if (entry.command.type === "timer.log" && entry.effect.timer?.log?.promptSession !== undefined) {
          yield* tx.run(change, "UPDATE sync_outbox SET effect = json_remove(effect, '$.timer.log.promptSession') WHERE id = ?", [id]);
        }
      }
      if (reason === "access_changed" || reason === "comment_page_gone")
        yield* tx.run(change, "UPDATE sync_outbox SET receipt = NULL, base_values = '{}', review_values = '{}' WHERE id = ?", [id]);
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
    for (const { entry, command } of batch) {
      const replaced = command.id !== (entry.wire_command?.id ?? entry.id);
      const result = yield* tx.run(
        change,
        "UPDATE sync_outbox SET state = 'sent', generation = ?, session = ?, wire_command = ?, reason = ?, receipt = ?, base_values = ? WHERE id = ? AND state = ?",
        [
          context.generation,
          context.session,
          JSON.stringify(command),
          replaced || entry.reason === "inbox_unavailable" || entry.reason === deleteDispatchUnsent ? null : entry.reason,
          replaced || !entry.receipt ? null : JSON.stringify(entry.receipt),
          JSON.stringify(boundBases.get(entry.id) ?? entry.base_values),
          entry.id,
          entry.state,
        ],
      );
      if (!result.changes) cancelled.add(entry.id);
      else if (atomicRowWires.has(entry.id)) {
        yield* tx.run(change, "UPDATE sync_outbox SET effect = json_set(effect, '$.atomicRowWire', ?) WHERE id = ?", [command.id, entry.id]);
      }
    }
    return true;
  });
  if (!planned) {
    if (replans === 3) throw new Error("A queued action changed while preparing commands.");
    return planBatch(replica, context, probeRow, deferred, services, observeTarget, limit, personalSupport, readyTasks, replans + 1, scheduleCover);
  }
  if (coverToPrepare) scheduleCover?.(coverToPrepare);
  return batch.filter(({ entry }) => !cancelled.has(entry.id));
}

function adoptedCreate(dispatch: Dispatch, outcome: MobileCommandOutcome) {
  return (creation(dispatch.command) || dispatch.command.type === "view.create") &&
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
  response: { incarnation: string; outcomes: MobileCommandOutcome[] },
  deferred: Set<string>,
  now: number,
  newId?: () => string,
): Promise<void> {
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
      let hold =
        (outcome.outcome === "refused" && outcome.reason === "clock_skew") || (outcome.outcome === "blocked" && outcome.reason === "dependency_missing")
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
      const alreadyDeleted = dispatch.command.type === "page.deletePermanently" && outcome.outcome === "refused" && outcome.reason === "target_deleted";
      const applied = outcome.outcome === "applied" || Boolean(adopted) || alreadyDeleted;
      const expired = outcome.outcome === "refused" && outcome.reason === "expired";
      const alreadySaved = dispatch.command.type === "timer.log" && dispatch.entry.effect.timer?.log?.reviewEdited &&
        outcome.outcome === "applied" && mobileTimerLogReuseFieldsSchema.safeParse(outcome.target.fields).success;
      const reason = alreadySaved ? "timer_log_already_saved" : applied
        ? null
        : expired && dispatch.command.type === "timer.log" && hasTimerLogRun(dispatch.command)
          ? "timer_log_expired"
          : outcome.outcome === "conflicted"
            ? "conflicted"
            : "reason" in outcome
              ? outcome.reason
              : null;
      if (dispatch.command.type === "comment.delete" && (applied || reason === "target_deleted")) {
        yield* discardCommentEdits(tx, dispatch.entry.effect.personal!.pageId, dispatch.command.payload.id);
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
      const visible = (applied && !alreadySaved) || outcome.outcome === "conflicted";
      yield* tx.run(outboxChange(dispatch.command), "UPDATE sync_outbox SET state = ?, reason = ?, receipt = ?, receipt_visible = ? WHERE id = ?", [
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
        const scope = dispatch.entry.effect.personal?.pageId ?? ("databaseId" in payload && typeof payload.databaseId === "string" ? payload.databaseId : null);
        const rowReceipt =
          (dispatch.command.type === "row.create" || dispatch.command.type === "row.setCells") && outcome.outcome === "applied"
            ? JSON.stringify(Object.fromEntries(Object.entries(outcome.target.fields).map(([field, value]) => [field, value.revision])))
            : null;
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
            // A recovered database create can supply its original field proofs on the server.
            // Replacing references with current revisions would bypass intervening browser changes.
            adopted && dispatch.command.type !== "view.create"
              ? JSON.stringify(Object.fromEntries(Object.entries(adopted.fields).map(([field, value]) => [field, value.revision])))
              : null,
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
      entry: { id, session, generation, state, wire_command, reason, receipt }, command,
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
    }
  });
}

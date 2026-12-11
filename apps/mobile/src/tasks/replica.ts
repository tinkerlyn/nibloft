import { hasDocumentBody } from "../reuse/sidebar";
import { dayString } from "../reuse/tasks";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { readCatalogState, readFrames } from "../sync/catalog";
import { discardNotSent, enqueueIn, newCommandId, readOutbox, recoveryLocked, type Entry } from "../sync/outbox";
import { readPersonalState } from "../sync/personal/store";
import type { CommandContext, PageFrame, SyncServices } from "../sync/types";
import { pendingTrashedPages } from "../sync/view";
import { orderTaskRows, taskOpenLimit, taskReviewValues, type TaskCheck, type TaskFrame, type TaskRow, type TasksSnapshot } from "./model";

const outbox = { table: "sync_outbox" };
const empty: TasksSnapshot = { limited: false, truncated: false, rows: [] };
const unavailable = () => new Error("The task is unavailable for editing.");
type TaskEntry = Entry & { command: TaskCheck };
const isTaskCheck = (entry: Entry): entry is TaskEntry => entry.command.type === "task.check";

function* taskContext(tx: ReadTransaction): Task<Pick<TasksSnapshot, "context" | "limited" | "truncated" | "fetchedAt"> | undefined> {
  const catalog = yield* readCatalogState(tx);
  const personal = yield* readPersonalState(tx);
  if (!catalog || catalog.reset || !personal || personal.session !== catalog.session || personal.cursor.generation !== catalog.watermark.incarnation) return;
  return {
    context: { session: catalog.session, generation: catalog.watermark.incarnation },
    fetchedAt: personal.fetchedAt,
    truncated: personal.tasksTruncated === true,
    limited: personal.limited.some(({ category }) => category === "tasks"),
  };
}

function* readableRows(tx: ReadTransaction, id?: string): Task<TaskRow[]> {
  // Legacy frames keep their last known position through in-place delta replacements.
  const rows = yield* tx.all<{ frame: string; page: string }>(
    `SELECT p.frame, c.frame AS page FROM personal_frames p JOIN sync_frames c ON c.key = 'page:' || p.page_id
     WHERE p.kind = 'task' ${id === undefined ? "" : "AND p.id = ?"} ORDER BY p.rowid`,
    id === undefined ? [] : [id],
  );
  return rows.map(({ frame, page }) => {
    const task = JSON.parse(frame) as TaskFrame;
    const grant = JSON.parse(page) as PageFrame;
    const editor = grant.role === "editor" || grant.role === "full";
    const document = hasDocumentBody(grant);
    const locked = grant.locked ?? (editor && document && !task.value.canEdit);
    const readOnly = locked ? "locked" : !editor || !document || !task.value.canEdit || !task.target?.fields.checked ? "access" : undefined;
    return { ...task, readOnly };
  });
}

function sameTask(entry: TaskEntry, task: TaskFrame) {
  const { payload } = entry.command;
  return (
    payload.id === task.id &&
    payload.pageId === task.pageId &&
    payload.key === task.value.key &&
    payload.text === task.value.text &&
    entry.effect.task?.date === task.value.date &&
    entry.effect.task?.repeat === task.value.repeat
  );
}

function projects(entry: TaskEntry) {
  return entry.state === "queued" || (entry.state === "sent" && entry.reason !== "clock_skew") || entry.state === "applied";
}

function* trashScope(tx: ReadTransaction, entries: Entry[]): Task<ReadonlySet<string>> {
  if (!entries.some(({ command }) => command.type === "page.trash")) return new Set();
  return pendingTrashedPages(yield* readFrames(tx), entries);
}

const commandTime = (id: string) => Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);

export async function readTasks(replica: Replica, active: () => boolean): Promise<TasksSnapshot> {
  if (!active()) return empty;
  const snapshot = await replica.readSnapshot(function* (tx): Task<TasksSnapshot> {
    if (yield* recoveryLocked(tx)) return empty;
    const source = yield* taskContext(tx);
    if (!source?.context) return empty;
    const journal = yield* readOutbox(tx);
    const trashed = yield* trashScope(tx, journal);
    const entries = new Map(
      journal
        .filter(isTaskCheck)
        .filter((entry) => projects(entry) && entry.generation === source.context!.generation && entry.session === source.context!.session)
        .map((entry) => [entry.command.payload.id, entry]),
    );
    const readable = orderTaskRows((yield* readableRows(tx)).filter(({ pageId }) => !trashed.has(pageId)));
    const truncated = source.truncated || readable.filter(({ value }) => !value.checked).length >= taskOpenLimit;
    const rows = readable.map((row) => {
      const entry = entries.get(row.id);
      if (!entry || !sameTask(entry, row) || row.readOnly) return row;
      const checked = entry.command.payload.checked;
      const checkedAt = checked ? (row.value.checkedAt ?? new Date(commandTime(entry.id)).toISOString()) : null;
      return { ...row, value: { ...row.value, checked, checkedAt }, pending: entry.state !== "applied" };
    });
    return { ...source, truncated, rows };
  });
  return active() ? snapshot : empty;
}

export function* queueTaskIn(
  tx: WriteTransaction,
  services: SyncServices,
  intent: { id: string; observed: TaskRow; checked?: boolean; today: string },
  allowed: () => boolean,
  supersedes?: string,
): Task<string | null> {
  if (!allowed() || !services.transport.personal?.support().tasks || (yield* recoveryLocked(tx))) throw unavailable();
  const context = (yield* taskContext(tx))?.context;
  const journal = yield* readOutbox(tx);
  const trashed = yield* trashScope(tx, journal);
  const [task] = yield* readableRows(tx, intent.id);
  const target = task?.target;
  const field = target?.fields.checked;
  if (
    !allowed() ||
    !context ||
    !task ||
    task.readOnly ||
    trashed.has(task.pageId) ||
    !target ||
    !field ||
    target.id !== task.id ||
    task.pageId !== intent.observed.pageId ||
    task.value.text !== intent.observed.value.text ||
    task.value.date !== intent.observed.value.date ||
    task.value.repeat !== intent.observed.value.repeat ||
    field.revision !== intent.observed.target?.fields.checked?.revision
  )
    throw unavailable();

  const entries = journal.filter(isTaskCheck).filter(({ command }) => command.payload.id === task.id && command.payload.pageId === task.pageId);
  const latest = entries.findLast(
    (entry) => projects(entry) && sameTask(entry, task) && entry.generation === context.generation && entry.session === context.session,
  );
  const checked = intent.checked ?? !(latest?.command.payload.checked ?? field.value);
  const inFlight = entries.findLast(
    (entry) =>
      projects(entry) && (entry.state !== "queued" || entry.wire_command) && entry.generation === context.generation && entry.session === context.session,
  );
  for (const entry of entries) {
    if (entry.id !== supersedes && ((entry.state === "queued" && !entry.wire_command) || entry.state === "not_sent"))
      yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [entry.id]);
  }
  if (supersedes && !(yield* discardNotSent(tx, supersedes))) throw unavailable();
  if (checked === (inFlight && sameTask(inFlight, task) ? inFlight.command.payload.checked : field.value)) return null;
  return yield* enqueueIn(
    tx,
    services,
    {
      type: "task.check",
      payload: { id: task.id, pageId: task.pageId, key: task.value.key, text: task.value.text, checked, today: intent.today },
      base: { checked: field.revision },
      dependsOn: [],
    },
    {
      personal: { pageId: task.pageId, authorName: "" },
      task: { date: task.value.date, repeat: task.value.repeat, after: inFlight?.id },
      fields: { checked },
    },
    { ...context, target },
  );
}

export const taskToday = (at = new Date()) => dayString(at);

export function* needsTaskRefresh(tx: ReadTransaction): Task<boolean> {
  const [row] = yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE json_extract(command, '$.type') = 'task.check' AND (
       state IN ('queued', 'sent')
       OR (state = 'not_sent' AND reason IN ('conflicted', 'validation') AND receipt IS NOT NULL)
     ) LIMIT 1`,
  );
  return !!row;
}

const revisionBody = (revision: string) => revision.slice(0, revision.lastIndexOf("."));

/** Use a fresh personal snapshot before dispatching an editable intent or reviewing a conflict. */
export function* reconcileTaskChecks(tx: WriteTransaction, services: SyncServices, context: CommandContext): Task<Set<string>> {
  const ready = new Set<string>();
  if (yield* recoveryLocked(tx)) return ready;
  const source = yield* taskContext(tx);
  if (source?.context?.session !== context.session || source.context.generation !== context.generation) return ready;
  const journal = yield* readOutbox(tx);
  const trashed = yield* trashScope(tx, journal);
  const entries = journal.filter(isTaskCheck);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const satisfied = new Set<string>();
  const successors = new Set(entries.flatMap(({ effect, state }) => (state === "queued" && effect.task?.after ? [effect.task.after] : [])));
  for (const entry of entries) {
    const { command, id, state } = entry;
    const sameSession = entry.session === context.session;
    if (state === "applied" || trashed.has(command.payload.pageId)) continue;
    if (state === "not_sent" && !((entry.reason === "conflicted" || entry.reason === "validation") && entry.receipt)) continue;
    if (successors.has(id) && state === "not_sent") continue;
    const before = entry.effect.task?.after ? byId.get(entry.effect.task.after) : undefined;
    if (before?.state === "queued" || (before?.state === "sent" && !satisfied.has(before.id))) continue;
    const [row] = yield* readableRows(tx, command.payload.id);
    const field = row?.target?.fields.checked;
    const matching = row && sameTask(entry, row);
    const readable = row ?? (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["page:" + command.payload.pageId]))[0];
    if (!readable) {
      yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [id]);
      continue;
    }
    if (state === "sent" && sameSession && entry.generation === context.generation && !row?.readOnly) {
      // A sent command may have committed even if the current projection no
      // longer lists its target. Let the server replay the original bytes.
      ready.add(id);
      continue;
    }
    const finishBefore = function* () {
      if (before && before.state !== "sent") yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [before.id]);
    };
    // A generation reset can replace the document behind an identical task ID.
    if (entry.generation === context.generation && matching && row.value.checked === command.payload.checked) {
      satisfied.add(id);
      yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [id]);
      yield* finishBefore();
      continue;
    }
    const base = (entry.wire_command ?? command).base.checked;
    const applied = before?.receipt?.outcome === "applied" ? before.receipt.target.fields.checked : undefined;
    // A follow-up only undoes our own acknowledged write. A matching browser
    // state, or an uncertain write adopted in a new session, proves no such write.
    const expected = before && row && sameTask(before, row) ? applied?.revision : base;
    const exact = typeof expected === "string" && field && revisionBody(expected) === revisionBody(field.revision);
    if (!matching || row.readOnly || !field || entry.generation !== context.generation || !exact || state === "not_sent") {
      const reason = !row ? "task_not_listed" : row.readOnly === "locked" ? "locked" : row.readOnly ? "access_changed" : "conflicted";
      yield* tx.run(outbox, "UPDATE sync_outbox SET state = 'not_sent', reason = ?, receipt = NULL, receipt_visible = 0, review_values = ? WHERE id = ?", [
        reason,
        JSON.stringify(row ? taskReviewValues(row.value) : {}),
        id,
      ]);
      entry.state = "not_sent";
      yield* finishBefore();
      continue;
    }
    ready.add(id);
    if (sameSession && !before && !entry.effect.task?.after) continue;
    const replacement = { ...command, id: entry.wire_command ? newCommandId(services) : command.id, base: { checked: field.revision } };
    yield* tx.run(
      outbox,
      `UPDATE sync_outbox SET command = ?, effect = json_remove(effect, '$.task.after'), state = 'queued', session = ?,
        wire_command = NULL, reason = NULL, receipt = NULL, receipt_visible = 0, base_values = ? WHERE id = ?`,
      [JSON.stringify(replacement), context.session, JSON.stringify({ checked: field.value }), id],
    );
    yield* finishBefore();
  }
  return ready;
}

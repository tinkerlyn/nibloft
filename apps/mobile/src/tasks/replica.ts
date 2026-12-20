import { hasDocumentBody } from "../reuse/sidebar";
import { dayString } from "../reuse/tasks";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { readCatalogState, readFrames } from "../sync/catalog";
import { discardNotSent, enqueueIn, newCommandId, readOutbox, recoveryLocked, type Entry } from "../sync/outbox";
import { readPersonalState } from "../sync/personal/store";
import type { CommandContext, PageFrame, SyncServices } from "../sync/types";
import { pendingTrashedPages } from "../sync/view";
import {
  isTaskCommand,
  isTaskEdit,
  orderTaskRows,
  sortedAssignees,
  taskEditField,
  taskEditReviewValues,
  taskEditSatisfied,
  taskEditValue,
  taskOpenLimit,
  taskReviewValues,
  type TaskAssignees,
  type TaskCheck,
  type TaskCommand,
  type TaskEdit,
  type TaskFrame,
  type TaskRow,
  type TasksSnapshot,
} from "./model";
import { equalValue } from "../sync/editValues";

const outbox = { table: "sync_outbox" };
const empty: TasksSnapshot = { limited: false, truncated: false, rows: [] };
const unavailable = () => new Error("The task is unavailable for editing.");
type TaskEntry = Entry & { command: TaskCheck };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type EditEntry = Entry & { command: TaskEdit };
type ChainEntry = Entry & { command: TaskCommand };
const isTaskCheck = (entry: Entry): entry is TaskEntry => entry.command.type === "task.check";
const isEditEntry = (entry: Entry): entry is EditEntry => isTaskEdit(entry.command);
const isChainEntry = (entry: Entry): entry is ChainEntry => isTaskCommand(entry.command);
const onTask = (entry: ChainEntry, task: Pick<TaskFrame, "id" | "pageId">) =>
  entry.command.payload.id === task.id && entry.command.payload.pageId === task.pageId;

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

/**
 * Whether a queued check still applies to the task as listed. After this iPad's own due date or assignee edit,
 * the line's date and text are the ones the chain wrote (assignee names are part of the text), so only the task's
 * identity and repeat are compared here; reconciliation's exact revision check proves the rest before sending.
 * The same holds after an edit that did not apply (held, refused, or dropped with the feature) once it was rebased
 * past an earlier applied edit of the chain: the line is the one that earlier edit wrote, proved by the revision the
 * rebase recorded. An edit that did not apply and was never rebased changed nothing, and nothing before it did: the
 * check showed that edit's queued date, so it is compared with the date the edit itself saw on the line.
 */
function checkMatches(entry: TaskEntry, task: TaskFrame, before: Entry | undefined) {
  if (sameTask(entry, task)) return true;
  if (!before || !isEditEntry(before)) return false;
  if (!projects(before) && !before.effect.task?.checked)
    return sameTask({ ...entry, effect: { ...entry.effect, task: { ...entry.effect.task!, date: before.effect.task?.date ?? null } } }, task);
  const { payload } = entry.command;
  return payload.id === task.id && payload.pageId === task.pageId && payload.key === task.value.key && entry.effect.task?.repeat === task.value.repeat;
}

function projects(entry: Entry) {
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
    const current = (entry: Entry) => projects(entry) && entry.generation === source.context!.generation && entry.session === source.context!.session;
    const entries = new Map(
      journal
        .filter(isTaskCheck)
        .filter(current)
        .map((entry) => [entry.command.payload.id, entry]),
    );
    const byId = new Map(journal.map((entry) => [entry.id, entry]));
    const edits = journal.filter(isEditEntry).filter(current);
    const readable = orderTaskRows((yield* readableRows(tx)).filter(({ pageId }) => !trashed.has(pageId)));
    const truncated = source.truncated || readable.filter(({ value }) => !value.checked).length >= taskOpenLimit;
    const rows = readable.map((row) => withEdits(checkOverlay(row), edits));
    function checkOverlay(row: TaskRow): TaskRow {
      const entry = entries.get(row.id);
      const before = entry?.effect.task?.after ? byId.get(entry.effect.task.after) : undefined;
      if (!entry || !checkMatches(entry, row, before) || row.readOnly) return row;
      const checked = entry.command.payload.checked;
      const checkedAt = checked ? (row.value.checkedAt ?? new Date(commandTime(entry.id)).toISOString()) : null;
      return { ...row, value: { ...row.value, checked, checkedAt }, pending: entry.state !== "applied" };
    }
    return { ...source, truncated, rows };
  });
  return active() ? snapshot : empty;
}

/** Show the latest queued due date and assignees of each task until the replica carries them. */
function withEdits(row: TaskRow, edits: EditEntry[]): TaskRow {
  if (row.readOnly) return row;
  const mine = edits.filter((entry) => onTask(entry, row));
  if (!mine.length) return row;
  const date = mine.findLast((entry) => entry.command.type === "task.setDueDate");
  const assignees = mine.findLast((entry) => entry.command.type === "task.setAssignees");
  return {
    ...row,
    edits: {
      ...(date?.command.type === "task.setDueDate" && { date: date.command.payload.date }),
      ...(assignees?.command.type === "task.setAssignees" && { assignees: sortedAssignees(assignees.command.payload) }),
    },
    pending: row.pending || mine.some((entry) => entry.state !== "applied"),
  };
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
  // A due date or assignee edit queued later than the last check sends first; this check follows it.
  const edit = journal
    .filter(isEditEntry)
    .findLast((entry) => onTask(entry, task) && projects(entry) && entry.generation === context.generation && entry.session === context.session);
  const after = edit && (!inFlight || journal.indexOf(edit) > journal.indexOf(inFlight)) ? edit.id : inFlight?.id;
  // The date the person saw when tapping: a queued due date shows before the replica carries it.
  const dated = journal
    .filter(isEditEntry)
    .findLast(
      (entry) =>
        entry.command.type === "task.setDueDate" &&
        onTask(entry, task) &&
        projects(entry) &&
        entry.generation === context.generation &&
        entry.session === context.session,
    );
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
      task: { date: dated?.command.type === "task.setDueDate" ? dated.command.payload.date : task.value.date, repeat: task.value.repeat, after },
      fields: { checked },
    },
    { ...context, target },
  );
}

export type TaskEditIntent = { type: "task.setDueDate"; date: string | null; timeZone: string } | ({ type: "task.setAssignees" } & TaskAssignees);

/**
 * Queue a due date or assignee replacement. Each task has one chain for its three commands: a new command
 * follows the last command of the chain still in flight or waiting (`effect.task.after`), and is rebased on that
 * command's receipt before it leaves. An unsent replacement of the same field is folded into the new one unless
 * a later command of the chain follows it.
 */
export function* queueTaskEditIn(
  tx: WriteTransaction,
  services: SyncServices,
  intent: { id: string; observed: TaskRow; edit: TaskEditIntent },
  allowed: () => boolean,
  supersedes?: string,
): Task<string | null> {
  const { edit } = intent;
  const support = services.transport.personal?.support();
  const enabled = edit.type === "task.setDueDate" ? support?.taskSetDueDate : support?.taskSetAssignees && support.taskAssigneeDirectory;
  if (!allowed() || !support?.tasks || enabled !== true || (yield* recoveryLocked(tx))) throw unavailable();
  const context = (yield* taskContext(tx))?.context;
  const journal = yield* readOutbox(tx);
  const trashed = yield* trashScope(tx, journal);
  const [task] = yield* readableRows(tx, intent.id);
  const name = edit.type === "task.setDueDate" ? "dueDate" : "assignees";
  const target = task?.target;
  const field = target?.fields[name];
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
    field.revision !== intent.observed.target?.fields[name]?.revision
  )
    throw unavailable();

  const { id, pageId } = task;
  const key = task.value.key;
  const command: DistributiveOmit<TaskEdit, "id"> =
    edit.type === "task.setDueDate"
      ? {
          type: edit.type,
          payload: { id, pageId, key, date: edit.date, ...(edit.date !== null && { timeZone: edit.timeZone }) },
          base: { dueDate: field.revision },
          dependsOn: [],
        }
      : { type: edit.type, payload: { id, pageId, key, ...sortedAssignees(edit) }, base: { assignees: field.revision }, dependsOn: [] };
  const desired = taskEditValue({ ...command, id: "" } as TaskEdit);
  const inContext = (entry: Entry) => projects(entry) && entry.generation === context.generation && entry.session === context.session;
  const chain = journal.filter(isChainEntry).filter((entry) => onTask(entry, task));
  const followed = new Set(chain.flatMap(({ effect }) => (effect.task?.after ? [effect.task.after] : [])));
  const removed = new Set<string>();
  for (const entry of chain) {
    if (entry.id === supersedes || entry.command.type !== edit.type) continue;
    if ((entry.state === "queued" && !entry.wire_command && !followed.has(entry.id)) || entry.state === "not_sent") {
      yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [entry.id]);
      removed.add(entry.id);
    }
  }
  if (supersedes && !(yield* discardNotSent(tx, supersedes))) throw unavailable();
  const remaining = chain.filter((entry) => !removed.has(entry.id) && entry.id !== supersedes && inContext(entry));
  const prior = remaining.findLast((entry) => entry.command.type === edit.type);
  if (equalValue(desired, prior && isEditEntry(prior) ? taskEditValue(prior.command) : field.value)) return null;
  const before = remaining.at(-1);
  return yield* enqueueIn(
    tx,
    services,
    command,
    {
      personal: { pageId, authorName: "" },
      task: { date: task.value.date, repeat: task.value.repeat, after: before?.id },
      fields: { [name]: desired },
    },
    { ...context, target },
  );
}

export const taskToday = (at = new Date()) => dayString(at);

export function* needsTaskRefresh(tx: ReadTransaction): Task<boolean> {
  const [row] = yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE json_extract(command, '$.type') IN ('task.check', 'task.setDueDate', 'task.setAssignees') AND (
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
  // Checks, due dates and assignees of one task share one chain; with only checks queued this is the check rule.
  const entries = journal.filter(isChainEntry);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const satisfied = new Set<string>();
  // A queued check replaces the held check it follows. Held edits, and held checks that an edit follows, are
  // re-checked against the fresh snapshot at once: nothing replaces them.
  const successors = new Set(
    entries.flatMap(({ command, effect, state }) => (state === "queued" && command.type === "task.check" && effect.task?.after ? [effect.task.after] : [])),
  );
  for (const chained of entries) {
    const { id, state } = chained;
    const sameSession = chained.session === context.session;
    if (state === "applied" || trashed.has(chained.command.payload.pageId)) continue;
    if (state === "not_sent" && !((chained.reason === "conflicted" || chained.reason === "validation") && chained.receipt)) continue;
    if (successors.has(id) && state === "not_sent" && !isEditEntry(chained)) continue;
    const before = chained.effect.task?.after ? byId.get(chained.effect.task.after) : undefined;
    if (before?.state === "queued" || (before?.state === "sent" && !satisfied.has(before.id))) continue;
    if (isEditEntry(chained)) {
      if (yield* reconcileEdit(tx, services, context, chained, before, satisfied)) ready.add(id);
      continue;
    }
    const entry = chained as TaskEntry;
    const { command } = entry;
    const [row] = yield* readableRows(tx, command.payload.id);
    const field = row?.target?.fields.checked;
    const matching = row && checkMatches(entry, row, before);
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
      // A held due date or assignee edit stays in Changes not sent.
      if (before && before.state !== "sent" && !(isEditEntry(before) && before.state === "not_sent"))
        yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [before.id]);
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
    // After this iPad's own due date or assignee edit, its receipt carries the check's next base. If that edit did
    // not apply it changed nothing: the check expects the line the edit was rebased onto (an earlier edit of the
    // chain applied), else its own base.
    const expected =
      before && isEditEntry(before)
        ? before.receipt?.outcome === "applied"
          ? applied?.revision
          : (before.effect.task?.checked ?? base)
        : before && row && sameTask(before as TaskEntry, row)
          ? applied?.revision
          : base;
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
    if (before && isEditEntry(before)) {
      // After an applied edit the exact revision proves the line is the one our edit wrote; after an edit that did
      // not apply it proves the line is unchanged. Either way the check takes the line's current text and date.
      const replacement = {
        ...command,
        id: entry.wire_command ? newCommandId(services) : command.id,
        payload: { ...command.payload, text: row.value.text },
        base: { checked: field.revision },
      };
      yield* tx.run(
        outbox,
        `UPDATE sync_outbox SET command = ?, effect = json_set(json_remove(effect, '$.task.after'), '$.task.date', json(?)), state = 'queued',
          session = ?, wire_command = NULL, reason = NULL, receipt = NULL, receipt_visible = 0, base_values = ? WHERE id = ?`,
        [JSON.stringify(replacement), JSON.stringify(row.value.date), context.session, JSON.stringify({ checked: field.value }), id],
      );
      yield* finishBefore();
      continue;
    }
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

/**
 * The per-field rule for a due date or assignee edit, run after a fresh personal snapshot:
 * - wait while the command it follows is queued or its send is unconfirmed;
 * - a sent envelope in this session replays its original bytes;
 * - a task that already holds the value drops the edit;
 * - otherwise the field's current signed revision must equal the expected one: the receipt of the command it
 *   follows when that one was applied (our own write explains the change), else its own base (nothing changed);
 * - any other change to the line, a lock, lost access or a missing task holds it in Changes not sent.
 */
function* reconcileEdit(
  tx: WriteTransaction,
  services: SyncServices,
  context: CommandContext,
  entry: EditEntry,
  before: ChainEntry | undefined,
  satisfied: Set<string>,
): Task<boolean> {
  const { command, id, state } = entry;
  const name = taskEditField(command);
  const sameSession = entry.session === context.session;
  const [row] = yield* readableRows(tx, command.payload.id);
  const field = row?.target?.fields[name];
  const readable = row ?? (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["page:" + command.payload.pageId]))[0];
  if (!readable) {
    yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [id]);
    return false;
  }
  if (state === "sent" && sameSession && entry.generation === context.generation && !row?.readOnly) return true;
  const finishBefore = function* () {
    if (before?.state === "applied") yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [before.id]);
  };
  if (entry.generation === context.generation && row && !row.readOnly && row.value.key === command.payload.key && taskEditSatisfied(command, row)) {
    satisfied.add(id);
    yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [id]);
    yield* finishBefore();
    return false;
  }
  const base = (entry.wire_command ?? command).base[name];
  const expected = before?.receipt?.outcome === "applied" ? before.receipt.target.fields[name]?.revision : base;
  const exact = typeof expected === "string" && field && revisionBody(expected) === revisionBody(field.revision);
  if (!row || row.readOnly || !field || row.value.key !== command.payload.key || entry.generation !== context.generation || !exact || state === "not_sent") {
    const reason = !row
      ? "task_not_listed"
      : row.readOnly === "locked"
        ? "locked"
        : row.readOnly
          ? "access_changed"
          : state === "not_sent" && entry.reason === "validation"
            ? "validation"
            : "conflicted";
    yield* tx.run(outbox, "UPDATE sync_outbox SET state = 'not_sent', reason = ?, receipt = NULL, receipt_visible = 0, review_values = ? WHERE id = ?", [
      reason,
      JSON.stringify(row ? taskEditReviewValues(row) : {}),
      id,
    ]);
    entry.state = "not_sent";
    yield* finishBefore();
    return false;
  }
  if (sameSession && !before && !entry.effect.task?.after) return true;
  const replacement = { ...command, id: entry.wire_command ? newCommandId(services) : command.id, base: { [name]: field.revision } };
  // Record the line it is rebased onto: if this edit then changes nothing, a check that follows expects that line.
  yield* tx.run(
    outbox,
    `UPDATE sync_outbox SET command = ?, effect = json_set(json_remove(effect, '$.task.after'), '$.task.checked', ?), state = 'queued',
      session = ?, wire_command = NULL, reason = NULL, receipt = NULL, receipt_visible = 0, base_values = ? WHERE id = ?`,
    [JSON.stringify(replacement), row.target?.fields.checked?.revision ?? null, context.session, JSON.stringify({ [name]: field.value }), id],
  );
  yield* finishBefore();
  return true;
}

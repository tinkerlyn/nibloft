import { randomUUID } from "node:crypto";
import { DAY_REMINDERS, TIME_REMINDERS, documentPageReferenceIds, hasDocumentBody, reminderTime, t, type MobilePersonalCommand } from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import * as Y from "yjs";
import { encodeContent } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { pages, users } from "../../db/schema.js";
import { assertUnlocked } from "../../locks.js";
import { assertDocumentBody } from "../../page-types.js";
import { readablePageTitles } from "../../permissions.js";
import { TASK_DATE, findTaskByKey, indexTaskLines, noteTaskChecked, rebuildPageTasks, setTaskChecked, taskKey, taskLines, taskText } from "../../tasks.js";
import { enqueueEffect } from "../commands/effects.js";
import type { CommandContext } from "../commands/handlers.js";
import { CommandConflict, createRevisions, invalidCommand, type Actor } from "../commands/revisions.js";
import type { CheckedCommandOutcome } from "../commands/store.js";
import { taskTargetId } from "./revisions.js";
import { explicitAssignees, taskMentionDirectory, type TaskMentionDirectory } from "./task-assignees.js";
import { deletedPersonalTarget, taskState } from "./targets.js";

type TaskCommand = Extract<MobilePersonalCommand, { type: "task.check" | "task.setDueDate" | "task.setAssignees" }>;
type DueDate = Extract<TaskCommand, { type: "task.setDueDate" }>["payload"];
type Assign = Extract<TaskCommand, { type: "task.setAssignees" }>["payload"];
export type LiveTaskUpdate = { pageId: string; update?: Uint8Array; size: number; version: boolean; author: string };

function directoryFor(db: DbLike, userId: string) {
  const user = db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId)).get()!;
  return taskMentionDirectory(db, user);
}

const assigneeKey = ({ kind, id }: { kind: string; id: string }) => `${kind}:${id}`;
function requestedAssignees(directory: TaskMentionDirectory, line: Y.XmlElement, { userIds, groupIds }: Assign) {
  const mentioned = new Set(
    line
      .toArray()
      .flatMap((node) => (node instanceof Y.XmlElement && node.nodeName === "userMention" ? explicitAssignees(node.getAttributes()).map(assigneeKey) : [])),
  );
  const requested = [
    ...[...new Set(userIds)].map((id) => ({ kind: "user" as const, id })),
    ...[...new Set(groupIds)].map((id) => ({ kind: "group" as const, id })),
  ];
  const additions = requested.filter((assignee) => !mentioned.has(assigneeKey(assignee)));
  return {
    requested,
    additions: additions.map((assignee) => {
      const name = directory.name(assignee);
      if (name === undefined) throw invalidCommand("A person or group cannot be mentioned here.");
      return { ...assignee, name };
    }),
  };
}

function taskPage(tx: DbLike, actor: Actor, secret: string, command: TaskCommand) {
  const { pageId, id, key } = command.payload;
  if (id !== taskTargetId(pageId, key)) throw invalidCommand();
  const page = createRevisions(actor, secret).currentPage(tx, pageId, "editor");
  assertDocumentBody(page);
  assertUnlocked(page);
  if (!hasDocumentBody(page) || page.template) throw deletedPersonalTarget();
  return page;
}

export function recheckTask(app: FastifyInstance, tx: DbLike, actor: Actor, command: TaskCommand, outcome: CheckedCommandOutcome) {
  const page = taskPage(tx, actor, app.config.appSecret, command);
  const { revision } = outcome.outcome === "applied" ? outcome.target : outcome.current;
  if (Number(revision.split(".")[1]) !== page.createdAt.getTime()) throw deletedPersonalTarget();
}

export function applyTask(app: FastifyInstance, ctx: CommandContext, command: TaskCommand, liveUpdates: LiveTaskUpdate[]) {
  const { tx, actor, revisions, now, dependency } = ctx;
  const { pageId, key, id } = command.payload;
  const page = taskPage(tx, actor, app.config.appSecret, command);
  const field = command.type === "task.check" ? "checked" : command.type === "task.setDueDate" ? "dueDate" : "assignees";
  const base = revisions.exactBase(id, field, revisions.bases(command, dependency));

  // Merge any unflushed editor changes with the stored state, including earlier writes in this batch.
  const doc = new Y.Doc();
  try {
    const live = app.collab.documents.get(pageId);
    if (live) Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
    const stored = tx.select({ state: pages.contentState }).from(pages).where(eq(pages.id, pageId)).get()?.state;
    if (stored) Y.applyUpdate(doc, stored);
    const lines = taskLines(doc);
    const tasks = lines.map(({ task }) => task);
    const found = findTaskByKey(tasks, key);
    const current = found && taskKey(found, tasks) === key ? lines[found.position] : undefined;
    if (!current?.line || !current.identity) {
      if (!current && command.type === "task.check") throw deletedPersonalTarget();
      throw new CommandConflict(revisions.project(id, page.createdAt.getTime(), 0, new Map()).snapshot());
    }
    const { task, line, identity } = current;
    const directory = directoryFor(tx, actor.userId);
    const titles = readablePageTitles(tx, actor.userId, task.line ? documentPageReferenceIds(task.line) : []);
    const render = (task: typeof current.task) => taskText(task.line, (id) => titles.has(id), (id) => titles.get(id), directory.canShowMention);
    const text = render(task);
    const before = taskState(revisions, id, page.createdAt, task, identity, text);
    if (base !== before.fieldState(field).revision) throw new CommandConflict(before.snapshot());

    switch (command.type) {
      case "task.check": {
        const { checked, today } = command.payload;
        if (command.payload.text !== text) throw invalidCommand(t("tasks.changed"));
        if (!setTaskChecked(doc, task, checked, today)) throw deletedPersonalTarget();
        break;
      }
      case "task.setDueDate":
        doc.transact(() => setDueDate(line, command.payload));
        break;
      case "task.setAssignees": {
        const requested = requestedAssignees(directory, line, command.payload);
        doc.transact(() => setAssignees(line, requested, actor.userId));
        break;
      }
    }

    const encoded = encodeContent(doc);
    const nextLines = taskLines(doc, encoded.json);
    const next = nextLines[task.position]!;
    if (command.type !== "task.check" && next.identity === identity) return before.snapshot();

    const at = new Date(now);
    const version = app.collab.storeDocument(tx, pageId, encoded, at, actor.userId, { forceVersion: true });
    rebuildPageTasks(tx, pageId, encoded.json, at);
    indexTaskLines(tx, pageId, nextLines);
    // Both indexes already reflect this stored body.
    tx.run(sql`DELETE FROM page_tasks_stale WHERE page_id = ${pageId}`);
    // Match the browser's explicit completion timestamp, including a task that was already checked.
    if (command.type === "task.check") noteTaskChecked(tx, pageId, task.position, command.payload.checked, at);
    enqueueEffect(tx, actor, command.id, { type: "personal_task", pageId });
    liveUpdates.push({
      pageId,
      update: live && Y.encodeStateAsUpdate(doc, Y.encodeStateVector(live)),
      size: encoded.state.byteLength,
      version,
      author: actor.userId,
    });
    return taskState(revisions, id, page.createdAt, next.task, next.identity!, render(next.task)).snapshot();
  } finally {
    doc.destroy();
  }
}

function setDueDate(line: Y.XmlElement, { date, timeZone }: DueDate) {
  if (timeZone !== undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw invalidCommand("Supply the device's time zone.");
    }
  }
  const nodes = line.toArray();
  const index = nodes.findIndex((node) => {
    if (!(node instanceof Y.XmlElement) || node.nodeName !== "dateMention") return false;
    const value = node.getAttribute("date");
    return typeof value === "string" && TASK_DATE.test(value);
  });
  if (index < 0) {
    if (date !== null) appendMentions(line, [{ type: "dateMention", attrs: { id: randomUUID(), date } }]);
    return;
  }
  if (date === null) {
    line.delete(index, 1);
    return;
  }
  const mention = nodes[index] as Y.XmlElement;
  const attrs = mention.getAttributes() as Record<string, unknown>;
  const allowed: readonly number[] = date.includes("T") ? TIME_REMINDERS : DAY_REMINDERS;
  const owner = typeof attrs.remindUser === "string" && attrs.remindUser ? attrs.remindUser : null;
  const offset = typeof attrs.reminder === "number" && owner ? (allowed.includes(attrs.reminder) ? attrs.reminder : 0) : null;
  mention.setAttribute("date", date);
  if (offset === null) {
    for (const key of ["reminder", "remindAt", "remindUser"]) mention.removeAttribute(key);
  } else {
    mention.setAttribute("reminder", offset as unknown as string);
    mention.setAttribute("remindAt", reminderTime(date, offset, timeZone).toISOString());
  }
}

function setAssignees(line: Y.XmlElement, { requested, additions }: ReturnType<typeof requestedAssignees>, actorId: string) {
  const desired = new Set(requested.map(assigneeKey));
  for (const [index, node] of [...line.toArray().entries()].reverse()) {
    if (!(node instanceof Y.XmlElement) || node.nodeName !== "userMention") continue;
    const mentions = explicitAssignees(node.getAttributes());
    const removed = mentions.filter((assignee) => !desired.has(assigneeKey(assignee)));
    if (!removed.length) continue;
    if (removed.length === mentions.length) line.delete(index, 1);
    else for (const { kind } of removed) node.removeAttribute(kind === "user" ? "userId" : "groupId");
  }
  appendMentions(
    line,
    additions.map(({ kind, id, name }) => ({
      type: "userMention",
      attrs: { id: randomUUID(), [kind === "user" ? "userId" : "groupId"]: id, name, by: actorId },
    })),
  );
}

function appendMentions(line: Y.XmlElement, mentions: { type: string; attrs: Record<string, string> }[]) {
  if (!mentions.length) return;
  const items: (Y.XmlElement | Y.XmlText)[] = [];
  const space = () => {
    const text = new Y.XmlText();
    text.insert(0, " ");
    return text;
  };
  const last = line.length ? line.get(line.length - 1) : undefined;
  if (last && (!(last instanceof Y.XmlText) || !/\s$/.test(last.toString()))) items.push(space());
  for (const { type, attrs } of mentions) {
    const mention = new Y.XmlElement(type);
    for (const [key, value] of Object.entries(attrs)) mention.setAttribute(key, value);
    items.push(mention, space());
  }
  line.push(items);
}

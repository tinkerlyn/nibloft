import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { atLeast, REACTION_SIGNS, t, WATCH_NOTICE_KINDS, type DateValue, type Locale, type ReactionSign, type WatchNoticeKind } from "@nibloft/shared";
import { CHANGE_SOURCES, type CellChange } from "@nibloft/shared/row-events";
import { taskColumns } from "@nibloft/shared/task-columns";
import { and, eq, gte, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import { canReadAs, listProperties } from "./databases.js";
import { listComments } from "./comments.js";
import type { Db, DbLike } from "./db/index.js";
import { commentReactions, notifications, pages, users } from "./db/schema.js";
import { announceEvent, type EventHandler, type OtherOffer, type RowOffer, type Wish } from "./event-handlers.js";
import type { PersonalEvent } from "./event-readers.js";
import { getPageRole, historyStart, kept } from "./permissions.js";
import { kindNumber, operationBytes, operationText, sourceNumber } from "./row-changes.js";
import { isOfManyRows } from "./row-operations.js";
import { broughtInto, viewsEntered, viewsShowing, viewsWatched, type WatchersOfView } from "./view-watching.js";
import { isWatching, watchByItself, watcherIds } from "./watching.js";

/**
 * Notices: somebody was given an item, something they watch was changed or commented on, an item came into a view they
 * watch, a comment of theirs got reactions, or a feature for spaces tells them something (feature-notices.ts). How they work, and
 * who is told of what, is in docs/TRACKER_CONTRACTS.md, "Watching and notices".
 *
 * An event (event-handlers.ts) becomes a line for each person who may know of it. The line waits, so that several changes by
 * one person to one item become one notice. Then the rights are asked once more, and it is given (`giveDue`). The waiting is
 * in the table, so a restart changes nothing. The inbox (inbox.ts) asks for the rights again each time it is read.
 */

/** How long a notice waits for more from the same person about the same item. */
export const NOTICE_WAIT = 5 * 60_000;
const LOOK_EVERY = 5_000;
const PORTION = 100;
/** Of one event, how many people in one transaction. */
const TOGETHER = 25;
/** More comments than this by one person in five minutes are counted no further. */
const MAX_COMMENTS = 50;
const KEPT_DONE = 90 * 86_400_000;

type Change<T> = { column: string; before: T | null; after: T | null };

/** What a notice tells, as it is stored. Ids, options and dates: names and titles are read with the rights of the reader. */
export interface NoticeContent {
  /** They are responsible for it now: the column that says so. */
  assigned?: string;
  /** The person who did it added them to those who watch the page. */
  added?: true;
  /** It came into these views, which they watch. */
  entered?: string[];
  status?: Change<string>;
  due?: Change<DateValue>;
  assignee?: { column: string; removed: string[]; added: string[] };
  comments?: string[];
  /** Their own comment, and who gave it which sign. Only what the comment still has is told (`reactionsLeft`). */
  reactions?: { comment: string; by: [userId: string, sign: ReactionSign][] };
  /**
   * They were made responsible by an import, or it brought items into the view in `entered`. One notice for all of its items
   * in a database, and that is its page. `from`: a line of the change record that isn't after the first of them. `items`: how
   * many there were when it was given; of a view, how many were found so far, and
   * `row` is the first of them.
   */
  imported?: { operation: string; from: number; items?: number; row?: string };
  /** An import made them responsible, but they are told of each item. Those with the same text here make one e-mail. */
  batch?: string;
  /**
   * Many rows were changed at once (row-operations.ts), and this is the one notice of it. `items`: how many it says so of, `more`:
   * how many others were changed that they watch. Its page is the database, or for somebody who has a part of it the first item.
   * `varies`: the items don't all have the same value now.
   */
  many?: { items: number; more: number; varies?: true };
  /** An automation or a schedule did it. */
  automatic?: true;
  /** Of a feature for spaces: which kind, and what it says. Nothing else is in such a notice. */
  feature?: { key: string; text: Record<Locale, string> };
}

/** A notice was given, or the last one of a batch. For what brings it to people outside Nibloft: the rights were asked just now. */
export const NOTICE_GIVEN = "notice.given";
export type GivenNotice = {
  userId: string;
  about: ("assigned" | "watched")[];
  /** The kind of a feature, which people switch by itself. */ feature?: string;
} & ({ noticeId: string } | { batch: string });

export const strongest = (content: NoticeContent): WatchNoticeKind | undefined =>
  WATCH_NOTICE_KINDS.find((kind) =>
    kind === "comment"
      ? content.comments?.length
      : kind === "entered"
        ? content.entered?.length
        : kind === "reaction"
          ? content.reactions?.by.length
          : content[kind],
  );

// --- The question, in the transaction of the change ---

interface RowDecision {
  /** Made responsible by this change. */
  assigned: string[];
  watchers: string[];
  /** The columns of the task list at that moment. None if it is no task list. */
  columns: { status?: string; assignee?: string; due?: string };
  automatic: boolean;
  /** It is one of the rows that an import made. `from`: the line of the first of them that was asked about together with it. */
  imported?: { databaseId: string; operation: string; from: number };
  /** An import did it, to a new row or to an old one. */
  batch?: string;
  /** The operation, if it changed many rows at once: or if what an automation did now came of that. */
  many?: string;
  /** Views that the row may have come into: whether it did depends on what each watcher may see. */
  views?: { databaseId: string; of: WatchersOfView[]; made: boolean; importing?: { operation: string; from: number } };
}
interface CommentDecision {
  watchers: string[];
  commentId: string;
}
type Decision = RowDecision | CommentDecision;

/** Nobody did it by hand: also the person in whose name it was done is told, and nobody is named. */
const AUTOMATIC = new Set<string>(["automation", "recurrence", "github"]);
const isAutomatic = ({ source, depth }: Pick<RowOffer, "source" | "depth">) => depth > 0 || AUTOMATIC.has(source);
/** Whoever makes a row in one of these ways watches it. Not the lines of a file, nor what a plugin writes down for them. */
const MADE_BY_HAND = new Set<string>(["web", "ipad", "api", "agent", "button", "copy"]);
/** What the server tidies up because a column changed is nobody's news. */
const SILENT = new Set<string>(["column", "repair", "unknown"]);

const causeQuery = "SELECT actor_id AS actorId, operation, source, depth, cause FROM row_changes WHERE id = ?";
/** What a person did that this is or came of: of an automation, the change that set it off. Null when a time came. */
function beginningOf(tx: DbLike, change: RowOffer): { actorId: string | null; operationId: string } | null {
  if (!isAutomatic(change)) return change;
  let cause = change.causeId;
  for (let step = 0; cause !== null && step < 10; step++) {
    const line = kept<[number], { actorId: string | null; operation: Buffer; source: number; depth: number; cause: number | null }>(tx, causeQuery).get(cause);
    if (!line) return null;
    if (!isAutomatic({ source: CHANGE_SOURCES[line.source]!, depth: line.depth })) return { actorId: line.actorId, operationId: operationText(line.operation) };
    cause = line.cause;
  }
  return null;
}
const doerOf = (tx: DbLike, change: RowOffer): string | null => beginningOf(tx, change)?.actorId ?? null;

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
/** The people added to a person cell and removed from it. */
const peopleIn = (change?: CellChange) => (change && change.slice(0, 2).every(Array.isArray) ? { removed: ids(change[0]), added: ids(change[1]) } : null);

/** What changed with its column (an option or the column was deleted, or got another type) is no news of each item that had it. */
const withItsColumn = (change?: CellChange) => !!change?.[2]?.by;

// Most databases are no task lists: that is known without reading all of their columns.
const declaredQuery = "SELECT 1 FROM database_properties WHERE database_id = ? AND instr(config, '\"task.status\"') LIMIT 1";
// A copy of a page brings its databases along in the same operation: nothing in their record is earlier, and they were added
// here a moment ago. An old database can have an empty record, too, but it has been here for longer.
const earlierQuery = `
  SELECT 1 FROM row_changes WHERE database_id = @databaseId AND id < @changeId
  UNION ALL SELECT 1 FROM row_change_starts WHERE database_id = @databaseId AND since < @at - 60000 LIMIT 1`;

function aboutRows(tx: DbLike) {
  const lists = new Map<string, RowDecision["columns"] | null>();
  const columnsOf = (databaseId: string) => {
    let columns = lists.get(databaseId);
    if (columns === undefined) {
      const list = kept<[string], unknown>(tx, declaredQuery).get(databaseId) ? taskColumns({ properties: listProperties(tx, databaseId) }) : undefined;
      columns = list ? { status: list.status.id, assignee: list.assignee?.id, due: list.due?.id } : null;
      lists.set(databaseId, columns);
    }
    return columns;
  };
  // A duplicated item is a new task. The rows of a copied page with a database in it are not: that database is new, too.
  const copies = new Map<string, boolean>();
  const intoNewDatabase = ({ source, databaseId, changeId, at }: RowOffer) => {
    if (source !== "copy") return false;
    let isNew = copies.get(databaseId);
    if (isNew === undefined)
      copies.set(
        databaseId,
        (isNew = !kept<[{ databaseId: string; changeId: number; at: number }], unknown>(tx, earlierQuery).get({ databaseId, changeId, at })),
      );
    return isNew;
  };

  const ofMany = new Map<string, boolean>();
  const manyOf = (change: RowOffer): string | undefined => {
    const id = beginningOf(tx, change)?.operationId;
    if (id !== undefined && !ofMany.has(id)) ofMany.set(id, isOfManyRows(tx, id));
    return id !== undefined && ofMany.get(id) ? id : undefined;
  };

  const firstLines = new Map<string, number>();
  /** Of an import: its first line in this database that was asked about. */
  const firstOf = ({ databaseId, changeId }: RowOffer) => {
    const from = firstLines.get(databaseId) ?? changeId;
    firstLines.set(databaseId, from);
    return from;
  };

  const watched = new Map<string, ReturnType<typeof viewsWatched>>();
  /** The watched views that this change may have brought the row into, with those who are to be told. */
  const viewsOf = (change: RowOffer, others: (list: string[]) => string[]): (NonNullable<RowDecision["views"]> & { columns: string[] }) | null => {
    const { databaseId, cells, kind, source, operationId } = change;
    let views = watched.get(databaseId);
    if (!views) watched.set(databaseId, (views = viewsWatched(tx, databaseId)));
    if (!views.length) return null;
    const made = kind !== "row.changed";
    const changed = Object.keys(cells ?? {}).filter((id) => !withItsColumn(cells![id]));
    const found = views
      .filter(({ columns }) => made || changed.some((id) => columns.has(id)))
      .map((view) => ({ ...view, users: others(view.users) }))
      .filter(({ users }) => users.length);
    if (!found.length) return null;
    return {
      ...{ databaseId, made, of: found.map(({ id, users }) => ({ id, users })) },
      columns: [...new Set(found.flatMap(({ columns }) => [...columns]))],
      ...(source === "import" ? { importing: { operation: operationId, from: firstOf(change) } } : {}),
    };
  };

  return (change: RowOffer): Wish<Decision> | null => {
    const { kind, source, databaseId, rowId, cells, actorId, at } = change;
    const made = kind === "row.created";
    if ((!made && kind !== "row.changed" && kind !== "row.moved") || SILENT.has(source)) return null;
    if (intoNewDatabase(change)) return null;
    const automatic = isAutomatic(change);
    if (made && actorId && !automatic && MADE_BY_HAND.has(source)) watchByItself(tx, rowId, [actorId], "created", at);
    if (change.quiet) return null;

    let doer: string | null | undefined;
    const others = (list: string[]) => (list.length ? list.filter((id) => id !== (doer === undefined ? (doer = doerOf(tx, change)) : doer)) : []);
    const views = viewsOf(change, others);
    const decision: RowDecision = { assigned: [], watchers: [], columns: {}, automatic };
    const snapshot: string[] = [];
    if (views) {
      const { columns, ...entered } = views;
      decision.views = entered;
      snapshot.push(...columns);
    }
    // Linked from the other side, an item can come into a view. Nothing else of that is told, nor of one that came from another database.
    const columns = source === "other_side" || kind === "row.moved" ? null : columnsOf(databaseId);
    if (columns) {
      const { status, assignee, due } = columns;
      const assigned = !assignee ? [] : made ? ids(change.after[assignee]) : (peopleIn(cells?.[assignee])?.added ?? []);
      if (assigned.length) watchByItself(tx, rowId, assigned, "assigned", at);
      // Of what automations change, only who is responsible and the status is told.
      const told = !made && [status, assignee, automatic ? undefined : due].some((id) => id && cells?.[id] && !withItsColumn(cells[id]));
      Object.assign(decision, { assigned: others(assigned), watchers: told ? others(watcherIds(tx, rowId)) : [], columns });
      if (source === "import") decision.batch = importKey(databaseId, change.operationId);
      if (made && source === "import") decision.imported = { databaseId, operation: change.operationId, from: firstOf(change) };
      if (made && assignee) snapshot.push(assignee);
    }
    if (!decision.assigned.length && !decision.watchers.length && !decision.views) return null;
    const many = manyOf(change);
    if (many) decision.many = many;
    return { decision, snapshot: [...new Set(snapshot)] };
  };
}

const importKey = (databaseId: string, operation: string) => `${databaseId} import ${operation}`;

export const COMMENT_CREATED = "comment.created";
function aboutComments(tx: DbLike) {
  return ({ kind, pageId, actorId, depth, content }: OtherOffer): Wish<Decision> | null => {
    if (kind !== COMMENT_CREATED || !pageId || depth > 0) return null;
    const watchers = watcherIds(tx, pageId).filter((id) => id !== actorId);
    return watchers.length ? { decision: { watchers, commentId: (content as { commentId: string }).commentId } } : null;
  };
}

// --- The delivery: a line for each person who may know of it ---

/** What this person is told of the change. Only from what `forPerson` gave: columns they aren't sent are not in it. */
function contentFor(tx: DbLike, theirs: PersonalEvent, decision: Decision): NoticeContent {
  const { userId, pageId, cells, snapshot } = theirs;
  const watching = isWatching(tx, userId, pageId);
  if ("commentId" in decision) return watching ? { comments: [decision.commentId] } : {};
  const { status, assignee, due } = decision.columns;
  const content: NoticeContent = decision.automatic ? { automatic: true } : {};
  const people = assignee ? peopleIn(cells?.[assignee]) : null;
  if (assignee && decision.assigned.includes(userId) && [...(people?.added ?? []), ...ids(snapshot?.[assignee])].includes(userId)) content.assigned = assignee;
  const { views } = decision;
  if (views) {
    const entered = viewsEntered(
      tx,
      theirs,
      views.databaseId,
      views.of.filter(({ users }) => users.includes(userId)).map(({ id }) => id),
      views.made,
    );
    if (entered.length) content.entered = entered;
  }
  if (!watching) return content;
  const change = <T>(column?: string): Change<T> | undefined => {
    const [before, after] = (column && cells?.[column]) || [];
    return before === undefined ? undefined : { column: column!, before: before as T | null, after: after as T | null };
  };
  if (status && cells?.[status]) content.status = change<string>(status);
  if (due && cells?.[due] && !decision.automatic) content.due = change<DateValue>(due);
  if (assignee && people) content.assignee = { column: assignee, ...people };
  return content;
}

/** The same field changed twice: from what it was at first to what it is at last. */
const joinChange = <T>(old?: Change<T>, next?: Change<T>) => (old && next && old.column === next.column ? { ...next, before: old.before } : (next ?? old));

function joinPeople(old?: NoticeContent["assignee"], next?: NoticeContent["assignee"]) {
  if (!old || !next || old.column !== next.column) return next ?? old;
  const [removed, added] = [new Set(old.removed), new Set(old.added)];
  for (const id of next.removed) if (!added.delete(id)) removed.add(id);
  for (const id of next.added) if (!removed.delete(id)) added.add(id);
  return { column: next.column, removed: [...removed], added: [...added] };
}

function join(old: NoticeContent, next: NoticeContent): NoticeContent {
  const comments = [...new Set([...(old.comments ?? []), ...(next.comments ?? [])])].slice(-MAX_COMMENTS);
  const entered = [...new Set([...(old.entered ?? []), ...(next.entered ?? [])])];
  return {
    assigned: next.assigned ?? old.assigned,
    ...(old.added || next.added ? { added: true as const } : {}),
    ...(entered.length ? { entered } : {}),
    status: joinChange(old.status, next.status),
    due: joinChange(old.due, next.due),
    assignee: joinPeople(old.assignee, next.assignee),
    ...(comments.length ? { comments } : {}),
    ...((next.batch ?? old.batch) ? { batch: next.batch ?? old.batch } : {}),
    ...(next.automatic ? { automatic: true as const } : {}),
  };
}

/** Writes down what this person is told of an event, if that is anything. */
function note(tx: DbLike, theirs: PersonalEvent, decision: Decision) {
  const content = contentFor(tx, theirs, decision);
  const { userId } = theirs;
  const actorId = content.automatic ? null : theirs.actorId;
  const views = "assigned" in decision && content.entered ? decision.views : undefined;
  if (views?.importing) {
    const about = { ...views.importing, databaseId: views.databaseId };
    content.entered = content.entered!.filter((view) => !noteImportInto(tx, { ...theirs, actorId }, content.automatic, view, about));
  }
  if (!strongest(content)) return;
  const imported = "imported" in decision && content.assigned ? decision.imported : undefined;
  // Whoever has only a part of the database is told of each item: how many there are in all isn't for them.
  if (imported && readsWhole(tx, userId, imported.databaseId)) return noteImport(tx, theirs, actorId, content, imported);
  if (content.assigned && "batch" in decision && decision.batch) content.batch = decision.batch;
  addToLine(tx, { ...theirs, actorId }, content, "assigned" in decision ? decision.many : undefined);
}

type AboutPage = Pick<PersonalEvent, "userId" | "pageId" | "actorId" | "at">;

/** Somebody was added to those who watch a page. Called in the transaction in which they were. */
export const noteAdded = (tx: DbLike, about: AboutPage) => addToLine(tx, about, { added: true });

/**
 * Somebody gave a comment of this person a sign. All reactions to one comment are one notice until it is read, whoever they
 * are of. A sign that was told of once isn't told again when it is taken back and given anew.
 */
export function noteReaction(tx: DbLike, { userId, pageId, actorId, at }: AboutPage & { actorId: string }, comment: string, sign: ReactionSign) {
  if (!mayKnow(tx, userId, pageId, at)) return;
  const groupKey = `${comment} reactions`;
  const lines = tx
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.pageId, pageId), eq(notifications.groupKey, groupKey)))
    .all();
  // As in `addToLine`: a line from an earlier stay won't be given or shown.
  const known = lines.filter(({ createdAt }) => mayKnow(tx, userId, pageId, createdAt.getTime()));
  for (const { id, deliveredAt } of lines)
    if (!deliveredAt && !known.some((line) => line.id === id)) tx.delete(notifications).where(eq(notifications.id, id)).run();
  if (known.some(({ content }) => content.reactions?.by.some(([who, what]) => who === actorId && what === sign))) return;
  const open = known.find(({ deliveredAt }) => !deliveredAt) ?? known.find(({ readAt, doneAt }) => !readAt && !doneAt);
  const by: [string, ReactionSign][] = [...(open?.content.reactions?.by ?? []), [actorId, sign]];
  const content: NoticeContent = { reactions: { comment, by } };
  if (open) tx.update(notifications).set({ content, actorId }).where(eq(notifications.id, open.id)).run();
  else
    tx.insert(notifications)
      .values({
        ...{ id: randomUUID(), userId, kind: "reaction", pageId, actorId, content, groupKey },
        ...{ createdAt: new Date(at), readyAt: new Date(at + NOTICE_WAIT) },
      })
      .run();
}

/** A feature tells somebody something. Of several that wait under one `groupKey`, the last is given, when the first would have been. */
export function noteFeature(tx: DbLike, { userId, pageId, actorId, at }: AboutPage, content: NoticeContent, groupKey: string) {
  if (!mayKnow(tx, userId, pageId, at)) return;
  const waiting = tx
    .select({ id: notifications.id, createdAt: notifications.createdAt })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.groupKey, groupKey), isNull(notifications.deliveredAt)))
    .get();
  // As in `addToLine`: a line from an earlier stay won't be given.
  if (waiting && mayKnow(tx, userId, pageId, waiting.createdAt.getTime())) {
    tx.update(notifications).set({ content, actorId }).where(eq(notifications.id, waiting.id)).run();
    return;
  }
  if (waiting) tx.delete(notifications).where(eq(notifications.id, waiting.id)).run();
  tx.insert(notifications)
    .values({
      ...{ id: randomUUID(), userId, kind: "feature", pageId, actorId, content, groupKey },
      ...{ createdAt: new Date(at), readyAt: new Date(at + NOTICE_WAIT) },
    })
    .run();
}

/** The lines of one person about the rows of one operation have keys that begin with this. They wait side by side, and are given as one (`giveMany`). */
const MANY = "many ";
/** With the id of the operation. */
const MANY_LENGTH = MANY.length + 36;

/** Adds to the line that waits for more of the same, or begins one. `many`: the operation, if it changed many rows. */
function addToLine(tx: DbLike, { userId, pageId, actorId, at }: AboutPage, content: NoticeContent, many?: string) {
  const kind = strongest(content)!;
  // Comments and changes apart: a notice is about one or the other.
  const groupKey = [
    ...(many ? [`${MANY}${many}`] : []),
    pageId,
    content.automatic ? "automatic" : (actorId ?? "nobody"),
    content.comments ? "comments" : "changes",
  ].join(" ");
  const waiting = tx
    .select({ id: notifications.id, content: notifications.content, createdAt: notifications.createdAt })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.groupKey, groupKey), isNull(notifications.deliveredAt)))
    .get();
  // What waits from an earlier stay in their project won't be given, and mustn't take this along.
  if (waiting && !mayKnow(tx, userId, pageId, waiting.createdAt.getTime())) tx.delete(notifications).where(eq(notifications.id, waiting.id)).run();
  else if (waiting) {
    const joined = join(waiting.content, content);
    tx.update(notifications)
      .set({ content: joined, kind: strongest(joined) })
      .where(eq(notifications.id, waiting.id))
      .run();
    return;
  }
  tx.insert(notifications)
    .values({ id: randomUUID(), userId, kind, pageId, actorId, content, groupKey, createdAt: new Date(at), readyAt: new Date(at + NOTICE_WAIT) })
    .run();
}

const readsWhole = (db: DbLike, userId: string, databaseId: string) => canReadAs(db, userId).grants(databaseId) === true;

/** One line for all that an import gives somebody. How many items it is about is counted when it is given. */
function noteImport(
  tx: DbLike,
  { userId, at }: PersonalEvent,
  actorId: string | null,
  content: NoticeContent,
  { databaseId, operation, from }: NonNullable<RowDecision["imported"]>,
) {
  const groupKey = importKey(databaseId, operation);
  // Given already, it has counted this item too: the rows were all there before the first of them was delivered.
  const own = and(eq(notifications.userId, userId), eq(notifications.groupKey, groupKey));
  const known =
    tx
      .select()
      .from(notifications)
      .where(and(own, isNull(notifications.deliveredAt)))
      .get() ??
    tx
      .select()
      .from(notifications)
      .where(and(own, gte(notifications.deliveredAt, new Date(at))))
      .get();
  if (known) {
    const { imported } = known.content;
    if (known.deliveredAt || !imported || imported.from <= from) return;
    tx.update(notifications)
      .set({ content: { ...known.content, imported: { ...imported, from } } })
      .where(eq(notifications.id, known.id))
      .run();
    return;
  }
  tx.insert(notifications)
    .values({
      ...{ id: randomUUID(), userId, kind: "assigned", pageId: databaseId, actorId, groupKey },
      ...{ content: { ...content, imported: { operation, from } }, createdAt: new Date(at), readyAt: new Date(at + NOTICE_WAIT) },
    })
    .run();
}

/**
 * One line for all that an import brings into a view. They are counted one by one, as each is looked at with this person's
 * rights. False: the line was given as that of a single item, so this one needs its own.
 */
function noteImportInto(
  tx: DbLike,
  { userId, pageId, actorId, at }: AboutPage,
  automatic: true | undefined,
  view: string,
  { databaseId, operation, from }: { databaseId: string; operation: string; from: number },
): boolean {
  const groupKey = `${importKey(databaseId, operation)} ${view}`;
  // One that was given meanwhile goes on counting, and isn't told again.
  const known = tx
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.groupKey, groupKey)))
    .get();
  if (known) {
    const { imported } = known.content;
    if (!imported) return false;
    tx.update(notifications)
      .set({ content: { ...known.content, imported: { ...imported, from: Math.min(imported.from, from), items: (imported.items ?? 0) + 1 } } })
      .where(eq(notifications.id, known.id))
      .run();
    return true;
  }
  tx.insert(notifications)
    .values({
      ...{ id: randomUUID(), userId, kind: "entered", pageId: databaseId, actorId, groupKey },
      ...{ content: { entered: [view], imported: { operation, from, items: 1, row: pageId }, ...(automatic ? { automatic } : {}) } },
      ...{ createdAt: new Date(at), readyAt: new Date(at + NOTICE_WAIT) },
    })
    .run();
  return true;
}

export const noticeHandler: EventHandler<Decision> = {
  name: "notices",
  label: () => t("reminders.title"),
  reach: "inside",
  rows: aboutRows,
  others: aboutComments,
  deliver({ decision, once, forPerson }) {
    const [assigned, views] = "assigned" in decision ? [decision.assigned, decision.views?.of ?? []] : [[], []];
    const people = [...new Set([...assigned, ...decision.watchers, ...views.flatMap(({ users }) => users)])];
    for (let from = 0; from < people.length; from += TOGETHER)
      once(`people-${from}`, (tx) => {
        for (const userId of people.slice(from, from + TOGETHER)) {
          const theirs = forPerson(userId);
          if (theirs) note(tx, theirs, decision);
        }
      });
  },
};

// --- Giving it, after the wait ---

/** Whether this person may know now of what happened to the page then. */
export function mayKnow(db: DbLike, userId: string, pageId: string, at: number): boolean {
  const start = knownSince(db, userId, pageId);
  return start !== null && at >= start;
}

/** From when on this person may know now of what happened to the page. Null: of nothing. */
export const knownSince = (db: DbLike, userId: string, pageId: string) =>
  atLeast(getPageRole(db, userId, pageId), "viewer") ? historyStart(db, userId, pageId) : null;

/** Of these comments, those that are still there and that this person has no mention or reply for: that notice says it already. */
export function untoldComments(db: DbLike, userId: string, pageId: string, commentIds: string[]) {
  if (!commentIds.length) return [];
  const told = new Set(
    db
      .all<{ id: string }>(
        sql`SELECT comment_id AS id FROM comment_notifications WHERE user_id = ${userId} AND comment_id IN (SELECT value FROM json_each(${JSON.stringify(commentIds)}))`,
      )
      .map(({ id }) => id),
  );
  return listComments(db, { userId, ids: commentIds }).flatMap((found) => (found.pageId === pageId && !told.has(found.row.id) ? [found.row] : []));
}

/** Their comment, if they are still given it, and those of these reactions that it still has. */
export function reactionsLeft(db: DbLike, userId: string, pageId: string, { comment, by }: NonNullable<NoticeContent["reactions"]>) {
  const [found] = listComments(db, { userId, ids: [comment] });
  if (found?.pageId !== pageId) return null;
  const there = db.select().from(commentReactions).where(eq(commentReactions.commentId, comment)).all();
  const has = new Set(there.map((one) => `${one.userId} ${one.sign}`));
  const left = by.filter(([who, sign]) => has.has(`${who} ${sign}`));
  if (!left.length) return null;
  const signs = REACTION_SIGNS.flatMap((sign) => {
    const people = left.flatMap(([who, what]) => (what === sign ? [who] : []));
    return people.length ? [{ sign, people }] : [];
  });
  return { comment: found.row, by: left, signs };
}

/** The rows of an import that are still there and still this person's. */
const importedQuery = `
  SELECT count(*) AS items, min(p.id) AS one FROM row_changes c JOIN pages p ON p.id = c.row_id
  WHERE c.database_id = ? AND c.id >= ? AND c.operation = ? AND c.kind = ${kindNumber("row.created")} AND p.parent_id = c.database_id
    AND p.deleted_at IS NULL AND EXISTS (SELECT 1 FROM json_each(p.props, '$."' || ? || '"') WHERE value = ?)`;

/** What an import did to the rows that are still there, the last first: what it changed in them, or null if it made them. */
const touchedQuery = `
  SELECT c.row_id AS rowId, c.cells FROM row_changes c JOIN pages p ON p.id = c.row_id
  WHERE c.database_id = ? AND c.id >= ? AND c.operation = ? AND c.source = ${sourceNumber("import")}
    AND c.kind IN (${kindNumber("row.created")}, ${kindNumber("row.changed")}) AND p.parent_id = c.database_id AND p.deleted_at IS NULL ORDER BY c.id DESC`;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

type Left = { pageId: string; content: NoticeContent };

/** Whether a feature may still tell this person of this page, and they want it: `FeatureNotices.isWanted`. */
export type FeatureWanted = (db: DbLike, userId: string, pageId: string, key: string, channel?: "inbox" | "email") => boolean;

/** What is left to tell once the wait is over: nothing that was undone meanwhile, nor of what they stopped watching. */
function leftToTell(tx: DbLike, line: typeof notifications.$inferSelect, wanted: FeatureWanted): Left | null {
  const { userId, pageId, content } = line;
  const account = tx.select({ disabled: users.disabled }).from(users).where(eq(users.id, userId)).get();
  if (!account || account.disabled || !mayKnow(tx, userId, pageId, line.createdAt.getTime())) return null;
  if (content.feature) return wanted(tx, userId, pageId, content.feature.key) ? { pageId, content } : null;
  if (content.reactions) {
    const still = reactionsLeft(tx, userId, pageId, content.reactions);
    return still && { pageId, content: { reactions: { comment: still.comment.id, by: still.by } } };
  }
  const left: NoticeContent = content.automatic ? { automatic: true } : {};
  const { imported, assigned } = content;
  if (imported && assigned) {
    const { items, one } = kept<[string, number, Buffer, string, string], { items: number; one: string | null }>(tx, importedQuery).get(
      pageId,
      imported.from,
      operationBytes(imported.operation),
      assigned,
      userId,
    )!;
    // A single item is a notice of that item, like any other.
    return !one
      ? null
      : items === 1
        ? { pageId: one, content: { ...left, assigned } }
        : { pageId, content: { ...left, assigned, imported: { ...imported, items } } };
  }
  if (imported) {
    const view = content.entered?.[0];
    if (!view || !imported.row) return null;
    const { from, operation, row } = imported;
    // Counted again, with their rights of this moment: some may be out of the view, in the trash, or not theirs to know of.
    const lines = kept<[string, number, Buffer], { rowId: string; cells: string | null }>(tx, touchedQuery).all(pageId, from, operationBytes(operation));
    const there = broughtInto(tx, userId, pageId, view, lines);
    const items = Math.min(there.length, imported.items ?? 0);
    if (items === 1) return { pageId: there.includes(row) ? row : there[0]!, content: { ...left, entered: [view] } };
    return items ? { pageId, content: { ...left, entered: [view], imported: { ...imported, items } } } : null;
  }
  const entered = content.entered?.length ? viewsShowing(tx, userId, pageId, content.entered) : [];
  if (entered.length) left.entered = entered;
  if (assigned) {
    const cells = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, pageId)).get()?.props as Record<string, unknown> | null | undefined;
    if (ids(cells?.[assigned]).includes(userId)) {
      left.assigned = assigned;
      if (content.batch) left.batch = content.batch;
    }
  }
  if (!isWatching(tx, userId, pageId)) return { pageId, content: left };
  if (content.added) left.added = true;
  const { status, due, assignee } = content;
  if (status && !same(status.before, status.after)) left.status = status;
  if (due && !same(due.before, due.after)) left.due = due;
  if (assignee?.added.length || assignee?.removed.length) left.assignee = assignee;
  const untold = untoldComments(tx, userId, pageId, content.comments ?? []);
  if (untold.length) left.comments = untold.map(({ id }) => id);
  return { pageId, content: left };
}

function give(tx: DbLike, line: typeof notifications.$inferSelect, now: number, wanted: FeatureWanted) {
  const left = leftToTell(tx, line, wanted);
  const kind = left && strongest(left.content);
  const own = eq(notifications.id, line.id);
  if (!kind) tx.delete(notifications).where(own).run();
  else
    tx.update(notifications)
      .set({ ...left, kind, deliveredAt: new Date(now) })
      .where(own)
      .run();
  const { userId, content } = line;
  const pageId = left?.pageId ?? line.pageId;
  const feature = content.feature && { feature: content.feature.key };
  if (kind && !left.content.batch) announceGiven(tx, line.id, pageId, { noticeId: line.id, userId, about: aboutWhat(left.content), ...feature });
  // The last one speaks for all of them, whether it is given itself or not.
  if (
    content.batch &&
    !tx.get(sql`SELECT 1 FROM notifications WHERE user_id = ${userId} AND delivered_at IS NULL AND content ->> '$.batch' = ${content.batch} LIMIT 1`)
  )
    announceGiven(tx, line.id, null, { batch: content.batch, userId, about: ["assigned"], ...feature });
}

const announceGiven = (tx: DbLike, lineId: string, pageId: string | null, given: GivenNotice) =>
  // A mail that can't be sent mustn't hold up those of others, nor those about something else.
  announceEvent(tx, { kind: NOTICE_GIVEN, pageId, order: `notice ${lineId}`, content: given });

/**
 * A person and an operation that changed many rows, whose lines have all waited long enough: also for what automations did because of
 * it. Not while some of its rows are still on their way.
 */
const dueManyQuery = `
  SELECT user_id AS userId, substr(group_key, 1, ${MANY_LENGTH}) AS key FROM notifications
  WHERE delivered_at IS NULL AND group_key >= '${MANY}' AND group_key < 'many!'
  GROUP BY 1, 2
  HAVING (max(ready_at) <= @now OR min(ready_at) > @now + ${NOTICE_WAIT})
    AND NOT EXISTS (SELECT 1 FROM event_deliveries d JOIN events e ON e.id = d.event_id
      WHERE d.handler = 'notices' AND d.state = 'waiting' AND d.next_at <= @now + 60000
        AND e.content ->> '$.operationId' = substr(key, ${MANY.length + 1}))
  LIMIT 1`;
type DueMany = { userId: string; key: string };
const linesOfMany = ({ userId, key }: DueMany) =>
  and(eq(notifications.userId, userId), isNull(notifications.deliveredAt), gte(notifications.groupKey, `${key} `), lt(notifications.groupKey, `${key}!`));

/**
 * Of the lines about the rows of one operation makes one notice. Each is looked at first like any other, so nothing is counted that
 * this person may not know of, doesn't watch any more, or that was undone. What is left of a single item is told as always.
 */
function giveMany(tx: DbLike, due: DueMany, now: number, wanted: FeatureWanted) {
  const lines = tx
    .select()
    .from(notifications)
    .where(linesOfMany(due))
    .orderBy(notifications.createdAt, sql`rowid`)
    .all();
  const left = lines.flatMap((line) => {
    const found = leftToTell(tx, line, wanted);
    const kind = found && strongest(found.content);
    return kind ? [{ ...found, kind, line }] : [];
  });
  const items = new Set(left.map(({ pageId }) => pageId));
  if (items.size < 2) {
    for (const line of lines) give(tx, line, now, wanted);
    return;
  }
  const kind = WATCH_NOTICE_KINDS.find((one) => left.some((line) => line.kind === one))!;
  const told = left.filter((line) => line.kind === kind);
  const [first] = told as [(typeof told)[number]];
  const count = new Set(told.map(({ pageId }) => pageId)).size;
  const { assigned, status, due: date, assignee } = first.content;
  const varies = told.some(({ content }) => !same(content.status?.after, status?.after) || !same(content.due?.after, date?.after));
  const content: NoticeContent = {
    many: { items: count, more: items.size - count, ...(varies && { varies }) },
    ...(kind === "assigned" && { assigned }),
    ...(kind === "entered" && { entered: [...new Set(told.flatMap((line) => line.content.entered ?? []))] }),
    // What each was before is its own.
    ...(kind === "status" && { status: { ...status!, before: null } }),
    ...(kind === "due" && { due: { ...date!, before: null } }),
    ...(kind === "assignee" && { assignee }),
    ...(left.every((line) => line.content.automatic) && { automatic: true as const }),
  };
  const databases = tx
    .selectDistinct({ id: pages.parentId })
    .from(pages)
    .where(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify([...items])}))`)
    .all();
  const databaseId = databases.length === 1 ? databases[0]!.id : null;
  const pageId = databaseId && readsWhole(tx, due.userId, databaseId) ? databaseId : first.pageId;
  const actorId = left.find((line) => !line.content.automatic)?.line.actorId ?? null;
  const { id } = first.line;
  tx.delete(notifications)
    .where(and(linesOfMany(due), ne(notifications.id, id)))
    .run();
  tx.update(notifications)
    .set({ content, kind, pageId, actorId, deliveredAt: new Date(now) })
    .where(eq(notifications.id, id))
    .run();
  const about = new Set(left.flatMap((line) => aboutWhat(line.content)));
  announceGiven(tx, id, pageId, { noticeId: id, userId: due.userId, about: (["assigned", "watched"] as const).filter((one) => about.has(one)) });
}

/** Which of the kinds that people choose from (`ACCOUNT_EMAIL_KINDS`) a notice belongs to: both, if it tells of both. That of a feature to none. */
export function aboutWhat({ assigned, feature: _, ...others }: NoticeContent): GivenNotice["about"] {
  return [...(assigned ? ["assigned" as const] : []), ...(strongest(others) ? ["watched" as const] : [])];
}

/** Gives a portion of the notices that have waited long enough. Returns whether there may be more. */
function giveDue(db: Db, now: number, log: Log, wanted: FeatureWanted): boolean {
  return db.transaction(
    (tx) => {
      const many = kept<[{ now: number }], DueMany>(tx, dueManyQuery).get({ now });
      if (many) {
        try {
          tx.transaction((step) => giveMany(step, many, now, wanted));
        } catch (err) {
          log.error({ err }, "Couldn't give the notice of a change of many rows");
          tx.update(notifications)
            .set({ readyAt: new Date(now + NOTICE_WAIT) })
            .where(linesOfMany(many))
            .run();
        }
        return true;
      }
      const due = tx
        .select()
        .from(notifications)
        .where(
          and(
            isNull(notifications.deliveredAt),
            sql`NOT (${notifications.groupKey} >= ${MANY} AND ${notifications.groupKey} < 'many!')`,
            // The second: the clock was ahead when it was written.
            sql`(${notifications.readyAt} <= ${now} OR ${notifications.readyAt} > ${now + NOTICE_WAIT})`,
            // After a stop, what was done in the same minutes may still be on its way, and joins the line first. Not for one
            // that failed several times: that is tried again much later.
            sql`NOT EXISTS (SELECT 1 FROM event_deliveries d JOIN events e ON e.id = d.event_id
              WHERE d.handler = ${noticeHandler.name} AND d.stream = ${notifications.pageId} AND d.state = 'waiting'
                AND d.next_at <= ${now + 60_000} AND e.at <= ${notifications.readyAt})`,
          ),
        )
        .orderBy(notifications.readyAt)
        .limit(PORTION)
        .all();
      for (const line of due) {
        try {
          tx.transaction((step) => give(step, line, now, wanted));
        } catch (err) {
          log.error({ err }, "Couldn't give a notice");
          // The others mustn't wait for it.
          tx.update(notifications)
            .set({ readyAt: new Date(now + NOTICE_WAIT) })
            .where(eq(notifications.id, line.id))
            .run();
        }
        // All rows of the import are looked at once more: others get their turn before the next.
        if (line.content.imported && line.content.entered) return true;
      }
      return due.length === PORTION;
    },
    { behavior: "immediate" },
  );
}

type Log = { error: (obj: unknown, msg?: string) => void };

/** Looks every few seconds for notices whose wait is over. */
export function createNotices(db: Db, log: Log, wanted: FeatureWanted) {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let working: Promise<void> | undefined;
  const work = async (now: number) => {
    while (!stopped && giveDue(db, now, log, wanted)) await nextTurn();
  };
  /** `now`: for tests. */
  const tick = (now = Date.now()) => (working ??= work(now).finally(() => (working = undefined)));
  // Bound to the start of the server, not to whatever request it runs beside.
  const look = AsyncResource.bind(() => void tick().catch((err) => log.error({ err }, "Couldn't give notices")));
  return {
    tick,
    start() {
      look();
      timer = setInterval(look, LOOK_EVERY).unref();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await working?.catch(() => undefined);
    },
  };
}
export type Notices = ReturnType<typeof createNotices>;

/** Deletes notices that were done 90 days ago. Called every hour. */
export const cleanNotices = (db: DbLike, now = Date.now()) =>
  db
    .delete(notifications)
    .where(and(isNotNull(notifications.doneAt), lt(notifications.doneAt, new Date(now - KEPT_DONE))))
    .run().changes;

import {
  DEVICE_NOTICES,
  NOTICE_COUNT_MAX,
  NOTICES_READ,
  noticeState,
  type DatabaseProperty,
  type DeviceNotice,
  type DeviceNoticePage,
  type Locale,
  type Notice,
  type NoticeGroup,
  type NoticeList,
  type NoticeOption,
  type NoticesAnswer,
} from "@nibloft/shared";
import { and, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { withoutTokenScope } from "./api-tokens.js";
import { commentNames, commentTexts, type CommentRow } from "./comments.js";
import { canReadAs, listProperties, readableColumns } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { commentNotifications, notifications, pageMentions, pages, reminders } from "./db/schema.js";
import { itemMarks } from "./item-links.js";
import { listPageMentions } from "./mentions.js";
import { knownTo, narrowedToRow } from "./narrowing.js";
import { knownSince, reactionsLeft, strongest, untoldComments, type NoticeContent } from "./notices.js";
import { historyStarts, pageReader, pageRolesForReaders, projectSharedWith } from "./permissions.js";
import { listReminders } from "./reminders.js";
import { viewFor } from "./view-watching.js";
import { listNotifications } from "./routes/comments.js";

/**
 * The inbox: every notice of a person in one list, by page. Four tables hold them. The notices of watching are in
 * `notifications`; mentions, replies and reminders stayed in the tables they were in before, which the iPad and its pushes
 * read, too. That they are done is where the iPad notes it, so it is the same on both.
 *
 * Whoever lost access isn't told that there is a notice: it isn't counted either. It comes back with the access.
 */

const EXCERPT = 200;

type Source = "watch" | "comment" | "mention" | "reminder";
interface Line {
  source: Source;
  id: string;
  pageId: string;
  /** When it was given; of a reminder, when it is due. */
  came: number;
  /** When it came, or came back. */
  at: number;
  /** When what it tells of happened. */
  since: number;
  readAt: number | null;
  laterUntil: number | null;
  doneAt: number | null;
}

const IS: Record<NoticeList, ReturnType<typeof sql>> = {
  open: sql`doneAt IS NULL AND coalesce(laterUntil, 0) <= now`,
  later: sql`doneAt IS NULL AND laterUntil > now`,
  done: sql`doneAt IS NOT NULL`,
};
const ORDER: Record<NoticeList, ReturnType<typeof sql>> = { open: sql`at DESC`, later: sql`laterUntil`, done: sql`doneAt DESC` };
/**
 * What a device keeps. It works out by itself what is open and what waits for later, so the time of the question doesn't
 * decide what it is sent. It has the reminders that aren't done already.
 */
const FOR_DEVICE: Record<"live" | "done", Selection> = {
  live: { is: sql`doneAt IS NULL AND source <> 'reminder'`, order: sql`max(came, coalesce(laterUntil, 0)) DESC` },
  done: { is: sql`doneAt IS NOT NULL`, order: sql`doneAt DESC`, notDue: true },
};
/** `notDue`: with the reminders whose time hasn't come. */
type Selection = Record<"is" | "order", ReturnType<typeof sql>> & { notDue?: true };

/** What a person has in one of the lists, without what it says, on the pages they can read now. */
function linesIn(db: DbLike, userId: string, list: NoticeList, now: number, onlyUnread = false): Line[] {
  const is = onlyUnread ? sql`${IS[list]} AND (readAt IS NULL OR laterUntil IS NOT NULL)` : IS[list];
  return linesOf(db, userId, { is, order: ORDER[list] }, now);
}

function linesOf(db: DbLike, userId: string, { is, order, notDue }: Selection, now: number): Line[] {
  const portion = (from: number) =>
    db.all<Line>(sql`
    WITH every AS (
      SELECT 'watch' AS source, id, page_id AS pageId, delivered_at AS came, created_at AS since, read_at AS readAt, later_until AS laterUntil, done_at AS doneAt
        FROM notifications WHERE user_id = ${userId} AND delivered_at IS NOT NULL
      UNION ALL
      SELECT 'comment', n.id, t.page_id, n.created_at, c.created_at, n.read_at, n.later_until, d.dismissed_at
        FROM comment_notifications n JOIN comments c ON c.id = n.comment_id JOIN comment_threads t ON t.id = c.thread_id
        LEFT JOIN mobile_personal_notification_dismissals d ON d.user_id = n.user_id AND d.notification_id = n.id
        WHERE n.user_id = ${userId}
      UNION ALL
      SELECT 'mention', m.id, m.page_id, m.created_at, m.created_at, m.read_at, m.later_until, d.dismissed_at
        FROM page_mentions m LEFT JOIN mobile_personal_notification_dismissals d ON d.user_id = m.user_id AND d.notification_id = m.id
        WHERE m.user_id = ${userId}
      UNION ALL
      SELECT 'reminder', id, page_id, remind_at, remind_at, NULL, later_until, dismissed_at
        FROM reminders WHERE user_id = ${userId} ${notDue ? sql`` : sql`AND remind_at <= ${now}`}
    ), timed AS (
      SELECT source, id, pageId, came, since, readAt, laterUntil, doneAt, ${now} AS now, CASE WHEN laterUntil <= ${now} THEN max(laterUntil, came) ELSE came END AS at FROM every
    )
    SELECT source, id, pageId, came, at, since, readAt, laterUntil, doneAt FROM timed
    WHERE ${is}
    ORDER BY ${order}, id LIMIT ${NOTICES_READ} OFFSET ${from}`);
  const found: Line[] = [];
  const start = historyStarts(db, userId);
  // A date in the text is a present one. All else tells of something that happened, which can be from before the page came to them.
  const isTheirs = ({ source, pageId, since }: Line) => source === "reminder" || since >= (start(pageId) ?? Infinity);
  // Those on pages that they can't read any more take nobody's place, up to a limit.
  for (let round = 0; round < 10 && found.length < NOTICES_READ; round++) {
    const lines = portion(round * NOTICES_READ);
    const canRead = pageReader(
      db,
      userId,
      lines.map(({ pageId }) => pageId),
    );
    found.push(...lines.filter((line) => canRead(line.pageId) && isTheirs(line)));
    if (lines.length < NOTICES_READ) break;
  }
  return found.slice(0, NOTICES_READ);
}

/** What a feature said. A language that came to Nibloft after it was written down gets the English. */
const featureText = ({ text }: NonNullable<NoticeContent["feature"]>, locale: Locale) => (text as Partial<Record<Locale, string>>)[locale] ?? text.en;

/** Reads what the notices of watching say, each with the rights of this moment. Null: nothing that this person may know. */
function watchNotices(db: DbLike, userId: string, locale: Locale) {
  const known = knownTo(db, userId);
  const canRead = canReadAs(db, userId);
  const whole = new Map<string, DatabaseProperty[]>();
  const columnsOfAll = (databaseId: string) => {
    let columns = whole.get(databaseId);
    if (!columns) whole.set(databaseId, (columns = readableColumns(db, databaseId, listProperties(db, databaseId), canRead)));
    return columns;
  };
  const columnsOf = (rowId: string) => {
    const row = db
      .select({ databaseId: pages.parentId })
      .from(pages)
      .where(and(eq(pages.id, rowId), eq(pages.kind, "row")))
      .get();
    const databaseId = row?.databaseId;
    // Of many items at once: the page is their database.
    if (!databaseId) return canRead.grants(rowId) === true ? columnsOfAll(rowId) : [];
    if (canRead.grants(databaseId) !== true) {
      const role = pageRolesForReaders(db, [userId], [rowId])(userId, rowId);
      return role ? narrowedToRow(db, userId, databaseId, rowId, role, { canRead }).properties : [];
    }
    return columnsOfAll(databaseId);
  };
  const byRow = new Map<string, Map<string, DatabaseProperty>>();
  const since = new Map<string, number | null>();
  const views = new Map<string, NonNullable<Notice["views"]>>();
  /** Those of these views that they can open now, with their names. */
  const viewsNamed = (ids: string[]) =>
    ids.flatMap((id) => {
      let view = views.get(id);
      if (!view) {
        const found = viewFor(db, userId, id);
        views.set(id, (view = found ? [{ id, name: found.name }] : []));
      }
      return view;
    });
  const people = new Map<string, string | undefined>();
  const names = (ids: string[]) => {
    const asked = ids.filter((id) => !people.has(id) && (!known || known.has(id)));
    if (asked.length) {
      const found = commentNames(db, asked);
      for (const id of asked) people.set(id, found.get(id)?.name);
    }
    return ids.flatMap((id) => people.get(id) ?? []);
  };

  /** Whoever can read the page sees in a comment who wrote it and whom it names, and who gave it a sign. */
  const excerptOf = (comment: CommentRow) => commentTexts(db, userId, [comment], { fit: (text) => text.slice(0, EXCERPT) })[0]!;

  return (line: Line, stored: { content: NoticeContent; actorId: string | null }): (Partial<Notice> & Pick<Notice, "kind" | "actorName">) | null => {
    const { content, actorId } = stored;
    if (!since.has(line.pageId)) since.set(line.pageId, knownSince(db, userId, line.pageId));
    const start = since.get(line.pageId)!;
    if (start === null || line.since < start) return null;
    if (content.reactions) {
      const left = reactionsLeft(db, userId, line.pageId, content.reactions);
      if (!left) return null;
      const givers = commentNames(
        db,
        left.by.map(([id]) => id),
      );
      const last = left.by.at(-1)![0];
      return {
        kind: "reaction",
        actorName: givers.get(last)?.name ?? null,
        comment: { threadId: left.comment.threadId, excerpt: excerptOf(left.comment), count: 1 },
        reactions: { people: givers.size, signs: left.signs.map(({ sign, people: ids }) => ({ sign, names: ids.flatMap((id) => givers.get(id)?.name ?? []) })) },
      };
    }
    if (content.comments) {
      const comments = untoldComments(db, userId, line.pageId, content.comments);
      const last = comments.at(-1);
      if (!last) return null;
      const author = commentNames(db, [last.authorId]).get(last.authorId);
      return { kind: "comment", actorName: author?.name ?? null, comment: { threadId: last.threadId, excerpt: excerptOf(last), count: comments.length } };
    }
    const by = actorId ? (names([actorId])[0] ?? null) : null;
    // It stays when its feature is switched off, like all that somebody was told.
    if (content.feature) return { kind: "feature", actorName: by, text: featureText(content.feature, locale) };
    const automatic = !!content.automatic;
    const entered = viewsNamed(content.entered ?? []);
    if (content.imported && content.entered) return entered.length ? { kind: "entered", actorName: by, automatic, views: entered, items: content.imported.items } : null;
    if (content.imported) {
      // The number is that of the whole database: they have a role on it, or `mayKnow` would have said no.
      if (!columnsOfAll(line.pageId).some(({ id }) => id === content.assigned)) return null;
      return { kind: "assigned", actorName: by, automatic, items: content.imported.items };
    }
    let columns = byRow.get(line.pageId);
    if (!columns) byRow.set(line.pageId, (columns = new Map(columnsOf(line.pageId).map((column) => [column.id, column]))));
    const shown = <T extends { column: string }>(part?: T) => (part && columns.has(part.column) ? part : undefined);
    const readable: NoticeContent = {
      assigned: content.assigned && columns.has(content.assigned) ? content.assigned : undefined,
      added: content.added,
      entered: entered.map(({ id }) => id),
      status: shown(content.status),
      due: shown(content.due),
      assignee: shown(content.assignee),
    };
    const kind = strongest(readable);
    if (!kind) return null;
    const { status, due, assignee } = readable;
    const option = (id: string | null): NoticeOption | null => {
      if (id === null) return null;
      const found = columns.get(status!.column)?.config.options?.find((one) => one.id === id);
      return { name: found?.name ?? null, color: found?.color ?? "gray" };
    };
    const { many } = content;
    if (many) {
      const after = many.varies ? {} : { ...(status && { status: { after: option(status.after) } }), ...(due && { due: { after: due.after } }) };
      return { kind, actorName: by, automatic, many: { items: many.items, more: many.more }, ...(entered.length ? { views: entered } : {}), ...after };
    }
    const named = (ids: string[]) => {
      const list = names(ids);
      return { names: list, others: ids.length - list.length };
    };
    return {
      kind,
      actorName: by,
      automatic,
      ...(readable.added ? { added: true as const } : {}),
      ...(entered.length ? { views: entered } : {}),
      ...(status ? { status: { before: option(status.before), after: option(status.after) } } : {}),
      ...(due ? { due: { before: due.before, after: due.after } } : {}),
      ...(assignee ? { assignees: { added: named(assignee.added), removed: named(assignee.removed) } } : {}),
    };
  };
}

type Said = Partial<Notice> & Pick<Notice, "kind" | "actorName">;

/** What the lines say. Those that this person may know nothing of are absent. */
function sayLines(db: DbLike, userId: string, locale: Locale, lines: Line[], now: number): Map<string, Said> {
  const idsOf = (source: Source) => lines.flatMap((line) => (line.source === source ? [line.id] : []));
  const said = new Map<string, Said>();
  const [watch, comment, mention, reminder] = [idsOf("watch"), idsOf("comment"), idsOf("mention"), idsOf("reminder")];
  if (watch.length) {
    const read = watchNotices(db, userId, locale);
    const stored = new Map(
      db
        .select({ id: notifications.id, content: notifications.content, actorId: notifications.actorId })
        .from(notifications)
        .where(inArray(notifications.id, watch))
        .all()
        .map((row) => [row.id, row]),
    );
    for (const line of lines) {
      const row = line.source === "watch" && stored.get(line.id);
      const notice = row && read(line, row);
      if (notice) said.set(line.id, notice);
    }
  }
  if (comment.length)
    for (const { id, kind, actorName, excerpt, threadId } of listNotifications(db, userId, comment))
      said.set(id, { kind, actorName, comment: { threadId: threadId!, excerpt, count: 1 } });
  if (mention.length)
    for (const { id, kind, actorName, excerpt } of listPageMentions(db, userId, locale, undefined, mention)) said.set(id, { kind, actorName, excerpt });
  if (reminder.length)
    for (const { id, text, date } of listReminders(db, userId, new Date(now), undefined, undefined, reminder))
      said.set(id, { kind: "reminder", actorName: null, excerpt: text, date });
  return said;
}

const time = (at: number) => new Date(at).toISOString();
const timesOf = ({ came, readAt, laterUntil, doneAt }: Line) => ({
  came: time(came),
  read: readAt !== null,
  laterUntil: laterUntil === null ? null : time(laterUntil),
  doneAt: doneAt === null ? null : time(doneAt),
});

/** The same with what has become of them. */
function readLines(db: DbLike, userId: string, locale: Locale, lines: Line[], now: number): Map<string, Notice> {
  const said = sayLines(db, userId, locale, lines, now);
  return new Map(
    lines.flatMap((line): [string, Notice][] => {
      const notice = said.get(line.id);
      if (!notice) return [];
      const { id, laterUntil } = line;
      const { list, unread, at } = noticeState(notice.kind, timesOf(line), now);
      return [
        [
          id,
          {
            automatic: false,
            ...notice,
            id,
            at,
            unread,
            laterUntil: laterUntil !== null && laterUntil > now ? time(laterUntil) : null,
            done: list === "done",
          },
        ],
      ];
    }),
  );
}

/** These lines as they are shown, by page in the order given. A page of which nothing may be told is absent. */
function readGroups(db: DbLike, userId: string, locale: Locale, byPage: [string, Line[]][], now: number): NoticeGroup[] {
  const notices = readLines(
    db,
    userId,
    locale,
    byPage.flatMap(([, lines]) => lines),
    now,
  );
  const told = byPage.flatMap(([pageId, lines]) => {
    const theirs = lines.flatMap(({ id }) => notices.get(id) ?? []);
    return theirs.length ? [{ pageId, notices: theirs }] : [];
  });
  const ids = told.map(({ pageId }) => pageId);
  const heads = new Map(
    db
      .select({ id: pages.id, title: pages.title, icon: pages.icon, kind: pages.kind })
      .from(pages)
      .where(inArray(pages.id, ids))
      .all()
      .map((page) => [page.id, page]),
  );
  const marks = itemMarks(db, userId, ids);
  return told.map((group) => {
    const { title, icon, kind } = heads.get(group.pageId)!;
    return { ...group, title, icon, kind: kind === "row" ? "row" : "page", key: marks[group.pageId]?.key ?? null };
  });
}

export function readInbox(db: DbLike, userId: string, locale: Locale, { list, limit }: { list: NoticeList; limit: number }, now = Date.now()): NoticesAnswer {
  return withoutTokenScope(() => {
    const byPage = new Map<string, Line[]>();
    for (const line of linesIn(db, userId, list, now)) byPage.set(line.pageId, [...(byPage.get(line.pageId) ?? []), line]);
    const groups: NoticeGroup[] = [];
    const waiting = [...byPage];
    // A group of which nothing may be told is no group, so others follow in its place.
    while (waiting.length && groups.length < limit) groups.push(...readGroups(db, userId, locale, waiting.splice(0, limit - groups.length), now));
    return { groups, more: waiting.length > 0 };
  });
}

/**
 * These pages as a device is told of them, for somebody who can read them. By `source` it knows without asking whether it is
 * still theirs to see: a device has no list of all rows.
 */
export function noticePages(db: DbLike, userId: string, pageIds: string[]): Map<string, DeviceNoticePage> {
  const ids = [...new Set(pageIds)];
  const found = db
    .select({ id: pages.id, title: pages.title, icon: pages.icon, kind: pages.kind, parentId: pages.parentId })
    .from(pages)
    .where(inArray(pages.id, ids))
    .all();
  const opens = pageReader(
    db,
    userId,
    found.flatMap(({ kind, parentId }) => (kind === "row" && parentId ? [parentId] : [])),
  );
  const marks = itemMarks(db, userId, ids);
  return new Map(
    found.map(({ id, title, icon, kind, parentId }) => {
      const databaseId = kind === "row" ? parentId : null;
      const source = databaseId && (opens(databaseId) ? databaseId : projectSharedWith(db, userId, id));
      return [id, { title, icon, kind: kind === "row" || kind === "database" ? kind : "page", key: marks[id]?.key ?? null, databaseId, source }];
    }),
  );
}

/** What a device keeps of the reminders that aren't done, beside what it has long been sent. */
export function deviceReminders(db: DbLike, userId: string): Map<string, { laterUntil?: string; databaseId?: string; source?: string }> {
  const waiting = db
    .select({ id: reminders.id, pageId: reminders.pageId, laterUntil: reminders.laterUntil })
    .from(reminders)
    .where(and(eq(reminders.userId, userId), isNull(reminders.dismissedAt)))
    .all();
  const about = noticePages(
    db,
    userId,
    waiting.map(({ pageId }) => pageId),
  );
  return new Map(
    waiting.map(({ id, pageId, laterUntil }) => {
      const { databaseId, source } = about.get(pageId) ?? {};
      return [id, { ...(laterUntil && { laterUntil: laterUntil.toISOString() }), ...(databaseId && { databaseId }), ...(source && { source }) }];
    }),
  );
}

/** What a device keeps of somebody's notices. `limited`: there are more that aren't done. */
export function deviceNotices(db: DbLike, userId: string, locale: Locale, now = Date.now()) {
  return withoutTokenScope(() => {
    let limited = false;
    const told = (["live", "done"] as const).flatMap((list) => {
      const waiting = linesOf(db, userId, FOR_DEVICE[list], now);
      const limit = DEVICE_NOTICES[list];
      const taken: { line: Line; said: Said }[] = [];
      // Those that say nothing take nobody's place.
      while (waiting.length && taken.length < limit) {
        const portion = waiting.splice(0, limit - taken.length);
        const said = sayLines(db, userId, locale, portion, now);
        for (const line of portion) if (said.has(line.id)) taken.push({ line, said: said.get(line.id)! });
      }
      if (list === "live") limited = waiting.length > 0;
      return taken;
    });
    const about = noticePages(
      db,
      userId,
      told.map(({ line }) => line.pageId),
    );
    const notices = told.flatMap(({ line, said }): { pageId: string; value: DeviceNotice }[] => {
      const page = about.get(line.pageId);
      return page ? [{ pageId: line.pageId, value: { automatic: false, ...said, id: line.id, ...timesOf(line), page } }] : [];
    });
    return { notices, limited };
  });
}

/** Notices of watching as their person may read them at this moment, one in each group. Without those that aren't given yet, or, if `done` isn't said, are done. */
export function readGiven(db: DbLike, userId: string, locale: Locale, ids: string[], { done = false, now = Date.now() } = {}): NoticeGroup[] {
  const ms = (at: Date | null) => at?.getTime() ?? null;
  const lines = db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), inArray(notifications.id, ids), isNotNull(notifications.deliveredAt), done ? undefined : isNull(notifications.doneAt)))
    .orderBy(notifications.createdAt, notifications.id)
    .all()
    .map((row): [string, Line[]] => [
      row.pageId,
      [
        {
          ...{ source: "watch", id: row.id, pageId: row.pageId, came: row.deliveredAt!.getTime(), at: row.deliveredAt!.getTime(), since: row.createdAt.getTime() },
          ...{ readAt: ms(row.readAt), laterUntil: ms(row.laterUntil), doneAt: ms(row.doneAt) },
        },
      ],
    ]);
  return withoutTokenScope(() => readGroups(db, userId, locale, lines, now));
}

/** How many are unread, up to NOTICE_COUNT_MAX. */
export function countUnread(db: DbLike, userId: string, now = Date.now()): number {
  return withoutTokenScope(() => {
    const lines = linesIn(db, userId, "open", now, true);
    // The older kinds say something as soon as their page can be read.
    const watch = lines.filter(({ source }) => source === "watch");
    let count = lines.length - watch.length;
    while (watch.length && count < NOTICE_COUNT_MAX) count += readLines(db, userId, "en", watch.splice(0, NOTICE_COUNT_MAX), now).size;
    return Math.min(count, NOTICE_COUNT_MAX);
  });
}

/** Marks what is open as read, or only these. */
export function markRead(db: DbLike, userId: string, ids?: string[], now = new Date()) {
  for (const table of [commentNotifications, pageMentions, notifications] as const)
    db.update(table)
      // One that came back from "later" is unread again, so that it was put off is forgotten.
      .set({ readAt: now, laterUntil: null })
      .where(
        and(
          eq(table.userId, userId),
          ids && inArray(table.id, ids),
          or(isNull(table.laterUntil), lte(table.laterUntil, now)),
          or(isNull(table.readAt), isNotNull(table.laterUntil)),
          table === notifications ? isNotNull(notifications.deliveredAt) : undefined,
        ),
      )
      .run();
}

/** Marks these as done, or all that are open and read. Reminders are never read, so they are only done one by one. */
export function markDone(db: DbLike, userId: string, ids: string[] | "read", now = new Date()) {
  const read = ids === "read";
  for (const table of [commentNotifications, pageMentions] as const) {
    db.run(sql`
      INSERT INTO mobile_personal_notification_dismissals (user_id, notification_id, dismissed_at)
      SELECT ${table.userId}, ${table.id}, ${now.getTime()} FROM ${table} WHERE ${and(
        eq(table.userId, userId),
        read ? and(isNotNull(table.readAt), isNull(table.laterUntil)) : inArray(table.id, ids),
      )}
      ON CONFLICT DO NOTHING`);
    // The number on the iPad counts what is unread.
    if (!read)
      db.update(table)
        .set({ readAt: now })
        .where(and(eq(table.userId, userId), inArray(table.id, ids), isNull(table.readAt)))
        .run();
  }
  db.update(notifications)
    .set({ doneAt: now, readAt: sql`coalesce(${notifications.readAt}, ${now.getTime()})` })
    .where(
      and(
        eq(notifications.userId, userId),
        isNotNull(notifications.deliveredAt),
        isNull(notifications.doneAt),
        read ? and(isNotNull(notifications.readAt), isNull(notifications.laterUntil)) : inArray(notifications.id, ids),
      ),
    )
    .run();
  if (!read)
    db.update(reminders)
      .set({ dismissedAt: now })
      .where(and(eq(reminders.userId, userId), inArray(reminders.id, ids), isNull(reminders.dismissedAt), lte(reminders.remindAt, now)))
      .run();
}

/**
 * Puts these off until then, or brings them back. `readAt` then says when that was decided. `made`: when somebody chose it on a
 * device, if it arrives only now. It changes nothing that they put off, brought back or read since. Only one that was just
 * read meanwhile, which an open list does by itself, is still put off, if that time hasn't come yet. Of a reminder nothing
 * says when it was put off: there the last to arrive counts.
 */
export function putOff(db: DbLike, userId: string, ids: string[], until: Date | null, now = new Date(), made?: Date) {
  const at = made ?? now;
  for (const table of [commentNotifications, pageMentions, notifications] as const)
    db.update(table)
      .set({ laterUntil: until, readAt: sql`max(coalesce(${table.readAt}, 0), ${at.getTime()})` })
      .where(
        and(
          eq(table.userId, userId),
          inArray(table.id, ids),
          made && or(isNull(table.readAt), lte(table.readAt, made), until && until > now ? isNull(table.laterUntil) : undefined),
          table === notifications ? isNotNull(notifications.deliveredAt) : undefined,
        ),
      )
      .run();
  db.update(reminders)
    .set({ laterUntil: until })
    .where(and(eq(reminders.userId, userId), inArray(reminders.id, ids), lte(reminders.remindAt, at)))
    .run();
}

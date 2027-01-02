import { setImmediate as nextTurn } from "node:timers/promises";
import { COMMENT_REACTIONS, formatDate, iconText, intlLocale, t, tIn, type DateOrder, type Locale, type MessageKey, type Notice, type NoticeGroup, moreOfMany, noticeSentence, watchedNotice } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { Db } from "./db/index.js";
import type { EventHandler } from "./event-handlers.js";
import { readGiven } from "./inbox.js";
import { linkLabel } from "./item-links.js";
import type { Mailer, Notification } from "./mail.js";
import { NOTICE_GIVEN, type FeatureWanted, type GivenNotice } from "./notices.js";
import { watchedAmong } from "./view-watching.js";
import { isWatching } from "./watching.js";

/**
 * Notices by e-mail. One is sent when a notice is given, so what was joined into one notice is one e-mail. It says what the
 * inbox would show this person at the moment of sending, from the same function: whoever can't read the page any more gets
 * nothing, also when the mail server was away for hours in between.
 *
 * It arrives at least once: if the server stops between sending an e-mail and noting that it was sent, it is sent again.
 */

const PORTION = 100;

export const noticeMailHandler = (db: Db, mailer: Mailer, featureWanted: FeatureWanted): EventHandler<GivenNotice> => ({
  name: "notice-mail",
  label: () => t("account.emails"),
  reach: "outside",
  parallel: 2,
  // Longer than the mail server is given for an answer (mail.ts).
  seconds: 120,
  others: (tx) => {
    const on = mailer.enabled();
    return ({ kind, pageId, content }) => {
      if (kind !== NOTICE_GIVEN || !on) return null;
      const given = content as GivenNotice;
      if (given.feature) return pageId && featureWanted(tx, given.userId, pageId, given.feature, "email") ? { decision: given } : null;
      const prefs = mailer.prefs(given.userId);
      return given.about.some((one) => prefs[one]) ? { decision: given } : null;
    };
  },
  async deliver({ decision }) {
    const { userId, feature } = decision;
    const items = "batch" in decision ? await itemsOf(db, userId, decision.batch) : null;
    if (items && !items.count) return;
    await mailer.sendNotification(userId, ({ locale, dateOrder }) => {
      const prefs = mailer.prefs(userId);
      if (items && items.count > 1) {
        const title = importedSentence(locale, items.actorName, items.count);
        return prefs.assigned ? { title, body: "", url: "/reminders" } : null;
      }
      const told = noticeFor(db, userId, locale, items ? items.one! : (decision as { noticeId: string }).noticeId, prefs);
      // Asked once more: switched off since, by this person or where the page is now.
      if (feature && told && !featureWanted(db, userId, told.group.pageId, feature, "email")) return null;
      return told ? noticeMail(told.group, told.notice, locale, dateOrder) : null;
    });
  },
});

type Wanted = { assigned: boolean; watched: boolean };

/**
 * A notice as this person may know of it now, with what they want to be told of outside the inbox: for e-mail and for pushes.
 * Null: nothing. `wanted` null: all of it, for one that they put off themselves. `done`: also if it is done.
 */
export function noticeFor(db: Db, userId: string, locale: Locale, noticeId: string, wanted: Wanted | null, options?: { done: boolean }) {
  const [group] = readGiven(db, userId, locale, [noticeId], options);
  if (!group) return null;
  const [whole] = group.notices as [Notice];
  // Whether that of a feature is wanted is for the caller to ask.
  const notice =
    wanted && whole.kind !== "feature"
      ? without(whole, wanted, isWatching(db, userId, group.pageId), (views) => new Set(watchedAmong(db, userId, views)))
      : whole;
  return notice && { group, notice };
}

/** Of the items that an import gave somebody one by one, those that are still theirs to know of. */
export async function itemsOf(db: Db, userId: string, batch: string) {
  const ids = db
    .all<{ id: string }>(sql`SELECT id FROM notifications WHERE user_id = ${userId} AND delivered_at IS NOT NULL AND content ->> '$.batch' = ${batch}`)
    .map(({ id }) => id);
  const found = { count: 0, one: null as string | null, actorName: null as string | null };
  for (let from = 0; from < ids.length; from += PORTION) {
    for (const { notices } of readGiven(db, userId, "en", ids.slice(from, from + PORTION))) {
      const [{ kind, id, actorName }] = notices as [Notice];
      if (kind !== "assigned") continue;
      found.count++;
      found.one = id;
      found.actorName = actorName;
    }
    await nextTurn();
  }
  return found;
}

/** What is left of a notice for somebody who wants only one of its kinds. Null: nothing. */
function without(notice: Notice, prefs: Wanted, watching: boolean, watched: (views: string[]) => Set<string>): Notice | null {
  if (notice.kind === "assigned" && prefs.assigned) return notice;
  if (!prefs.watched) return null;
  // Of their own comment, but on a page like any other: whoever stopped watching it wants no e-mail and no push from there.
  if (notice.kind === "reaction") return watching ? notice : null;
  // They watched each of the items when it was given.
  if (notice.many && notice.kind !== "entered") return notice.kind === "assigned" ? null : notice;
  const still = watched((notice.views ?? []).map(({ id }) => id));
  const views = notice.views?.filter(({ id }) => still.has(id));
  if (notice.many) return views?.length ? { ...notice, views } : null;
  const { status, due, assignees, comment, added, ...rest } = notice;
  const theirs = watching ? { ...rest, status, due, assignees, comment, added } : rest;
  const kind = watching && added ? "added" : views?.length ? "entered" : !watching ? null : status ? "status" : due ? "due" : assignees ? "assignee" : comment ? "comment" : null;
  return kind && { ...theirs, kind, views: views?.length ? views : undefined };
}

const importedSentence = (locale: Locale, name: string | null, count: number) =>
  name ? tIn(locale, "notices.by.imported", { name, count }) : tIn(locale, "notices.no.imported", { count });

/** The same words as in the inbox (`InboxPage.tsx`), after the item they are about. */
function noticeMail(group: NoticeGroup, notice: Notice, locale: Locale, order: DateOrder | null): Notification {
  const { actorName: name, status, due, assignees, comment, items, many, views, reactions } = notice;
  // That of a feature for spaces brings its own words (`text`).
  const kind = notice.kind as "assigned" | "added" | "entered" | "status" | "due" | "assignee" | "comment" | "reaction";
  const count = comment?.count ?? 1;
  const text = (key: MessageKey, params?: Record<string, string | number>) => tIn(locale, key, params);
  const what =
    notice.text ??
    (items || many
      ? noticeSentence(notice, text, String)
      : reactions && reactions.people > 1
        ? text("notices.peopleReacted", { count: reactions.people })
        : name
          ? text(`notices.by.${kind}`, { name, count })
          : text(`notices.no.${kind}`, { count }));

  /** What changed is said before the values unless the title says it. */
  const change = (about: "status" | "due", before: string | null, after: string) =>
    `${kind === about ? "" : `${text(`notices.no.${about}`)}: `}${before === null ? "" : `${before} → `}${after}`;
  const option = (one: { name: string | null } | null) => (one ? (one.name ?? text("notices.unknown")) : text("notices.none"));
  const date = (value: NonNullable<Notice["due"]>["before"]) => (value ? formatDate(value, intlLocale(locale, order)) : text("notices.none"));
  const people = (key: "added" | "removed") => {
    const { names, others } = assignees![key];
    const all = [...names, ...(others ? [text("notices.others", { count: others })] : [])];
    return all.length ? [text(`notices.${key}`, { names: all.join(", ") })] : [];
  };
  const lines = [
    ...(views ? [text("notices.view", { count: views.length, names: views.map((view) => view.name).join(", ") })] : []),
    ...(status ? [change("status", status.before === undefined ? null : option(status.before), option(status.after))] : []),
    ...(due ? [change("due", due.before === undefined ? null : date(due.before), date(due.after))] : []),
    ...(assignees && kind !== "assigned" ? people("added") : []),
    ...(assignees ? people("removed") : []),
    ...(reactions?.signs ?? []).map(({ sign, names }) => `${COMMENT_REACTIONS[sign]} ${names.join(", ")}`),
    ...(comment ? [comment.excerpt] : []),
    ...moreOfMany(notice, group.kind, text),
  ];
  return {
    title: `${iconText(group.icon)}${linkLabel(group.title || text("common.untitled"), group.key ?? undefined)} – ${what}`,
    body: [lines.join("\n"), watchedNotice(kind) ? text("notices.youWatch") : ""].filter(Boolean).join("\n\n"),
    url: `/page/${group.pageId}${comment ? `?comment=${comment.threadId}` : ""}`,
  };
}

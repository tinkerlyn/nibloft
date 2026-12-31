import { sql } from "drizzle-orm";
import { ACCOUNT_EMAIL_KINDS, atLeast, MOBILE_CLIENT_ID, type AccountEmailKind, type EmailPrefs } from "@nibloft/shared";
import { DELIVERY_TTL_SECONDS, type PushAlertKind } from "@nibloft/mobile-push-contract";
import type { Db, DbLike } from "../../db/index.js";
import { getPageRole, historyStart } from "../../permissions.js";
import { eligibleDeviceUser } from "../sessions/store.js";
import { noticeFor } from "../../notice-mail.js";

export const categoryBits: Record<PushAlertKind, number> = { reminder_due: 1, comment_reply: 2, mention: 4, assigned: 8, watched: 16 };
export const bitsOf = (kinds: readonly PushAlertKind[]) => kinds.reduce((bits, kind) => bits | categoryBits[kind], 0);
export const kindsIn = (bits: number) => (Object.keys(categoryBits) as PushAlertKind[]).filter((kind) => !!(bits & categoryBits[kind]));
/** What people choose from in their settings (`ACCOUNT_EMAIL_KINDS`), as the contract with the relay calls it. */
export const KIND_OF: Record<AccountEmailKind, PushAlertKind> = {
  assigned: "assigned",
  mentions: "mention",
  replies: "comment_reply",
  watched: "watched",
  reminders: "reminder_due",
};
export const prefsOf = (bits: number) => Object.fromEntries(ACCOUNT_EMAIL_KINDS.map((kind) => [kind, !!(bits & categoryBits[KIND_OF[kind]])])) as EmailPrefs;
export const MAX_INSTALLATIONS_PER_ACCOUNT = 8;
export const MAX_INSTALLATIONS = 5_000;
export const EVENT_RETENTION_SECONDS = 24 * 60 * 60;
export const PENDING_LIMIT = 128;

export type Registration = {
  installation_id: string;
  session_id: string | null;
  user_id: string | null;
  binding: string;
  categories: number;
  opted_in_at: number | null;
  state: "preparing" | "active" | "stale" | "removing";
  intent_id: string | null;
  intent_until: number | null;
  grant: string | null;
  work_until: number | null;
  redeem_expires_at: number | null;
  commit_error: string | null;
  control_at: number;
  control_attempts: number;
  revoke_until: number | null;
  capability_id: string | null;
  lease_until: number | null;
  receipt_intent: string | null;
  receipt_grant_hash: string | null;
  feedback_at: number | null;
  feedback_until: number | null;
};

export type PushEvent = {
  id: number;
  installation_id: string;
  user_id: string;
  source_id: string;
  source_version: number;
  source: "reminder" | "comment" | "page_mention" | "notice";
  kind: PushAlertKind;
  /** It was put off until later and came back at `source_version`. */
  again: number;
  created_at: number;
  expires_at: number;
  retry_at: number | null;
  send_expires_at: number | null;
  clock_corrected: number;
  attempts: number;
  idempotency_key: string | null;
  event_handle: string | null;
};

export function liveInstallSession(db: Db, row: Registration, nowMs: number) {
  const account = db.$client
    .prepare<[string | null, string | null, string, number, number], { disabled: boolean; role: "admin" | "member" | "guest" }>(
      `
    SELECT u.disabled, u.role FROM mobile_device_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.user_id = ? AND s.client_id = ? AND s.revoked_at IS NULL
      AND s.expires_at > ? AND s.absolute_expires_at > ?
  `,
    )
    .get(row.session_id, row.user_id, MOBILE_CLIENT_ID, nowMs, nowMs);
  return !!account && eligibleDeviceUser(db, account);
}

type About = { reminderId: string } | { threadId: string; commentId: string } | { mentionId: string } | { noticeId: string; threadId?: string };
/** Where a tap goes. `databaseId`: the page is a row, which opens as an item of this database. */
export type PushDestination = { pageId: string; databaseId?: string } & About;

/** `pageId`, what the event is about, when that happened, when it was read or done, and until when it was put off. */
type Found = { pageId: string; at: number | null; readAt: number | null; laterUntil: number | null } & About;

const DISMISSED = (id: string) =>
  `SELECT dismissed_at FROM mobile_personal_notification_dismissals d WHERE d.user_id = n.user_id AND d.notification_id = ${id}`;
const SOURCES: Record<PushEvent["source"], string> = {
  reminder: `
    SELECT page_id AS pageId, id AS reminderId, NULL AS at, dismissed_at AS readAt, later_until AS laterUntil FROM reminders
    WHERE id = @id AND user_id = @user AND (@again OR remind_at = @version) AND notified_at IS NOT NULL`,
  comment: `
    SELECT t.page_id AS pageId, t.id AS threadId, c.id AS commentId, c.created_at AS at, coalesce((${DISMISSED("n.id")}), CASE WHEN NOT @again THEN n.read_at END) AS readAt, n.later_until AS laterUntil
    FROM comment_notifications n JOIN comments c ON c.id = n.comment_id JOIN comment_threads t ON t.id = c.thread_id
    WHERE n.id = @id AND n.user_id = @user AND (@again OR n.kind = CASE @kind WHEN 'mention' THEN 'mention' ELSE 'reply' END)`,
  page_mention: `
    SELECT n.page_id AS pageId, n.id AS mentionId, n.created_at AS at, coalesce((${DISMISSED("n.id")}), CASE WHEN NOT @again THEN n.read_at END) AS readAt, n.later_until AS laterUntil
    FROM page_mentions n WHERE n.id = @id AND n.user_id = @user`,
  notice: `
    SELECT page_id AS pageId, id AS noticeId, created_at AS at, coalesce(done_at, CASE WHEN NOT @again THEN read_at END) AS readAt, later_until AS laterUntil
    FROM notifications WHERE id = @id AND user_id = @user AND delivered_at IS NOT NULL`,
};

/**
 * Where an event leads, with the rights of this moment. Undefined: this person isn't to know of it, or, if it is asked for
 * `unread`, it is no news any more. One that came back is news until it is done, read, or put off again.
 */
export function eventDestination(db: Db, event: PushEvent, unread: boolean): PushDestination | undefined {
  const { user_id: userId, source } = event;
  const found = db.$client
    .prepare<[object], Found>(SOURCES[source])
    .get({ id: event.source_id, user: userId, version: event.source_version, again: event.again, kind: event.kind });
  if (!found) return undefined;
  const { at, readAt, laterUntil, ...about } = found;
  if (unread && (readAt !== null || laterUntil !== (event.again ? event.source_version : null))) return undefined;
  // What happened before the page came to somebody who has only its project isn't theirs, as in the inbox. A date in the text is a present one.
  if (at !== null && at < (historyStart(db, userId, about.pageId) ?? Infinity)) return undefined;
  if ("noticeId" in about) {
    const wanted = event.again ? null : { assigned: event.kind === "assigned", watched: event.kind === "watched" };
    const told = noticeFor(db, userId, "en", about.noticeId, wanted, { done: !unread });
    if (!told) return undefined;
    if (told.notice.comment) about.threadId = told.notice.comment.threadId;
  } else if (!atLeast(getPageRole(db, userId, about.pageId), "viewer")) return undefined;
  const row = db.$client.prepare<[string], { databaseId: string }>(
    "SELECT parent_id AS databaseId FROM pages WHERE id = ? AND kind = 'row' AND parent_id IS NOT NULL",
  );
  return { ...about, ...row.get(about.pageId) };
}

/** Whether one of this person's iPads wants a push about these kinds. */
export const wantsPush = (db: DbLike, userId: string, kinds: readonly PushAlertKind[]) =>
  !!db.get(sql`
    SELECT 1 FROM mobile_push_installations i JOIN mobile_push_sender m ON m.binding = i.binding
    WHERE i.user_id = ${userId} AND i.state IN ('active', 'stale') AND i.categories & ${bitsOf(kinds)} LIMIT 1`);

export function enqueueNotice(
  db: DbLike,
  { userId, noticeId, kinds, at }: { userId: string; noticeId: string; kinds: readonly ("assigned" | "watched")[]; at: number },
) {
  // The assignment first: a notice that tells of both is one push.
  for (const kind of kinds) db.run(sql`INSERT INTO mobile_push_publish VALUES (${userId}, 'notice', ${noticeId}, 0, ${kind}, 0, ${at})`);
}

export type DuePushReminder = { id: string; userId: string; remindAt: Date };
export function enqueueDuePushReminder(db: DbLike, reminder: DuePushReminder, now: Date) {
  db.run(sql`INSERT INTO mobile_push_publish VALUES (
    ${reminder.userId}, 'reminder', ${reminder.id}, ${reminder.remindAt.getTime()}, 'reminder_due', 0, ${now.getTime()}
  )`);
}

/** What was put off and came back in the last minutes. Looking again finds the same: an event is written once. */
export function enqueueReturned(db: Db, nowMs: number) {
  const back = db.$client.prepare<[object]>(`
    INSERT INTO mobile_push_publish
    SELECT user_id, source, id, later_until, 'reminder_due', 1, later_until FROM (
      SELECT user_id, 'notice' AS source, id, later_until FROM notifications WHERE later_until > @from AND later_until <= @now AND done_at IS NULL
      UNION ALL SELECT user_id, 'comment', id, later_until FROM comment_notifications WHERE later_until > @from AND later_until <= @now
      UNION ALL SELECT user_id, 'page_mention', id, later_until FROM page_mentions WHERE later_until > @from AND later_until <= @now
      UNION ALL SELECT user_id, 'reminder', id, later_until FROM reminders WHERE later_until > @from AND later_until <= @now AND dismissed_at IS NULL
    )`);
  back.run({ from: nowMs - DELIVERY_TTL_SECONDS * 1000, now: nowMs });
}

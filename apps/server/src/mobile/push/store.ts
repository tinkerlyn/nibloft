import { sql } from "drizzle-orm";
import { atLeast, MOBILE_CLIENT_ID } from "@nibloft/shared";
import type { PushAlertKind } from "@nibloft/mobile-push-contract";
import type { Db, DbLike } from "../../db/index.js";
import { listComments } from "../../comments.js";
import { getPageRole, historyStart } from "../../permissions.js";
import { eligibleDeviceUser } from "../sessions/store.js";
import { personalEventRecipients } from "../personal/recipients.js";

export const categoryBits = { reminder_due: 1, comment_reply: 2, mention: 4 } as const;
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
  is_page_mention: number;
  kind: PushAlertKind;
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

export type PushDestination =
  { pageId: string; reminderId: string } | { pageId: string; threadId: string; commentId: string } | { pageId: string; mentionId: string };

export function eventDestination(db: Db, event: PushEvent, unread: boolean): PushDestination | undefined {
  const sql = db.$client;
  if (event.kind === "reminder_due") {
    const row = sql
      .prepare<[string, number, string, number], { pageId: string; reminderId: string }>(
        `
      SELECT page_id AS pageId, id AS reminderId FROM reminders
      WHERE id = ? AND remind_at = ? AND user_id = ? AND notified_at IS NOT NULL AND (? = 0 OR dismissed_at IS NULL)
    `,
      )
      .get(event.source_id, event.source_version, event.user_id, Number(unread));
    if (row && personalEventRecipients(db, { kind: "reminder", pageId: row.pageId, userId: event.user_id }).size) return row;
    return undefined;
  }
  if (event.is_page_mention) {
    const row = sql
      .prepare<[string, string, number], { pageId: string; mentionId: string; at: number }>(
        `
      SELECT page_id AS pageId, id AS mentionId, created_at AS at FROM page_mentions
      WHERE id = ? AND user_id = ? AND (? = 0 OR read_at IS NULL)
    `,
      )
      .get(event.source_id, event.user_id, Number(unread));
    // Also if the page went out of their project and came back meanwhile: what was said before isn't theirs then.
    if (!row || !atLeast(getPageRole(db, event.user_id, row.pageId), "viewer") || row.at < (historyStart(db, event.user_id, row.pageId) ?? Infinity))
      return undefined;
    return { pageId: row.pageId, mentionId: row.mentionId };
  }
  const row = sql
    .prepare<[string, string, string, number], { pageId: string; threadId: string; commentId: string }>(
      `
    SELECT t.page_id AS pageId, t.id AS threadId, c.id AS commentId
    FROM comment_notifications n JOIN comments c ON c.id = n.comment_id JOIN comment_threads t ON t.id = c.thread_id
    WHERE n.id = ? AND n.user_id = ? AND n.kind = ? AND (? = 0 OR n.read_at IS NULL)
  `,
    )
    .get(event.source_id, event.user_id, event.kind === "mention" ? "mention" : "reply", Number(unread));
  if (row && atLeast(getPageRole(db, event.user_id, row.pageId), "viewer") && listComments(db, { userId: event.user_id, ids: [row.commentId] }).length)
    return row;
  return undefined;
}

export type DuePushReminder = { id: string; userId: string; remindAt: Date };
export function enqueueDuePushReminder(db: DbLike, reminder: DuePushReminder, now: Date) {
  db.run(sql`INSERT INTO mobile_push_publish (user_id, source_id, source_version, kind, event_at) VALUES (
    ${reminder.userId}, ${reminder.id}, ${reminder.remindAt.getTime()}, 'reminder_due', ${now.getTime()}
  )`);
}

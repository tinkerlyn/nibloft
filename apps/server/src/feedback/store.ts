import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { users } from "../db/schema.js";
import { HttpError } from "../http.js";
import { feedbackAttachments as attachments, feedbackFollows as follows, feedbackNotifications as notifications,
  feedbackOperations as operations, feedbackPreferences as preferences, feedbackSubmissions as submissions,
  feedbackWebhookEvents as events } from "./schema.js";
import { badInput, limited, missing, unavailable, uuid } from "./types.js";

const now = () => new Date().toISOString();
const conflict = () => new HttpError(409, "conflict", "This key has already been used for another request.");

export class FeedbackStore {
  constructor(private db: Db) {}

  reserve(userId: string, key: string, body: unknown) {
    const bodyHash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const inserted = this.db.insert(operations).values({ userId, id: key, bodyHash, resourceId: randomUUID(), createdAt: now() })
      .onConflictDoNothing().returning().get();
    if (inserted) return inserted;
    const previous = this.db.select().from(operations).where(and(eq(operations.userId, userId), eq(operations.id, key))).get();
    if (!previous) throw unavailable();
    if (bodyHash !== previous.bodyHash) throw conflict();
    return previous;
  }

  finish(userId: string, id: string, result: object) {
    const updated = this.db.update(operations).set({ result: JSON.stringify(result) })
      .where(and(eq(operations.userId, userId), eq(operations.id, id))).run();
    if (!updated.changes) throw missing();
  }

  removeOperation(userId: string, id: string) {
    this.db.delete(operations).where(and(eq(operations.userId, userId), eq(operations.id, id), isNull(operations.result))).run();
  }

  setFollow(userId: string, postId: string, following: boolean) {
    if (following) {
      if (this.following(userId).length >= 500 && !this.follows(userId, postId)) throw limited();
      this.db.insert(follows).values({ userId, postId, createdAt: now() }).onConflictDoNothing().run();
    } else this.db.delete(follows).where(and(eq(follows.userId, userId), eq(follows.postId, postId))).run();
  }

  follows(userId: string, postId: string) {
    return !!this.db.select({ postId: follows.postId }).from(follows).where(and(eq(follows.userId, userId), eq(follows.postId, postId))).get();
  }

  following(userId: string) {
    return this.db.select().from(follows).where(eq(follows.userId, userId)).orderBy(desc(follows.createdAt), desc(follows.postId)).all();
  }

  prefs(userId: string) {
    const row = this.db.select().from(preferences).where(eq(preferences.userId, userId)).get();
    return { comments: row?.comments ?? true, status: row?.status ?? true };
  }

  setPrefs(userId: string, patch: { comments?: boolean; status?: boolean }) {
    const value = { ...this.prefs(userId), ...patch };
    this.db.insert(preferences).values({ userId, ...value }).onConflictDoUpdate({ target: preferences.userId, set: value }).run();
    return value;
  }

  saveAttachment(userId: string, name: string, data: Buffer) {
    return this.db.transaction((tx) => {
      const threshold = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      tx.delete(attachments).where(and(isNull(attachments.submissionId), lt(attachments.createdAt, threshold))).run();
      const used = tx.select({ count: sql<number>`count(*)`, bytes: sql<number>`coalesce(sum(length(${attachments.data})), 0)` })
        .from(attachments).where(eq(attachments.userId, userId)).get();
      if (used && (used.count >= 100 || used.bytes + data.length > 50 * 1024 * 1024)) throw limited();
      const id = randomUUID();
      tx.insert(attachments).values({ id, userId, name, data, createdAt: now() }).run();
      return { id, name, contentType: "image/png" as const, size: data.length };
    });
  }

  attachment(userId: string, id: string) {
    const row = this.db.select().from(attachments).where(and(eq(attachments.userId, userId), eq(attachments.id, id))).get();
    if (!row || (!row.submissionId && Date.parse(row.createdAt) < Date.now() - 86400000)) throw missing();
    return row;
  }

  createSubmission(userId: string, id: string, data: { kind: "feature" | "bug"; title: string; body: string; attachmentIds?: string[] }) {
    return this.db.transaction((tx) => {
      const existing = tx.select().from(submissions).where(and(eq(submissions.userId, userId), eq(submissions.id, id))).get();
      if (existing) return existing;
      const { attachmentIds, ...input } = data;
      const saved = tx.insert(submissions).values({ id, userId, ...input, createdAt: now() }).returning().get();
      for (const attachmentId of attachmentIds ?? []) {
        const row = this.attachment(userId, attachmentId);
        if (row.submissionId) throw badInput();
        const changed = tx.update(attachments).set({ submissionId: id }).where(and(eq(attachments.id, attachmentId),
          eq(attachments.userId, userId), isNull(attachments.submissionId))).run();
        if (!changed.changes) throw badInput();
      }
      return saved;
    });
  }

  markSubmitted(userId: string, id: string, upstreamId: string) {
    const row = this.db.update(submissions).set({ upstreamId })
      .where(and(eq(submissions.userId, userId), eq(submissions.id, id))).returning().get();
    if (!row) throw missing();
    return row;
  }

  submissionFiles(userId: string, id: string) {
    return this.db.select().from(attachments).where(and(eq(attachments.userId, userId), eq(attachments.submissionId, id))).all();
  }

  attachmentInfo(userId: string, ids: string[]) {
    return this.db.select({ id: attachments.id, submissionId: attachments.submissionId, name: attachments.name,
      size: sql<number>`length(${attachments.data})` }).from(attachments)
      .where(and(eq(attachments.userId, userId), inArray(attachments.submissionId, ids))).all();
  }

  submissions(userId: string, id?: string) {
    return this.db.select().from(submissions).where(and(eq(submissions.userId, userId), id ? eq(submissions.id, id) : undefined))
      .orderBy(desc(submissions.createdAt), desc(submissions.id)).all();
  }

  acceptEvent(event: { id: string; postId: string; kind: "comment" | "status"; commentId?: string; createdAt: string; paired?: boolean }, isAuthor?: (id: string) => boolean) {
    this.db.transaction((tx) => {
      const inserted = tx.insert(events).values({ id: event.id, createdAt: event.createdAt }).onConflictDoNothing().run();
      if (!inserted.changes) return;
      const targets = tx.select({ userId: follows.userId }).from(follows).innerJoin(users, eq(users.id, follows.userId))
        .where(and(eq(follows.postId, event.postId), lt(follows.createdAt, event.createdAt), eq(users.disabled, false),
          eq(users.emailVerified, true), sql`${users.role} <> 'guest'`)).all();
      for (const { userId } of targets) {
        const prefs = this.prefs(userId);
        if (isAuthor?.(userId) || !(event.kind === "status" ? prefs.status : prefs.comments)) continue;
        if (event.kind === "comment" && event.paired && prefs.status) continue;
        if (event.commentId && tx.select({ id: notifications.id }).from(notifications).where(and(
          eq(notifications.userId, userId), eq(notifications.postId, event.postId), eq(notifications.commentId, event.commentId),
        )).get()) continue;
        tx.insert(notifications).values({ id: randomUUID(), userId, eventId: event.id, postId: event.postId,
          kind: event.kind, commentId: event.commentId, createdAt: event.createdAt }).run();
      }
    });
  }

  notifiedEvents(id: string) {
    return !!this.db.select({ id: events.id }).from(events).where(eq(events.id, id)).get();
  }

  notifications(userId: string) {
    return this.db.select().from(notifications).where(eq(notifications.userId, userId))
      .orderBy(desc(notifications.createdAt), desc(notifications.id)).limit(500).all();
  }

  markNotifications(userId: string, read: boolean, id?: string) {
    const changed = this.db.update(notifications).set({ read }).where(and(eq(notifications.userId, userId),
      id ? eq(notifications.id, id) : undefined)).run();
    if (id && !changed.changes) throw missing();
  }
}

export function page<T>(items: T[], key: (item: T) => string, limit: number, cursor?: string) {
  const match = cursor === undefined ? -1 : items.findIndex((item) => key(item) === cursor);
  if (cursor && match < 0) throw badInput();
  const selected = items.slice(match + 1, match + 1 + limit);
  return { items: selected, nextCursor: items.length > match + 1 + selected.length ? key(selected[selected.length - 1]) : null };
}

export const receipt = (value: string | string[] | undefined) => {
  const result = uuid.safeParse(value);
  if (!result.success) throw badInput();
  return result.data;
};

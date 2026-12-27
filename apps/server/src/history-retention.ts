import { randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { eq, inArray, sql } from "drizzle-orm";
import { currentTokenScope } from "./api-tokens.js";
import { timeOrderedId } from "./audit.js";
import { DEFAULT_HISTORY_RETENTION_GRACE_DAYS } from "./config.js";
import type { DbLike } from "./db/index.js";
import { auditEvents, historyRetentionReviews, pageSnapshots, users } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { requireWorkspaceRole } from "./permissions.js";
import { effectivePolicy, readPolicy, workspaceScope, type PolicyScope } from "./policy.js";
import { activeTeamRole } from "./team-workspaces.js";

const DAY = 86_400_000;
const BATCH_SIZE = 100;
const PREVIEW_TTL = DAY;
const MIN_DATE = -8.64e15;

const invalidInput = () => new HttpError(400, "invalid_input", t("error.invalidInput"));
const stalePreview = () => new HttpError(409, "history_retention_preview_stale", t("historyRetention.previewStale"));
const reviewRequired = () => new HttpError(409, "history_retention_review_required", t("historyRetention.reviewRequired"));

interface RetentionTiming {
  now?: number;
  graceDays?: number;
}

/** Revoke incompatible reviews at startup, even if the operator later restores the old setting. */
export function invalidateChangedHistoryRetentionGrace(db: DbLike, graceDays: number) {
  db.delete(historyRetentionReviews)
    .where(sql`${historyRetentionReviews.eligibleAt} - ${historyRetentionReviews.startedAt} != ${graceDays * DAY}`)
    .run();
}

function reviewContext(db: DbLike, workspaceId: string, userId: string, graceDays: number) {
  const user = db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role, disabled: users.disabled })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!user || user.disabled || user.role === "guest" || currentTokenScope()) throw notFound();
  requireWorkspaceRole(db, userId, workspaceId, ["owner"]);
  const scope = workspaceScope(db, workspaceId);
  if (scope.kind === "account" && scope.id !== userId) throw notFound();
  if (scope.kind === "team" && activeTeamRole(db, scope.id, userId) !== "owner") throw notFound();
  if (scope.kind === "instance" && user.role !== "admin") throw notFound();

  return { user, ...currentReview(db, workspaceId, scope, graceDays) };
}

/** The limit in force in a space, and the review begun under it. A changed limit needs a new review. */
function currentReview(db: DbLike, workspaceId: string, scope: PolicyScope, graceDays: number) {
  const policy = effectivePolicy(db, scope);
  const policyKey = JSON.stringify({
    historyDays: policy.limits.historyDays,
    ownerKind: scope.kind,
    ownerId: scope.kind === "instance" ? null : scope.id,
    ownerRevision: policy.revision,
    instanceRevision: scope.kind === "instance" ? policy.revision : readPolicy(db, { kind: "instance" }).revision,
  });
  const workspace = eq(historyRetentionReviews.workspaceId, workspaceId);
  const stored = db.select().from(historyRetentionReviews).where(workspace).get();
  const review = stored && stored.policyKey === policyKey && stored.eligibleAt - stored.startedAt === graceDays * DAY ? stored : undefined;
  return { historyDays: policy.limits.historyDays, policyKey, review, workspace };
}

/** Even a zero-day limit leaves the last day intact. */
const cutoffOf = (historyDays: number, now: number) => Math.max(MIN_DATE, now - Math.max(1, historyDays) * DAY);

/** Changes of rows older than this may go (row-change-log.ts). Null: no limit, no review of it, or its grace period runs. */
export function recordCutoff(db: DbLike, workspaceId: string, graceDays: number, now: number): number | null {
  const { historyDays, review } = currentReview(db, workspaceId, workspaceScope(db, workspaceId), graceDays);
  return historyDays === undefined || !review || now < review.eligibleAt ? null : cutoffOf(historyDays, now);
}

interface RetentionVersion {
  id: string;
  pageId: string;
  createdAt: number;
}

export interface HistoryRetentionPreview {
  id: string;
  ownerUserId: string;
  createdAt: number;
  cutoff: number;
  expiresAt: number;
  versions: RetentionVersion[];
  hasMore: boolean;
}

function retentionBatch(db: DbLike, workspaceId: string, cutoff: number) {
  // Follow the live tree so a trashed ancestor or a parent outside the workspace shields its snapshots as well.
  // Strictly newer timestamps protect the last version of each page, including ties at its latest timestamp.
  const rows = db.all<RetentionVersion>(sql`
    WITH RECURSIVE live(id, kind, page_type) AS (
      SELECT id, kind, page_type FROM pages
      WHERE workspace_id = ${workspaceId} AND parent_id IS NULL AND deleted_at IS NULL
      UNION ALL
      SELECT p.id, p.kind, p.page_type FROM pages p JOIN live ON p.parent_id = live.id
      WHERE p.workspace_id = ${workspaceId} AND p.deleted_at IS NULL
    )
    SELECT s.id, s.page_id AS pageId, s.created_at AS createdAt
    FROM live JOIN page_snapshots s ON s.page_id = live.id
    WHERE live.kind IN ('page', 'row') AND (live.page_type IS NULL OR live.page_type = 'document')
      AND s.created_at < ${cutoff}
      AND EXISTS (
        SELECT 1 FROM page_snapshots newer WHERE newer.page_id = s.page_id AND newer.created_at > s.created_at
      )
    ORDER BY s.created_at, s.id
    LIMIT ${BATCH_SIZE + 1}
  `);
  return { versions: rows.slice(0, BATCH_SIZE), hasMore: rows.length > BATCH_SIZE };
}

function auditReview(
  db: DbLike,
  user: { id: string; name: string; email: string },
  workspaceId: string,
  action: "workspace.history_retention_started" | "workspace.history_retention_applied",
  details: Record<string, number>,
) {
  const { changes } = db
    .insert(auditEvents)
    .values({
      id: timeOrderedId(),
      actorId: user.id,
      actorName: user.name,
      actorEmail: user.email,
      action,
      targetType: "workspace",
      targetId: workspaceId,
      details,
    })
    .run();
  if (changes !== 1) throw new Error("Could not record history retention in the activity log");
}

/** Repeated begins under the same policy preserve the grace clock and any pending preview. */
export function beginHistoryRetentionReview(
  db: DbLike,
  workspaceId: string,
  ownerUserId: string,
  { graceDays = DEFAULT_HISTORY_RETENTION_GRACE_DAYS, now = Date.now() }: RetentionTiming = {},
) {
  return db.transaction(
    (tx) => {
      const { user, historyDays, policyKey, review } = reviewContext(tx, workspaceId, ownerUserId, graceDays);
      if (historyDays === undefined) return { status: "unconfigured" as const };
      if (review) {
        return { status: "configured" as const, historyDays, startedAt: review.startedAt, eligibleAt: review.eligibleAt };
      }

      // The grace clock starts only when a permitted owner explicitly begins a review of this policy.
      const startedAt = now;
      const eligibleAt = startedAt + graceDays * DAY;
      if (!Number.isSafeInteger(graceDays) || graceDays < 1 || !Number.isSafeInteger(startedAt) || !Number.isFinite(new Date(eligibleAt).getTime())) {
        throw invalidInput();
      }
      const state = { policyKey, startedAt, eligibleAt, preview: null };
      const { changes } = tx
        .insert(historyRetentionReviews)
        .values({ workspaceId, ...state })
        .onConflictDoUpdate({ target: historyRetentionReviews.workspaceId, set: state })
        .run();
      if (changes !== 1) throw new Error("Could not save the history retention review");
      auditReview(tx, user, workspaceId, "workspace.history_retention_started", { historyDays, startedAt, eligibleAt });
      return { status: "configured" as const, historyDays, startedAt, eligibleAt };
    },
    { behavior: "immediate" },
  );
}

export function previewHistoryRetention(
  db: DbLike,
  workspaceId: string,
  ownerUserId: string,
  { graceDays = DEFAULT_HISTORY_RETENTION_GRACE_DAYS, now = Date.now() }: RetentionTiming = {},
) {
  return db.transaction(
    (tx) => {
      const { historyDays, review, workspace } = reviewContext(tx, workspaceId, ownerUserId, graceDays);
      if (historyDays === undefined || !review) throw reviewRequired();
      const expiresAt = now + PREVIEW_TTL;
      if (!Number.isSafeInteger(now) || now < review.startedAt || !Number.isFinite(new Date(expiresAt).getTime())) throw stalePreview();

      // Expiry is strictly before the displayed cutoff.
      const cutoff = cutoffOf(historyDays, now);
      const batch = retentionBatch(tx, workspaceId, cutoff);
      const id = randomUUID();
      const preview = { id, ownerUserId, createdAt: now, cutoff, expiresAt, ...batch };
      const { changes } = tx.update(historyRetentionReviews).set({ preview }).where(workspace).run();
      if (changes !== 1) throw stalePreview();
      return { id, historyDays, cutoff, eligibleAt: review.eligibleAt, expiresAt, ...batch };
    },
    { behavior: "immediate" },
  );
}

export function applyHistoryRetention(
  db: DbLike,
  workspaceId: string,
  ownerUserId: string,
  approval: { previewId: string; confirmed: true },
  { graceDays = DEFAULT_HISTORY_RETENTION_GRACE_DAYS, now = Date.now() }: RetentionTiming = {},
) {
  return db.transaction(
    (tx) => {
      const { user, historyDays, review, workspace } = reviewContext(tx, workspaceId, ownerUserId, graceDays);
      if (approval?.confirmed !== true) throw invalidInput();
      const preview = review?.preview;
      if (historyDays === undefined || !preview || preview.id !== approval.previewId) throw stalePreview();
      if (preview.ownerUserId !== ownerUserId) throw notFound();
      if (!Number.isSafeInteger(now) || now < preview.createdAt || now >= preview.expiresAt) throw stalePreview();
      if (now < review.eligibleAt) {
        throw new HttpError(409, "history_retention_grace_period", t("historyRetention.gracePeriod"), { eligibleAt: review.eligibleAt });
      }

      const { versions, hasMore } = retentionBatch(tx, workspaceId, preview.cutoff);
      if (hasMore !== preview.hasMore || JSON.stringify(versions) !== JSON.stringify(preview.versions)) throw stalePreview();
      const ids = versions.map(({ id }) => id);
      const removed = ids.length ? tx.delete(pageSnapshots).where(inArray(pageSnapshots.id, ids)).run().changes : 0;
      if (removed !== ids.length) throw stalePreview();
      if (tx.update(historyRetentionReviews).set({ preview: null }).where(workspace).run().changes !== 1) throw stalePreview();
      auditReview(tx, user, workspaceId, "workspace.history_retention_applied", { historyDays, cutoff: preview.cutoff, removed });
      return { removed };
    },
    { behavior: "immediate" },
  );
}

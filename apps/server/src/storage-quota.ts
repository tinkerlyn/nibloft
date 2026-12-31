import type { StorageLimitReason } from "@nibloft/shared";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { Db, DbLike } from "./db/index.js";
import { pages, teamMembers } from "./db/schema.js";
import { storageRecounts, storageReservations } from "./db/storage-schema.js";
import { holdFiles, type FileStore } from "./files.js";
import { HttpError, notFound } from "./http.js";
import { policyMessage } from "./policy-messages.js";
import { readPolicy, workspaceScope, type PolicyScope } from "./policy.js";
import { allocationRefusal, attributeGrowth, hasStorageAllocations, ownStorage, type StorageChange, type StorageGrowth } from "./storage-allocations.js";

type Usage = { usedBytes: number; reservedBytes: number };
/** `accountId` is the writer, saved as the file's creator: their team allocation is used. Null uses the shared pool only. */
export type StorageWrite = { id: string; workspaceId: string | null; accountId: string | null; bytes: number };
/** Counter rows changed by a recount, the bytes they were off by in total, and the net change. */
export type StorageDrift = { rows: number; bytes: number; netBytes: number };

const instance: PolicyScope = { kind: "instance" };
const WRITE_LEASE_MS = 60 * 60_000;
const RECOUNT_MS = 24 * 60 * 60_000;
// Surface content uses the same byte unit as the per-page bounds, excluding text and sticky notes.
// Keep in step with the storage_counter_surface_item_* triggers in migration 0074.
const drawingBytes = sql`length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128`;
const drawingItems = sql`i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky')`;

/** Same rows as the backfill of storage_member_counters in migration 0086, and the files of comments (0107). */
const memberBytes = sql`
  SELECT o.workspace_id, e.account_id, c.bytes FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id
    UNION ALL
    SELECT p.workspace_id, f.created_by, f.created_at, f.size FROM comment_attachments f JOIN pages p ON p.id = f.page_id
    UNION ALL
    SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), ${drawingBytes}
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE ${drawingItems}
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at
`;

/**
 * Committed bytes per holder, read from the metadata the storage_counters triggers follow: workspaces hold files (of pages and of comments) and
 * drawings, including trashed pages and retained drawings in deleted sheets; accounts hold plugin data, avatars and
 * icons; the instance holds the logo and icons whose creator was removed. Same rows as the backfill in migration 0074, and the files of comments (0107).
 */
const committedBytes = sql`
  SELECT 'workspace' AS kind, w.id AS owner_id, a.size AS bytes
  FROM attachments a JOIN pages p ON p.id = a.page_id JOIN workspaces w ON w.id = p.workspace_id
  UNION ALL
  SELECT 'workspace', w.id, f.size FROM comment_attachments f JOIN pages p ON p.id = f.page_id JOIN workspaces w ON w.id = p.workspace_id
  UNION ALL
  SELECT 'workspace', w.id, ${drawingBytes}
  FROM surface_items i JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id
  WHERE ${drawingItems}
  UNION ALL
  SELECT 'account', u.id, length(CAST(s.value AS BLOB)) FROM plugin_user_store s JOIN users u ON u.id = s.user_id
  UNION ALL
  SELECT 'account', u.id, length(CAST(s.value AS BLOB)) FROM plugin_user_data s JOIN users u ON u.id = s.user_id
  UNION ALL
  SELECT 'account', id, avatar_bytes FROM users WHERE avatar IS NOT NULL AND avatar_bytes IS NOT NULL
  UNION ALL
  SELECT 'account', u.id, c.bytes FROM custom_icons c JOIN users u ON u.id = c.created_by WHERE c.bytes IS NOT NULL
  UNION ALL
  SELECT 'instance', '', bytes FROM custom_icons WHERE created_by IS NULL AND bytes IS NOT NULL
  UNION ALL
  SELECT 'instance', '', CASE WHEN s.id = 'default' AND json_valid(s.config) AND json_extract(s.config, '$.logo') IS NOT NULL
    AND s.logo_bytes IS NOT NULL THEN s.logo_bytes ELSE 0 END
  FROM instance_settings s
`;

function sameScope(a: PolicyScope, b: PolicyScope): boolean {
  if (a.kind === "instance" || b.kind === "instance") return a.kind === b.kind;
  return a.kind === b.kind && a.id === b.id;
}

/**
 * Workspaces whose current owner is this account or team, resolved exactly as workspaceScope does: the explicit
 * owner first, else for a legacy space its creator if still a direct owner, else its oldest direct owner.
 * Bounded by the scope's own ownership and membership rows.
 */
function ownedWorkspaces(scope: { kind: "account" | "team"; id: string }): SQL {
  if (scope.kind === "team") return sql`SELECT workspace_id FROM workspace_ownership WHERE team_id = ${scope.id}`;
  return sql`
    SELECT workspace_id FROM workspace_ownership WHERE account_id = ${scope.id}
    UNION ALL
    SELECT m.workspace_id FROM workspace_members m
    WHERE m.user_id = ${scope.id} AND m.role = 'owner'
      AND NOT EXISTS (SELECT 1 FROM workspace_ownership o WHERE o.workspace_id = m.workspace_id)
      AND (
        SELECT f.user_id FROM workspace_members f JOIN workspaces w ON w.id = f.workspace_id
        WHERE f.workspace_id = m.workspace_id AND f.role = 'owner'
        ORDER BY CASE WHEN f.user_id = w.created_by THEN 0 ELSE 1 END, f.created_at, f.user_id
        LIMIT 1
      ) = ${scope.id}
  `;
}

/** Reads the scope's counters and live reservations. Callers that check a limit hold the write lock. */
function scopedUsage(db: DbLike, scope: PolicyScope, now: number): Usage {
  const owned = scope.kind === "instance" ? undefined : ownedWorkspaces(scope);
  const inScope = (workspaceId: SQL) => (owned ? sql`${workspaceId} IN (${owned})` : sql`1`);
  const used =
    scope.kind === "instance"
      ? sql`SELECT coalesce(sum(bytes), 0) FROM storage_counters`
      : sql`SELECT coalesce(sum(bytes), 0) FROM storage_counters WHERE kind = 'workspace' AND ${inScope(sql`owner_id`)}`;
  const held =
    scope.kind === "account" ? sql`(SELECT coalesce(sum(bytes), 0) FROM storage_counters WHERE kind = 'account' AND owner_id = ${scope.id})` : sql`0`;
  const row = db.get<Usage>(sql`
    SELECT (${used}) + ${held} AS usedBytes,
      (
        SELECT coalesce(sum(r.bytes), 0) FROM storage_reservations r
        WHERE r.expires_at > ${now} AND ${inScope(sql`r.workspace_id`)} AND (
          -- Copying a PDF can publish its metadata before consuming the matching lease in the same transaction.
          (r.kind = 'write' AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = r.id))
          OR (r.kind = 'mobile' AND EXISTS (SELECT 1 FROM mobile_asset_stages s WHERE s.id = r.id AND s.expires_at > ${now}))
        )
      ) + (
        -- Stages created before migration 0071 already reserved their declared size.
        SELECT coalesce(sum(s.size), 0) FROM mobile_asset_stages s
        LEFT JOIN pages p ON p.id = coalesce(json_extract(s.input, '$.target.pageId'), json_extract(s.input, '$.target.destination.databaseId'))
        WHERE s.expires_at > ${now} AND NOT EXISTS (SELECT 1 FROM storage_reservations r WHERE r.id = s.id)
          AND ${inScope(sql`coalesce(p.workspace_id, json_extract(s.input, '$.target.destination.workspaceId'))`)}
      ) + (
        SELECT coalesce(sum(s.size), 0) FROM file_cell_uploads s
        WHERE s.committed = 0 AND s.expires_at > ${now} AND ${inScope(sql`s.workspace_id`)}
      ) AS reservedBytes
  `);
  return { usedBytes: row?.usedBytes ?? 0, reservedBytes: row?.reservedBytes ?? 0 };
}

export function storageUsage(db: DbLike, scope: PolicyScope): Usage {
  return scopedUsage(db, scope, Date.now());
}

/** Whether someone may know the owner's storage totals: their own account's, or those of a team they belong to. */
export function seesStorageUsage(db: DbLike, userId: string, owner: PolicyScope): boolean {
  if (owner.kind === "instance") return false;
  if (owner.kind === "account") return owner.id === userId;
  return !!db
    .select({ teamId: teamMembers.teamId })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, owner.id), eq(teamMembers.userId, userId), isNull(teamMembers.waitingId)))
    .get();
}

/** A member's own allocation and what they can still add, for the client policy (see `ownStorage`). */
export function memberStorage(db: DbLike, teamId: string, userId: string) {
  const now = Date.now();
  return ownStorage(db, teamId, userId, { poolBytes: storagePool(db, teamId), totals: () => scopedUsage(db, { kind: "team", id: teamId }, now), now });
}

/**
 * The refusal of a write by `actor`. The reason only goes to people who may see the owner's totals. It is left out as
 * well when the write would exceed someone else's allocation, which is not the actor's to know.
 */
function storageLimit(tx: DbLike, owner: PolicyScope, actor: string | null, reason?: StorageLimitReason) {
  const known = reason !== undefined && actor !== null && seesStorageUsage(tx, actor, owner);
  return new HttpError(413, "storage_limit", policyMessage("storage_limit"), known ? { reason } : undefined);
}

/** The reason carried by a storage refusal, to pass on where the error itself isn't the response. */
export function storageLimitReason(error: HttpError): StorageLimitReason | undefined {
  return error.code === "storage_limit" ? (error.data?.reason as StorageLimitReason | undefined) : undefined;
}

function assertCapacity(tx: DbLike, workspaceId: string | null, accountId: string | null, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid storage reservation size");
  if (bytes === 0) return;
  const owner = workspaceId ? workspaceScope(tx, workspaceId) : instance;
  assertCapacityForOwner(tx, owner, accountId, bytes, new Map([[accountId, bytes]]));
}

/** Call before publishing a positive net change to an account's plugin data, in the same write transaction. */
export function assertAccountStorageCapacity(tx: DbLike, userId: string, bytes: number): void {
  assertLocalStorageGrowth(tx, userId, bytes);
}

/** Local images use the instance ceiling, and the uploader's account ceiling when applicable. */
export function assertLocalStorageGrowth(tx: DbLike, userId: string | null, bytes: number): void {
  if (!Number.isSafeInteger(bytes)) throw new RangeError("Invalid storage delta");
  if (bytes > 0) assertCapacityForOwner(tx, userId === null ? instance : { kind: "account", id: userId }, userId, bytes, new Map([[userId, bytes]]));
}

/**
 * Check a positive net change after staging the surface rows, before their transaction can commit. A drawing stays its
 * creator's when someone else changes it, so one person's part can grow while the page as a whole shrinks.
 */
export function checkSurfaceStorageGrowth(tx: DbLike, pageId: string, actor: string, changes: readonly StorageChange[]) {
  if (!changes.some(({ bytes }) => bytes > 0)) return;
  const owner = workspaceScope(tx, pageStorageWorkspace(tx, pageId));
  const growth = owner.kind === "team" && hasStorageAllocations(tx, owner.id) ? attributeGrowth(tx, owner.id, changes) : new Map<string | null, number>();
  if (changes.reduce((total, { bytes }) => total + bytes, 0) > 0) assertCapacityForOwner(tx, owner, actor, 0, growth);
  else assertAllocations(tx, owner, actor, growth, false);
}

/** `growth` says whose bytes they are. With `pendingBytes` at zero, the reservation or rows are already counted. */
function assertCapacityForOwner(tx: DbLike, owner: PolicyScope, actor: string | null, pendingBytes: number, growth: StorageGrowth) {
  const instanceLimit = readPolicy(tx, instance).limits.storageBytes;
  const ownerLimit = owner.kind !== "instance" ? readPolicy(tx, owner).limits.storageBytes : undefined;
  const now = Date.now();
  if (instanceLimit !== undefined && !fits(instanceLimit, scopedUsage(tx, instance, now), pendingBytes)) throw storageLimit(tx, owner, actor, "instance_limit");
  if (ownerLimit !== undefined && !fits(ownerLimit, scopedUsage(tx, owner, now), pendingBytes)) throw storageLimit(tx, owner, actor, "pool_limit");
  assertAllocations(tx, owner, actor, growth, pendingBytes > 0, now);
}

/** Applies once an administrator has allocated part of the team's pool to a member. Other owners have no allocations. */
function assertAllocations(tx: DbLike, owner: PolicyScope, actor: string | null, growth: StorageGrowth, pending: boolean, now = Date.now()) {
  if (owner.kind !== "team" || !hasStorageAllocations(tx, owner.id)) return;
  const totals = () => scopedUsage(tx, owner, now);
  const refusal = allocationRefusal(tx, owner.id, { growth, pending, poolBytes: storagePool(tx, owner.id), totals, now });
  if (refusal === "reserved") throw storageLimit(tx, owner, actor, "reserved_for_members");
  if (refusal) throw storageLimit(tx, owner, actor, actor !== null && refusal.exceeded.includes(actor) ? "member_allocation" : undefined);
}

/** The bytes a team can use at most: its own limit, or the instance's when that is lower. Undefined without a team limit. */
export function storagePool(db: DbLike, teamId: string): number | undefined {
  const own = readPolicy(db, { kind: "team", id: teamId }).limits.storageBytes;
  const ceiling = readPolicy(db, instance).limits.storageBytes;
  return own === undefined ? undefined : Math.min(own, ceiling ?? own);
}

/** A prepared file already counts as reserved bytes against its workspace, its uploader and the instance. */
export function checkWorkspaceStorageCapacity(tx: DbLike, workspaceId: string, accountId: string) {
  // The size only marks whose bytes these are: they are in the totals already.
  assertCapacityForOwner(tx, workspaceScope(tx, workspaceId), accountId, 0, new Map([[accountId, 1]]));
}

const fits = (limit: number, { usedBytes, reservedBytes }: Usage, incoming: number) => incoming <= limit - usedBytes - reservedBytes;

/**
 * Reassigning existing files and drawings consumes the destination owner's allowance. Instance usage is stable. Moving
 * doesn't change who made them: in a team they use the allocation of their creator, not of the person moving them.
 *
 * Pages are the only way stored bytes change owner: a team workspace is created empty, and no route gives an existing
 * workspace to a team. One that does has to check everything the workspace holds here first.
 */
export function checkStorageTransfer(tx: DbLike, pageIds: string[], workspaceId: string, actor: string) {
  const owner = workspaceScope(tx, workspaceId);
  if (owner.kind === "instance") return;
  const limit = readPolicy(tx, owner).limits.storageBytes;
  const allocated = owner.kind === "team" && hasStorageAllocations(tx, owner.id);
  if (limit === undefined && !allocated) return;
  const joined = sql`(SELECT joined_at FROM team_membership_episodes e
    WHERE e.team_id = ${owner.kind === "team" ? owner.id : null} AND e.account_id = c.account_id AND e.removed_at IS NULL)`;
  const incoming = tx
    .all<{ workspaceId: string; accountId: string | null; bytes: number }>(
      sql`
    WITH moved AS (
      SELECT id, workspace_id FROM pages
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(pageIds)})) AND workspace_id <> ${workspaceId}
    ), content(workspace_id, account_id, at, bytes) AS (
      SELECT p.workspace_id, a.created_by, a.created_at, a.size FROM moved p JOIN attachments a ON a.page_id = p.id
      UNION ALL
      SELECT p.workspace_id, f.created_by, f.created_at, f.size FROM moved p JOIN comment_attachments f ON f.page_id = p.id
      UNION ALL
      SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), ${drawingBytes}
      FROM moved p JOIN surface_heads h ON h.page_id = p.id JOIN surface_items i ON i.head = h.pk JOIN surface_scopes s ON s.pk = i.scope
      WHERE ${drawingItems}
    )
    SELECT workspace_id AS workspaceId, CASE WHEN at >= ${joined} THEN account_id END AS accountId, sum(bytes) AS bytes
    FROM content c GROUP BY 1, 2
  `,
    )
    .filter((row) => !sameScope(workspaceScope(tx, row.workspaceId), owner));
  const total = incoming.reduce((sum, { bytes }) => sum + bytes, 0);
  if (!total) return;
  if (limit !== undefined && !fits(limit, scopedUsage(tx, owner, Date.now()), total)) throw storageLimit(tx, owner, actor, "pool_limit");
  if (!allocated) return;
  const growth = new Map<string | null, number>();
  for (const { accountId, bytes } of incoming) growth.set(accountId, (growth.get(accountId) ?? 0) + bytes);
  assertAllocations(tx, owner, actor, growth, true);
}

/** Call inside the same immediate transaction as the staged-upload insert. */
export function reserveStorage(tx: DbLike, { id, workspaceId, accountId, bytes }: StorageWrite, kind: "mobile", expiresAt: number) {
  assertCapacity(tx, workspaceId, accountId, bytes);
  tx.insert(storageReservations).values({ id, workspaceId, accountId, bytes, kind, expiresAt }).run();
}

/** Recheck the live destination in the stage's write transaction before storage and again before publication. */
export function refreshMobileStorageReservation(tx: DbLike, { id, workspaceId, accountId, bytes }: StorageWrite, expiresAt: number) {
  const row = tx.select().from(storageReservations).where(eq(storageReservations.id, id)).get();
  if (expiresAt <= Date.now() || (row && (row.kind !== "mobile" || row.bytes !== bytes || row.expiresAt !== expiresAt))) throw notFound();

  if (!row) {
    // The explicit row replaces the implicit reservation held by a stage created before migration 0071.
    tx.insert(storageReservations).values({ id, workspaceId, accountId, bytes, kind: "mobile", expiresAt }).run();
  } else if (row.workspaceId !== workspaceId || row.accountId !== accountId) {
    tx.update(storageReservations).set({ workspaceId, accountId }).where(eq(storageReservations.id, id)).run();
  }
  // The refreshed reservation already counts toward both limits, including after a change of workspace owner.
  if (bytes > 0) assertCapacityForOwner(tx, workspaceId === null ? instance : workspaceScope(tx, workspaceId), accountId, 0, new Map([[accountId, bytes]]));
}

export function releaseStorage(db: DbLike, id: string) {
  db.delete(storageReservations).where(eq(storageReservations.id, id)).run();
}

/** Consume alongside publishing the final attachment metadata, so no other writer sees the bytes disappear. */
export function consumeStorage(tx: DbLike, { id, workspaceId, bytes }: Omit<StorageWrite, "accountId">) {
  const row = tx.select().from(storageReservations).where(eq(storageReservations.id, id)).get();
  if (!row || row.workspaceId !== workspaceId || row.expiresAt <= Date.now() || bytes > row.bytes) throw notFound();
  releaseStorage(tx, id);
}

export function pageStorageWorkspace(db: DbLike, pageId: string): string {
  const page = db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
  if (!page) throw notFound();
  return page.workspaceId;
}

/** Ordinary uploads take a durable lease before publishing bytes. Long writes renew it while in flight. */
export function beginStorageWrite(db: Db, write: StorageWrite) {
  return beginStorageWrites(db, write, [write]);
}

/** Takes the full reservation for an import batch before writing any file from it. */
export function beginStorageWrites(
  db: Db,
  { workspaceId, accountId }: Pick<StorageWrite, "workspaceId" | "accountId">,
  files: readonly Pick<StorageWrite, "id" | "bytes">[],
) {
  const expiresAt = Date.now() + WRITE_LEASE_MS;
  db.transaction(
    (tx) => {
      assertCapacity(
        tx,
        workspaceId,
        accountId,
        files.reduce((total, { bytes }) => total + bytes, 0),
      );
      for (const { id, bytes } of files) {
        if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid storage reservation size");
        tx.insert(storageReservations).values({ id, workspaceId, accountId, bytes, kind: "write", expiresAt }).run();
      }
    },
    { behavior: "immediate" },
  );
  const renew = setInterval(() => {
    const now = Date.now();
    try {
      db.transaction(
        (tx) => {
          for (const { id } of files) {
            tx.update(storageReservations)
              .set({ expiresAt: now + WRITE_LEASE_MS })
              .where(sql`${storageReservations.id} = ${id} AND ${storageReservations.expiresAt} > ${now}`)
              .run();
          }
        },
        { behavior: "immediate" },
      );
    } catch {
      // The next renewal can retry contention. Publication checks the lease in the transaction.
    }
  }, WRITE_LEASE_MS / 4).unref();
  return {
    close() {
      clearInterval(renew);
      db.transaction(
        (tx) => {
          for (const { id } of files) releaseStorage(tx, id);
        },
        { behavior: "immediate" },
      );
    },
  };
}

/** Saves a new immutable attachment and publishes its metadata, discarding the object if publication fails. */
export async function writeStoredAttachment<T>(
  db: Db,
  store: FileStore,
  write: StorageWrite,
  put: () => Promise<unknown>,
  publish: (tx: DbLike) => { value: T; workspaceId: string } | { value: T },
  onRemoveError?: (error: unknown) => void,
): Promise<T> {
  return holdFiles([write.id], async () => {
    const reservation = beginStorageWrite(db, write);
    let published = false;
    try {
      await put();
      const result = db.transaction(
        (tx) => {
          const result = publish(tx);
          if ("workspaceId" in result) consumeStorage(tx, { ...write, workspaceId: result.workspaceId });
          return result;
        },
        { behavior: "immediate" },
      );
      published = "workspaceId" in result;
      return result.value;
    } finally {
      try {
        if (!published) await store.remove(write.id).catch(onRemoveError ?? (() => undefined));
      } finally {
        reservation.close();
      }
    }
  });
}

/** Use one snapshot across the reservation, stage and attachment checks, including during promotion. */
export function retainsAttachmentObject(db: DbLike, id: string): boolean {
  const now = Date.now();
  return !!db.get(sql`
    SELECT 1 FROM attachments WHERE id = ${id}
    UNION ALL SELECT 1 FROM comment_attachments WHERE id = ${id}
    UNION ALL SELECT 1 FROM storage_reservations WHERE id = ${id} AND expires_at > ${now}
    UNION ALL SELECT 1 FROM file_cell_uploads WHERE attachment_id = ${id} AND committed = 0 AND expires_at > ${now}
    LIMIT 1
  `);
}

/** Removes abandoned leases. Totals exclude them as soon as they expire, even between cleanup passes. */
export function reconcileStorageReservations(db: DbLike, now = Date.now(), kind?: "mobile"): number {
  const filter = kind ? sql`AND kind = ${kind}` : sql``;
  return db.run(sql`DELETE FROM storage_reservations
    WHERE (expires_at <= ${now} OR (kind = 'mobile' AND NOT EXISTS (SELECT 1 FROM mobile_asset_stages WHERE id = storage_reservations.id)))
    ${filter}`).changes;
}

/**
 * Recounts committed bytes from metadata and corrects the counters by the difference. The comparison is one
 * statement, so it reads a single snapshot; writes committed after it move counters and metadata alike, so the
 * difference still holds when it is applied. Only counter rows change: no file, drawing or record is touched.
 */
export function recountStorage(db: Db): StorageDrift {
  const corrections = db.all<{ kind: "workspace" | "account" | "instance"; ownerId: string; delta: number }>(sql`
    SELECT kind, owner_id AS ownerId, sum(bytes) AS delta FROM (
      SELECT kind, owner_id, bytes FROM (${committedBytes})
      UNION ALL
      SELECT kind, owner_id, -bytes FROM storage_counters
    )
    GROUP BY kind, owner_id HAVING sum(bytes) <> 0
  `);
  const memberCorrections = db.all<{ workspaceId: string; accountId: string; delta: number }>(sql`
    SELECT workspace_id AS workspaceId, account_id AS accountId, sum(bytes) AS delta FROM (
      SELECT workspace_id, account_id, bytes FROM (${memberBytes})
      UNION ALL
      SELECT workspace_id, account_id, -bytes FROM storage_member_counters
    )
    GROUP BY workspace_id, account_id HAVING sum(bytes) <> 0
  `);
  db.transaction(
    (tx) => {
      for (const { kind, ownerId, delta } of corrections) {
        const exists =
          kind === "workspace"
            ? sql`EXISTS (SELECT 1 FROM workspaces WHERE id = ${ownerId})`
            : kind === "account"
              ? sql`EXISTS (SELECT 1 FROM users WHERE id = ${ownerId})`
              : sql`1`;
        // A holder removed since the snapshot has already dropped its row; recreating it would count bytes twice.
        tx.run(sql`
          INSERT INTO storage_counters (kind, owner_id, bytes) SELECT ${kind}, ${ownerId}, ${delta} WHERE ${exists}
          ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes
        `);
        tx.run(sql`DELETE FROM storage_counters WHERE kind = ${kind} AND owner_id = ${ownerId} AND (bytes = 0 OR NOT ${exists})`);
      }
      for (const { workspaceId, accountId, delta } of memberCorrections) {
        // Skipped once the person has left or the workspace changed team: its rows were dropped or rebuilt since.
        const exists = sql`EXISTS (
          SELECT 1 FROM workspace_ownership o JOIN team_members m ON m.team_id = o.team_id
          WHERE o.workspace_id = ${workspaceId} AND m.user_id = ${accountId}
        )`;
        tx.run(sql`
          INSERT INTO storage_member_counters (workspace_id, account_id, bytes) SELECT ${workspaceId}, ${accountId}, ${delta} WHERE ${exists}
          ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes
        `);
        tx.run(sql`DELETE FROM storage_member_counters WHERE workspace_id = ${workspaceId} AND account_id = ${accountId} AND (bytes = 0 OR NOT ${exists})`);
      }
    },
    { behavior: "immediate" },
  );
  return [...corrections, ...memberCorrections].reduce<StorageDrift>(
    (drift, { delta }) => ({ rows: drift.rows + 1, bytes: drift.bytes + Math.abs(delta), netBytes: drift.netBytes + delta }),
    { rows: 0, bytes: 0, netBytes: 0 },
  );
}

/**
 * Runs the recount once a day across every process sharing the database: the first caller after the interval
 * claims it. Returns null when it isn't due.
 */
export function recountStorageIfDue(db: Db, now = Date.now(), everyMs = RECOUNT_MS): StorageDrift | null {
  const claimed = db.transaction(
    (tx) => {
      const last = tx.select({ startedAt: storageRecounts.startedAt }).from(storageRecounts).where(eq(storageRecounts.id, "default")).get();
      if (last && now >= last.startedAt && now - last.startedAt < everyMs) return false;
      tx.insert(storageRecounts)
        .values({ id: "default", startedAt: now, finishedAt: null })
        .onConflictDoUpdate({ target: storageRecounts.id, set: { startedAt: now, finishedAt: null } })
        .run();
      return true;
    },
    { behavior: "immediate" },
  );
  if (!claimed) return null;
  const drift = recountStorage(db);
  db.update(storageRecounts).set({ finishedAt: Date.now(), driftRows: drift.rows, driftBytes: drift.bytes }).where(eq(storageRecounts.id, "default")).run();
  return drift;
}

/** The daily recount with its aggregate result logged, for the server's maintenance timer. */
export function runStorageRecount(db: Db, log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void }): void {
  try {
    const drift = recountStorageIfDue(db);
    if (drift?.rows) log.warn({ drift }, "Corrected storage counters that had drifted from file metadata");
    else if (drift) log.info({ drift }, "Storage counters match file metadata");
  } catch (err) {
    log.warn({ err }, "Couldn't recount storage");
  }
}

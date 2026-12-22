import { eq, sql, type SQL } from "drizzle-orm";
import type { Db, DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { storageRecounts, storageReservations } from "./db/storage-schema.js";
import { holdFiles, type FileStore } from "./files.js";
import { HttpError, notFound } from "./http.js";
import { policyMessage } from "./policy-messages.js";
import { readPolicy, workspaceScope, type PolicyScope } from "./policy.js";

type Usage = { usedBytes: number; reservedBytes: number };
export type StorageWrite = { id: string; workspaceId: string | null; bytes: number };
/** Counter rows changed by a recount, the bytes they were off by in total, and the net change. */
export type StorageDrift = { rows: number; bytes: number; netBytes: number };

const instance: PolicyScope = { kind: "instance" };
const WRITE_LEASE_MS = 60 * 60_000;
const RECOUNT_MS = 24 * 60 * 60_000;
// Surface content uses the same byte unit as the per-page bounds, excluding text and sticky notes.
// Keep in step with the storage_counter_surface_item_* triggers in migration 0073.
const drawingBytes = sql`length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128`;
const drawingItems = sql`i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky')`;

/**
 * Committed bytes per holder, read from the metadata the storage_counters triggers follow: workspaces hold files and
 * drawings, including trashed pages and retained drawings in deleted sheets; accounts hold plugin data, avatars and
 * icons; the instance holds the logo and icons whose creator was removed. Same rows as the backfill in migration 0073.
 */
const committedBytes = sql`
  SELECT 'workspace' AS kind, w.id AS owner_id, a.size AS bytes
  FROM attachments a JOIN pages p ON p.id = a.page_id JOIN workspaces w ON w.id = p.workspace_id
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
        -- Stages created before migration 0070 already reserved their declared size.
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

function assertCapacity(tx: DbLike, workspaceId: string | null, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid storage reservation size");
  if (bytes === 0) return;
  const owner = workspaceId ? workspaceScope(tx, workspaceId) : instance;
  assertCapacityForOwner(tx, owner, bytes);
}

/** Call before publishing a positive net change to an account's plugin data, in the same write transaction. */
export function assertAccountStorageCapacity(tx: DbLike, userId: string, bytes: number): void {
  assertLocalStorageGrowth(tx, userId, bytes);
}

/** Local images use the instance ceiling, and the uploader's account ceiling when applicable. */
export function assertLocalStorageGrowth(tx: DbLike, userId: string | null, bytes: number): void {
  if (!Number.isSafeInteger(bytes)) throw new RangeError("Invalid storage delta");
  if (bytes > 0) assertCapacityForOwner(tx, userId === null ? instance : { kind: "account", id: userId }, bytes);
}

/** Check a positive net change after staging the surface rows, before their transaction can commit. */
export function checkSurfaceStorageGrowth(tx: DbLike, pageId: string, bytes: number) {
  if (bytes > 0) assertCapacityForOwner(tx, workspaceScope(tx, pageStorageWorkspace(tx, pageId)), 0);
}

function assertCapacityForOwner(tx: DbLike, owner: PolicyScope, pendingBytes: number) {
  const instanceLimit = readPolicy(tx, instance).limits.storageBytes;
  const ownerLimit = owner.kind !== "instance" ? readPolicy(tx, owner).limits.storageBytes : undefined;
  if (instanceLimit === undefined && ownerLimit === undefined) return;
  const now = Date.now();
  if (instanceLimit !== undefined) assertFits(instanceLimit, scopedUsage(tx, instance, now), pendingBytes);
  if (ownerLimit !== undefined) assertFits(ownerLimit, scopedUsage(tx, owner, now), pendingBytes);
}

/** A prepared file already counts as reserved bytes against its workspace and the instance. */
export function checkWorkspaceStorageCapacity(tx: DbLike, workspaceId: string) {
  assertCapacityForOwner(tx, workspaceScope(tx, workspaceId), 0);
}

function assertFits(limit: number, { usedBytes, reservedBytes }: Usage, incoming: number) {
  if (incoming > limit - usedBytes - reservedBytes) {
    throw new HttpError(413, "storage_limit", policyMessage("storage_limit"));
  }
}

/** Reassigning existing files and drawings consumes the destination owner's allowance. Instance usage is stable. */
export function checkStorageTransfer(tx: DbLike, pageIds: string[], workspaceId: string) {
  const owner = workspaceScope(tx, workspaceId);
  if (owner.kind === "instance") return;
  const limit = readPolicy(tx, owner).limits.storageBytes;
  if (limit === undefined) return;
  const incoming = tx
    .all<{ workspaceId: string; bytes: number }>(
      sql`
    WITH moved AS (
      SELECT id, workspace_id FROM pages
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(pageIds)})) AND workspace_id <> ${workspaceId}
    ), bytes_by_workspace(workspace_id, bytes) AS (
      SELECT p.workspace_id, sum(a.size) FROM moved p JOIN attachments a ON a.page_id = p.id GROUP BY p.workspace_id
      UNION ALL
      SELECT p.workspace_id, sum(${drawingBytes})
      FROM moved p JOIN surface_heads h ON h.page_id = p.id JOIN surface_items i ON i.head = h.pk
      WHERE ${drawingItems} GROUP BY p.workspace_id
    )
    SELECT workspace_id AS workspaceId, sum(bytes) AS bytes FROM bytes_by_workspace GROUP BY workspace_id
  `,
    )
    .reduce((total, row) => (sameScope(workspaceScope(tx, row.workspaceId), owner) ? total : total + row.bytes), 0);
  if (incoming) assertFits(limit, scopedUsage(tx, owner, Date.now()), incoming);
}

/** Call inside the same immediate transaction as the staged-upload insert. */
export function reserveStorage(tx: DbLike, { id, workspaceId, bytes }: StorageWrite, kind: "mobile", expiresAt: number) {
  assertCapacity(tx, workspaceId, bytes);
  tx.insert(storageReservations).values({ id, workspaceId, bytes, kind, expiresAt }).run();
}

/** Recheck the live destination in the stage's write transaction before storage and again before publication. */
export function refreshMobileStorageReservation(tx: DbLike, { id, workspaceId, bytes }: StorageWrite, expiresAt: number) {
  const row = tx.select().from(storageReservations).where(eq(storageReservations.id, id)).get();
  if (expiresAt <= Date.now() || (row && (row.kind !== "mobile" || row.bytes !== bytes || row.expiresAt !== expiresAt))) throw notFound();

  if (!row) {
    // The explicit row replaces the implicit reservation held by a stage created before migration 0070.
    tx.insert(storageReservations).values({ id, workspaceId, bytes, kind: "mobile", expiresAt }).run();
  } else if (row.workspaceId !== workspaceId) {
    tx.update(storageReservations).set({ workspaceId }).where(eq(storageReservations.id, id)).run();
  }
  // The refreshed reservation already counts toward both limits, including after a change of workspace owner.
  if (bytes > 0) assertCapacityForOwner(tx, workspaceId === null ? instance : workspaceScope(tx, workspaceId), 0);
}

export function releaseStorage(db: DbLike, id: string) {
  db.delete(storageReservations).where(eq(storageReservations.id, id)).run();
}

/** Consume alongside publishing the final attachment metadata, so no other writer sees the bytes disappear. */
export function consumeStorage(tx: DbLike, { id, workspaceId, bytes }: StorageWrite) {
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
  return beginStorageWrites(db, write.workspaceId, [write]);
}

/** Takes the full reservation for an import batch before writing any file from it. */
export function beginStorageWrites(db: Db, workspaceId: string | null, files: readonly Pick<StorageWrite, "id" | "bytes">[]) {
  const expiresAt = Date.now() + WRITE_LEASE_MS;
  db.transaction(
    (tx) => {
      assertCapacity(
        tx,
        workspaceId,
        files.reduce((total, { bytes }) => total + bytes, 0),
      );
      for (const { id, bytes } of files) {
        if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid storage reservation size");
        tx.insert(storageReservations).values({ id, workspaceId, bytes, kind: "write", expiresAt }).run();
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
    },
    { behavior: "immediate" },
  );
  return corrections.reduce<StorageDrift>(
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

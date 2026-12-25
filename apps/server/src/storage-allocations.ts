import { sql, type SQL } from "drizzle-orm";
import type { MemberStorage as OwnStorage } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";

/**
 * Storage a team sets aside for its members (docs/API.md › Storage allocations). The team keeps one pool, its
 * `storageBytes` limit, shared by all its workspaces. An allocation reserves part of that pool for one member and is
 * also the most they can use. Their bytes count once, in the pool, and use their allocation first.
 *
 * Bytes are a member's when they created the file or drawing since they last joined. Everything else, such as files of
 * guests and former members, counts in the pool only.
 */
export type MemberStorage = {
  accountId: string;
  /** Null for a member without an allocation, who shares the unassigned space. */
  allocationBytes: number | null;
  usedBytes: number;
  reservedBytes: number;
};

/** Bytes a write adds per account whose allocation they use; null for bytes that count in the pool only. */
export type StorageGrowth = ReadonlyMap<string | null, number>;

/** A changed file or drawing: who made it, when, and the bytes it grew (or, below zero, shrank) by. */
export type StorageChange = { accountId: string | null; at: Date; bytes: number };

type PoolTotals = { usedBytes: number; reservedBytes: number };

export function hasStorageAllocations(db: DbLike, teamId: string): boolean {
  return !!db.get(sql`SELECT 1 FROM storage_allocations WHERE team_id = ${teamId} LIMIT 1`);
}

/** Uploads under way in the team's workspaces, with the account that started them. Same rows as storageUsage counts. */
function heldBytes(spaces: SQL, now: number): SQL {
  return sql`
    SELECT coalesce(r.account_id, s.user_id) AS account_id, r.bytes FROM storage_reservations r
    LEFT JOIN mobile_asset_stages s ON s.id = r.id AND s.expires_at > ${now}
    WHERE r.expires_at > ${now} AND r.workspace_id IN (${spaces}) AND (
      (r.kind = 'write' AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = r.id)) OR (r.kind = 'mobile' AND s.id IS NOT NULL)
    )
    UNION ALL
    SELECT s.user_id, s.size FROM mobile_asset_stages s
    LEFT JOIN pages p ON p.id = coalesce(json_extract(s.input, '$.target.pageId'), json_extract(s.input, '$.target.destination.databaseId'))
    WHERE s.expires_at > ${now} AND NOT EXISTS (SELECT 1 FROM storage_reservations r WHERE r.id = s.id)
      AND coalesce(p.workspace_id, json_extract(s.input, '$.target.destination.workspaceId')) IN (${spaces})
    UNION ALL
    SELECT u.user_id, u.size FROM file_cell_uploads u WHERE u.committed = 0 AND u.expires_at > ${now} AND u.workspace_id IN (${spaces})
  `;
}

/** What the team's members use, by account ID. `allocated` leaves out members without an allocation. */
export function readMemberStorage(db: DbLike, teamId: string, now = Date.now(), allocated = false): MemberStorage[] {
  const spaces = sql`SELECT workspace_id FROM workspace_ownership WHERE team_id = ${teamId}`;
  return db.all<MemberStorage>(sql`
    WITH held AS (${heldBytes(spaces, now)})
    SELECT m.user_id AS accountId, a.bytes AS allocationBytes,
      (SELECT coalesce(sum(c.bytes), 0) FROM storage_member_counters c WHERE c.account_id = m.user_id AND c.workspace_id IN (${spaces})) AS usedBytes,
      (SELECT coalesce(sum(h.bytes), 0) FROM held h WHERE h.account_id = m.user_id) AS reservedBytes
    FROM team_members m LEFT JOIN storage_allocations a ON a.team_id = m.team_id AND a.account_id = m.user_id
    WHERE m.team_id = ${teamId} ${allocated ? sql`AND a.bytes IS NOT NULL` : sql``}
    ORDER BY m.user_id
  `);
}

/** Allocated bytes the member hasn't used: kept free for them. Zero once they use as much as, or more than, they have. */
export function unusedAllocation({ allocationBytes, usedBytes, reservedBytes }: MemberStorage): number {
  return Math.max(0, (allocationBytes ?? 0) - usedBytes - reservedBytes);
}

/** Whose allocation the changes use: the creator's if they made it since they last joined, as the member counters say. */
export function attributeGrowth(db: DbLike, teamId: string, changes: readonly StorageChange[]): StorageGrowth {
  const creators = JSON.stringify([...new Set(changes.map(({ accountId }) => accountId))]);
  const joined = new Map(
    db
      .all<{ accountId: string; joinedAt: number }>(
        sql`SELECT account_id AS accountId, joined_at AS joinedAt FROM team_membership_episodes
          WHERE team_id = ${teamId} AND removed_at IS NULL AND account_id IN (SELECT value FROM json_each(${creators}))`,
      )
      .map(({ accountId, joinedAt }) => [accountId, joinedAt]),
  );
  const growth = new Map<string | null, number>();
  for (const { accountId, at, bytes } of changes) {
    const joinedAt = accountId === null ? undefined : joined.get(accountId);
    const holder = joinedAt !== undefined && at.getTime() >= joinedAt ? accountId : null;
    growth.set(holder, (growth.get(holder) ?? 0) + bytes);
  }
  return growth;
}

/** The members whose own allocation is too small for a write, or space it would take from the other members. */
export type AllocationRefusal = { exceeded: string[] } | "reserved";

/**
 * Why a write doesn't fit the team's allocations, undefined when it does. Everyone whose usage grows stays within their
 * own allocation, and the pool still holds what the other members have left of theirs. `pending` adds the growth to the
 * totals; leave it out when the transaction already contains the write. The caller checks the pool's own limit.
 *
 * Someone's own unused allocation isn't held back from them. It only makes a difference once the pool has shrunk below
 * what is allocated: they can then use what remains after the others' part. A write that also brings bytes without an
 * allocation, such as moving a page with several people's files, has to leave theirs free as well.
 */
export function allocationRefusal(
  tx: DbLike,
  teamId: string,
  {
    growth,
    pending,
    poolBytes,
    totals,
    now,
  }: { growth: StorageGrowth; pending: boolean; poolBytes: number | undefined; totals: () => PoolTotals; now: number },
): AllocationRefusal | undefined {
  const members = readMemberStorage(tx, teamId, now, true);
  const allocated = new Set<string | null>(members.map(({ accountId }) => accountId));
  let unassigned = 0;
  for (const [accountId, bytes] of growth) if (!allocated.has(accountId)) unassigned += bytes;
  const exceeded: string[] = [];
  let held = 0;
  for (const member of members) {
    const grows = Math.max(0, growth.get(member.accountId) ?? 0);
    const usedBytes = member.usedBytes + (pending ? grows : 0);
    if (grows > 0 && usedBytes + member.reservedBytes > member.allocationBytes!) exceeded.push(member.accountId);
    if (grows === 0 || unassigned > 0) held += unusedAllocation({ ...member, usedBytes });
  }
  if (exceeded.length) return { exceeded };
  if (poolBytes === undefined || held === 0) return undefined;
  const { usedBytes, reservedBytes } = totals();
  const incoming = pending ? [...growth.values()].reduce((total, bytes) => total + Math.max(0, bytes), 0) : 0;
  return incoming > poolBytes - usedBytes - reservedBytes - held ? "reserved" : undefined;
}

/**
 * What a member may know about their own part of the team's storage: undefined for a team without allocations and for
 * people outside it. `availableBytes` is the largest upload allocationRefusal and the pool's limit let them add. The
 * other members' unused allocations only lower it, as one total.
 */
export function ownStorage(
  db: DbLike,
  teamId: string,
  accountId: string,
  { poolBytes, totals, now }: { poolBytes: number | undefined; totals: () => PoolTotals; now: number },
): OwnStorage | undefined {
  if (!hasStorageAllocations(db, teamId)) return undefined;
  const members = readMemberStorage(db, teamId, now);
  const own = members.find((member) => member.accountId === accountId);
  if (!own) return undefined;
  const { allocationBytes, usedBytes, reservedBytes } = own;
  const limits: number[] = [];
  if (allocationBytes !== null) limits.push(allocationBytes - usedBytes - reservedBytes);
  if (poolBytes !== undefined) {
    const pool = totals();
    const held = members.reduce((total, member) => total + (member === own ? 0 : unusedAllocation(member)), 0);
    limits.push(poolBytes - pool.usedBytes - pool.reservedBytes - held);
  }
  return { allocationBytes, usedBytes, reservedBytes, availableBytes: limits.length ? Math.max(0, Math.min(...limits)) : null };
}

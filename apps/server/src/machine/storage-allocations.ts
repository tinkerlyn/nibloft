import { t } from "@nibloft/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbLike } from "../db/index.js";
import { storageAllocationRevisions, storageAllocations, teamMembers } from "../db/schema.js";
import { HttpError } from "../http.js";
import { readMemberStorage, unusedAllocation, type MemberStorage } from "../storage-allocations.js";
import { storagePool, storageUsage } from "../storage-quota.js";

const allocationPatch = z.strictObject({
  allocations: z.record(z.string().min(1).max(64), z.int().nonnegative().nullable()).refine((value) => Object.keys(value).length <= 1000),
  reason: z.string().optional(),
});

export function readStorageAllocations(db: DbLike, teamId: string) {
  return db.transaction((tx) => ({
    revision:
      tx.select({ revision: storageAllocationRevisions.revision }).from(storageAllocationRevisions).where(eq(storageAllocationRevisions.teamId, teamId)).get()
        ?.revision ?? 0,
    allocations: tx
      .select({ accountId: storageAllocations.accountId, bytes: storageAllocations.bytes })
      .from(storageAllocations)
      .where(eq(storageAllocations.teamId, teamId))
      .orderBy(asc(storageAllocations.accountId))
      .all(),
  }));
}

const heldBytes = (members: MemberStorage[]) => members.reduce((total, member) => total + unusedAllocation(member), 0);

/** The pool, what of it is in use or set aside, and each member's part. Everything is read in one snapshot. */
export function teamStorageReport(db: DbLike, teamId: string) {
  return db.transaction((tx) => {
    const now = Date.now();
    const members = readMemberStorage(tx, teamId, now);
    const { usedBytes, reservedBytes } = storageUsage(tx, { kind: "team", id: teamId });
    const limitBytes = storagePool(tx, teamId) ?? null;
    const unusedAllocatedBytes = heldBytes(members);
    return {
      pool: {
        limitBytes,
        usedBytes,
        reservedBytes,
        unusedAllocatedBytes,
        // What anyone without an allocation can still add, and what an administrator can still allocate.
        unassignedBytes: limitBytes === null ? null : Math.max(0, limitBytes - usedBytes - reservedBytes - unusedAllocatedBytes),
      },
      members: members.map((member) => ({ ...member, unusedAllocatedBytes: unusedAllocation(member) })),
    };
  });
}

/**
 * Sets, changes or (with null) removes the allocations of the members named; the others keep theirs. Call in an
 * immediate transaction, so that no upload can take the space between the check and the change.
 *
 * What the team already stores and every unused allocation have to fit in its pool together. Lowering an allocation is
 * always possible, also below what the member uses and when the pool has shrunk: it frees no stored bytes.
 */
export function patchStorageAllocations(tx: DbLike, teamId: string, expectedRevision: number, body: unknown) {
  const parsed = allocationPatch.safeParse(body);
  if (!parsed.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  const before = readStorageAllocations(tx, teamId);
  if (before.revision !== expectedRevision) {
    throw new HttpError(412, "storage_allocation_revision_conflict", t("error.revisionConflict"), { revision: before.revision });
  }
  const current = new Map(before.allocations.map(({ accountId, bytes }) => [accountId, bytes]));
  let grows = false;
  for (const [accountId, bytes] of Object.entries(parsed.data.allocations)) {
    const row = and(eq(storageAllocations.teamId, teamId), eq(storageAllocations.accountId, accountId));
    const member = tx
      .select({ id: teamMembers.userId })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, accountId)))
      .get();
    if (!member) throw new HttpError(409, "storage_allocation_not_member", t("error.invalidInput"), { accountId });
    const previous = current.get(accountId);
    if (bytes === null) tx.delete(storageAllocations).where(row).run();
    else if (bytes !== previous) {
      // A first allocation of zero sets no space aside but still limits the member, so it needs a pool like any other.
      grows ||= previous === undefined || bytes > previous;
      tx.insert(storageAllocations)
        .values({ teamId, accountId, bytes })
        .onConflictDoUpdate({ target: [storageAllocations.teamId, storageAllocations.accountId], set: { bytes: sql`excluded.bytes` } })
        .run();
    }
  }
  if (grows) {
    const poolBytes = storagePool(tx, teamId);
    if (poolBytes === undefined) throw new HttpError(409, "storage_pool_required", t("error.invalidInput"));
    const { usedBytes, reservedBytes } = storageUsage(tx, { kind: "team", id: teamId });
    const requiredBytes = usedBytes + reservedBytes + heldBytes(readMemberStorage(tx, teamId, Date.now(), true));
    if (requiredBytes > poolBytes) throw new HttpError(409, "storage_allocations_exceed_pool", t("error.invalidInput"), { poolBytes, requiredBytes });
  }
  return { ...readStorageAllocations(tx, teamId), reason: parsed.data.reason };
}

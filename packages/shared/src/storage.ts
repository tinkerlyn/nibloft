/**
 * Which limit refused a write with `storage_limit` (docs/CLIENT-POLICY.md › Storage refusals). Optional on the wire:
 * without it, show the general message.
 *
 * - `member_allocation`: the person's own allocation in the team is used up.
 * - `reserved_for_members`: what the team has left is set aside for other members.
 * - `pool_limit`: the whole limit of the team or account that owns the workspace is used up.
 * - `instance_limit`: the server's own limit is used up.
 */
export type StorageLimitReason = "member_allocation" | "reserved_for_members" | "pool_limit" | "instance_limit";

/** The caller's own part of a team's storage, in the workspace policy of a team that has allocations. */
export interface MemberStorage {
  /** Set aside for the caller, and the most they can use. Null: they share what isn't set aside for anyone. */
  allocationBytes: number | null;
  /** Files and drawings the caller added since they last joined the team. */
  usedBytes: number;
  /** The caller's uploads in progress. */
  reservedBytes: number;
  /** What the caller can still add before the team refuses it. Null when neither they nor the team have a limit. */
  availableBytes: number | null;
}

import { t, type MessageKey, type StorageLimitReason } from "@nibloft/shared";

const messages = {
  member_allocation: "policy.storage.memberAllocation",
  reserved_for_members: "policy.storage.reservedForMembers",
  pool_limit: "policy.storage.poolLimit",
  instance_limit: "policy.storage.instanceLimit",
} as const satisfies Record<StorageLimitReason, MessageKey>;

/** A reason this version can explain. Older servers send none, and newer ones may send others. */
export function storageLimitReason(value: unknown): StorageLimitReason | undefined {
  return typeof value === "string" && Object.hasOwn(messages, value) ? (value as StorageLimitReason) : undefined;
}

/** Why storage was refused and what helps, or the general message without a reason this version knows. */
export function storageLimitMessage(value?: unknown): string {
  const reason = storageLimitReason(value);
  return t(reason ? messages[reason] : "policy.storageLimit");
}

/** Several refusals under one message: the reason they all have, or none. */
export function sharedStorageLimitReason(reasons: readonly unknown[]): StorageLimitReason | undefined {
  return reasons.every((reason) => reason === reasons[0]) ? storageLimitReason(reasons[0]) : undefined;
}

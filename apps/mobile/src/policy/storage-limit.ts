import type { MessageKey } from "../reuse/i18n";
import type { StorageLimitReason } from "../reuse/storage";

const messages = {
  member_allocation: "policy.storage.memberAllocation",
  reserved_for_members: "policy.storage.reservedForMembers",
  pool_limit: "policy.storage.poolLimit",
  instance_limit: "policy.storage.instanceLimit",
} as const satisfies Record<StorageLimitReason, MessageKey>;

/** The limit a `storage_limit` refusal names. Older servers send none and newer ones may send one this app doesn't know. */
export function storageLimitReason(value: unknown): StorageLimitReason | undefined {
  return typeof value === "string" && Object.hasOwn(messages, value) ? (value as StorageLimitReason) : undefined;
}

const stored = "storage_limit";

/** A storage refusal as one word, for journals that keep a refusal's code alone. */
export function storedStorageLimit(value: unknown): string {
  const reason = storageLimitReason(value);
  return reason ? `${stored}:${reason}` : stored;
}

export const isStorageLimit = (code: unknown): code is typeof stored | `${typeof stored}:${string}` =>
  typeof code === "string" && (code === stored || code.startsWith(stored + ":"));

/** What a refusal kept by `storedStorageLimit` says. */
export const storedStorageLimitKey = (code: string) => storageLimitKey(code.slice(stored.length + 1));

/** What a storage refusal says, in general words unless the server named the limit. */
export function storageLimitKey(value: unknown): MessageKey {
  const reason = storageLimitReason(value);
  return reason ? messages[reason] : "policy.storageLimit";
}

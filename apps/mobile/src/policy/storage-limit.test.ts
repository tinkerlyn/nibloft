import { expect, it } from "vitest";
import { apiError } from "../connection/errors";
import { LOCALES, tIn } from "../reuse/i18n";
import { isStorageLimit, storageLimitKey, storedStorageLimit, storedStorageLimitKey } from "./storage-limit";

const reasons = {
  member_allocation: "policy.storage.memberAllocation",
  reserved_for_members: "policy.storage.reservedForMembers",
  pool_limit: "policy.storage.poolLimit",
  instance_limit: "policy.storage.instanceLimit",
};

it.each(Object.entries(reasons))("keeps the limit %s that a storage refusal names", (reason, key) => {
  const { storageReason } = apiError(413, { error: "storage_limit", message: "Full.", reason }).details;
  expect(storageReason).toBe(reason);
  expect(storageLimitKey(storageReason)).toBe(key);
});

it.each([undefined, null, "", "later_limit", "toString", "__proto__", 7, { reason: "pool_limit" }])(
  "treats the reason %j as a plain storage refusal",
  (reason) => {
    const { details } = apiError(413, { error: "storage_limit", reason });
    expect(details).not.toHaveProperty("storageReason");
    expect(storageLimitKey(reason)).toBe("policy.storageLimit");
  },
);

it.each([...Object.entries(reasons), [undefined, "policy.storageLimit"], ["later_limit", "policy.storageLimit"]])(
  "keeps a refusal for %s as one word that still names the limit",
  (reason, key) => {
    const code = storedStorageLimit(reason);
    expect(code).toBe(reason && reason in reasons ? "storage_limit:" + reason : "storage_limit");
    expect(isStorageLimit(code)).toBe(true);
    expect(storedStorageLimitKey(code)).toBe(key);
  },
);

it("reads a limit it doesn't know from the journal in general words, and nothing else as a storage limit", () => {
  expect(storedStorageLimitKey("storage_limit:later_limit")).toBe("policy.storageLimit");
  expect([null, undefined, 7, "", "cover_storage_limit", "storage_limits", "too_large"].filter(isStorageLimit)).toEqual([]);
});

it("reads the reason from a storage refusal only", () => {
  expect(apiError(413, { error: "too_large", reason: "pool_limit" }).details).not.toHaveProperty("storageReason");
  expect(apiError(409, { error: "storage_limit", reason: "pool_limit" }).details).not.toHaveProperty("storageReason");
});

it.each(LOCALES)("says something different for each limit in %s", (locale) => {
  const messages = [undefined, ...Object.keys(reasons)].map((reason) => tIn(locale, storageLimitKey(reason)));
  expect(new Set(messages).size).toBe(messages.length);
  expect(messages.filter((message) => message.startsWith("policy."))).toEqual([]);
});

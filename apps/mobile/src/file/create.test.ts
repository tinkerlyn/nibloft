import { expect, it } from "vitest";
import { apiError, ConnectionError } from "../connection/errors";
import { fileFailure, fileReceipt } from "./create";

it.each([
  [415, "unsupported_file_type", "typedCreate.notPdf"],
  [422, "invalid_pdf", "typedCreate.invalidPdf"],
  [503, "pdf_validation_unavailable", "error.filePageParserUnavailable"],
  [409, "page_type_leaf", "error.pageTypeLeaf"],
  [409, "page_type_disabled", "typedCreate.disabled"],
  [409, "idempotency_key_reused", "typedCreate.keyReused"],
  [403, "forbidden", "typedCreate.noAccess"],
  [403, "mobile_route_not_allowed", "mobileAccount.updateNeeded"],
] as const)("maps %i %s to a localized failure", (status, error, message) => {
  expect(fileFailure(apiError(status, { error }))?.message).toBe(message);
});

it("uses the server's actual byte limit and never guesses when omitted", () => {
  expect(fileFailure(apiError(413, { error: "storage_limit" }))).toEqual({ message: "policy.storageLimit", retry: true });
  expect(fileFailure(apiError(413, { error: "file_too_large", maxBytes: 7 * 1024 * 1024 }))).toEqual({ message: "typedCreate.tooLargeWithLimit", limit: 7 });
  expect(fileFailure(apiError(413, {}))).toEqual({ message: "typedCreate.tooLarge" });
});

it("keeps the limit a storage refusal names next to the general message the queue acts on", () => {
  expect(fileFailure(apiError(413, { error: "storage_limit", reason: "pool_limit" }))).toEqual({
    message: "policy.storageLimit",
    reason: "pool_limit",
    retry: true,
  });
  expect(fileFailure(apiError(413, { error: "storage_limit", reason: "later_limit" }))).toEqual({ message: "policy.storageLimit", retry: true });
});

it("retains uncertain attempts including receipts for other bytes", () => {
  expect(fileFailure(new ConnectionError("offline"))).toBeUndefined();
  expect(fileFailure(apiError(502, {}))).toBeUndefined();
  const file = { filename: "test.pdf", contentType: "application/pdf", hash: "abc", size: 123 };
  expect(() => fileReceipt({ page: { id: "p", pageType: "file" }, body: { pageType: "file", size: 123, sha256: "wrong" } }, file)).toThrow(ConnectionError);
});

it("reports insufficient space and offers Retry once space is freed", () => {
  expect(fileFailure(new ConnectionError("storage", { serverCode: "pdf_disk_full", delivery: "unsent" }))).toEqual({ message: "mobileDownloads.freeSpace", retry: true });
});

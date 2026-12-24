import { expect, it } from "vitest";
import { keptCopyChanged } from "../../src/connection/assets";
import { ConnectionError } from "../../src/connection/errors";
import { canRetryFile, describeFileRefusal, describeHeldFile, formatFileSize, withoutHeldFileEdits } from "../../src/database/files/refusals";
import { bindFailure, FileCellRefusal, uploadFailure, type KeptFile } from "../../src/database/files/uploads";

const http = (status: number, serverCode?: string, extra: object = {}) =>
  new ConnectionError(status >= 500 ? "server_error" : status === 403 ? "forbidden" : status === 423 ? "locked" : "api_error", {
    status,
    serverCode,
    ...extra,
  });

it.each([
  ["a lost reply", new ConnectionError("timeout", { delivery: "unknown" }), { retry: 0 }],
  ["no connection", new ConnectionError("offline"), { retry: 0 }],
  ["a busy server", http(429, "too_many_requests", { retryAfterMs: 30_000 }), { retry: 30_000 }],
  ["a server error", http(503), { retry: 0 }],
  ["a second attempt on the same stage", http(409, "asset_upload_busy"), { retry: 0 }],
  ["an unfinished stage", http(409, "asset_upload_incomplete"), { retry: 0 }],
  ["a stage the server dropped", http(409, "asset_stage_unavailable"), { restart: true }],
  ["an expired request", http(409, "asset_request_expired"), { restart: true }],
  ["a reused request", http(409, "id_reused"), { restart: true }],
  ["a server reset", http(409, "mobile_generation_changed"), { restart: true }],
  ["the server's size limit", http(413, "file_too_large", { maxBytes: 1024 }), { refuse: { reason: "too_large", maxBytes: 1024 } }],
  ["a storage limit", http(413, "storage_limit"), { refuse: { reason: "storage_limit" } }],
  [
    "a storage limit the server names",
    http(413, "storage_limit", { storageReason: "instance_limit" }),
    { refuse: { reason: "storage_limit", storageReason: "instance_limit" } },
  ],
  ["a slice larger than the limit", new ConnectionError("request_too_large", { delivery: "unsent" }), { refuse: { reason: "too_large" } }],
  ["a digest mismatch", http(422, "asset_upload_mismatch"), { refuse: { reason: "damaged_copy" } }],
  ["a kept copy that shrank", new ConnectionError("storage", { delivery: "unsent", serverCode: keptCopyChanged }), { refuse: { reason: "damaged_copy" } }],
  ["a lock", http(423), { refuse: { reason: "locked" } }],
  ["a missing or hidden row", http(404, "not_found"), { refuse: { reason: "row_unavailable" } }],
  ["no edit access", http(403), { refuse: { reason: "no_permission" } }],
  ["an invalid request", http(400, "invalid_input"), { refuse: { reason: "refused" } }],
  ["a local refusal", new FileCellRefusal({ reason: "too_many_files" }), { refuse: { reason: "too_many_files" } }],
  ["an unexpected local error", new Error("disk"), { retry: 0 }],
])("treats %s as an upload outcome", (_name, error, outcome) => {
  expect(uploadFailure(error)).toEqual(outcome);
});

it("keeps the credential store's own failure as a retry, not as a damaged copy", () => {
  expect(uploadFailure(new ConnectionError("storage"))).toEqual({ retry: 0 });
});

it.each([
  ["This row is locked.", { refuse: { reason: "locked" } }],
  ["This database does not permit edits.", { refuse: { reason: "no_permission" } }],
  ["Advanced cells require access to the database.", { refuse: { reason: "no_permission" } }],
  ["This property cannot be edited.", { refuse: { reason: "property_unavailable" } }],
  ["The row is unavailable offline.", { refuse: { reason: "row_unavailable" } }],
  ["The database is unavailable offline.", { retry: true }],
  ["The database access changed.", { retry: true }],
])("maps the local model's %j to a cell edit outcome", (message, outcome) => {
  expect(bindFailure(new Error(message))).toEqual(outcome);
});

it("refuses a value the shared cell schema rejects as too many files", () => {
  const error = Object.assign(new Error("invalid"), { name: "ZodError" });
  expect(bindFailure(error)).toEqual({ refuse: { reason: "too_many_files" } });
});

const file = (failure: KeptFile["failure"], rowTitle = "Morning log"): KeptFile => ({
  id: "kept",
  databaseId: "database",
  rowId: "row",
  propertyId: "property",
  rowTitle,
  propertyName: "Evidence",
  filename: "notes.txt",
  size: 12,
  mediaType: "text/plain",
  hash: "0".repeat(64),
  queued: false,
  state: "failed",
  failure,
});
const t = (key: string, params?: Record<string, unknown>) => (params ? key + " " + JSON.stringify(params) : key);

it("names the row, the property and what the person can do", () => {
  expect(describeFileRefusal(file({ reason: "too_large", maxBytes: 50 * 1024 * 1024 }), t, (bytes) => bytes / 1024 / 1024 + " MB")).toEqual({
    title: "Morning log",
    label: 'mobileDatabase.fileRefusedLabel {"name":"notes.txt","property":"Evidence"}',
    message: 'mobileDatabase.fileRefusedTooLargeLimit {"size":"50 MB"}',
    canRetry: false,
  });
  expect(describeFileRefusal(file({ reason: "too_large" }), t).message).toBe("mobileDatabase.fileRefusedTooLarge");
  expect(describeFileRefusal(file({ reason: "too_many_files" }), t).message).toBe('mobileDatabase.fileRefusedTooMany {"count":50}');
  expect(describeFileRefusal(file({ reason: "storage_limit" }), t)).toMatchObject({ message: "policy.storageLimit", canRetry: true });
  expect(describeFileRefusal(file({ reason: "storage_limit", storageReason: "member_allocation" }), t)).toMatchObject({
    message: "policy.storage.memberAllocation",
    canRetry: true,
  });
  expect(describeFileRefusal(file({ reason: "locked" }), t)).toMatchObject({ message: "error.pageLocked", canRetry: true });
  expect(describeFileRefusal(file({ reason: "no_permission" }, ""), t)).toMatchObject({ title: "common.untitled", canRetry: true });
});

it("offers Retry only where trying again can help", () => {
  expect(
    ["too_large", "no_permission", "row_unavailable", "property_unavailable", "locked", "too_many_files", "damaged_copy", "refused"].filter((reason) =>
      canRetryFile(reason as never),
    ),
  ).toEqual(["no_permission", "row_unavailable", "property_unavailable", "locked", "refused"]);
});

it("names a file whose cell edit the server refused by why it was refused", () => {
  const held = (heldReason: string): KeptFile => ({ ...file(undefined), state: "held", queued: true, commandId: "edit", heldReason });
  expect(describeHeldFile(held("conflicted"), t)).toEqual({
    title: "Morning log",
    label: 'mobileDatabase.fileRefusedLabel {"name":"notes.txt","property":"Evidence"}',
    message: "mobileDatabase.fileCellChanged",
    retryLabel: "mobileDatabase.addAgain",
  });
  expect(describeHeldFile(held("locked"), t).message).toBe("error.pageLocked");
  expect(describeHeldFile(held("refused"), t).message).toBe("mobileDatabase.fileCellRefused");
  expect(describeHeldFile(held("storage_limit"), t)).toMatchObject({ message: "policy.storageLimit", retryLabel: "surfaceSync.retry" });
});

it("leaves held edits that add a kept file out of the generic list, where they would offer Replace", () => {
  const records = [
    { command: { id: "file edit", type: "row.setCells" } },
    { command: { id: "other edit", type: "row.setCells" } },
    { command: { id: "rename", type: "page.update" } },
  ];
  const held: KeptFile = { ...file(undefined), state: "held", queued: true, commandId: "file edit", heldReason: "conflicted" };
  expect(withoutHeldFileEdits(records, { files: [held], loaded: true })).toEqual([records[1], records[2]]);
  expect(withoutHeldFileEdits(records, { files: [], loaded: true })).toEqual(records);
  // Before the held files are read, any cell edit might be one: none of them offers Replace yet.
  expect(withoutHeldFileEdits(records, { files: [], loaded: false })).toEqual([records[2]]);
});

it("writes a kept file's size in bytes, kilobytes or megabytes", () => {
  expect(formatFileSize(700, "en")).toBe("700 bytes");
  expect(formatFileSize(1, "en")).toBe("1 byte");
  expect(formatFileSize(700, "de")).toBe("700 Byte");
  expect(formatFileSize(48 * 1024 + 100, "en")).toBe("48 kB");
  expect(formatFileSize(1484524, "en")).toBe("1.4 MB");
  expect(formatFileSize(1484524, "de")).toBe("1,4 MB");
});

import { expect, it, vi } from "vitest";
import type { ConnectionClient } from "../../src/connection/client";
import { accountKey } from "../../src/connection/types";
import { databaseSchema, importApi, importUploadTimeout } from "../../src/import/api";
import type { ImportRecord } from "../../src/import/jobs";
import type { FileImportJob } from "../../src/reuse/fileImport";

const signal = new AbortController().signal;
const properties = [
  { name: "Name", type: "title" },
  { name: "Action", type: "button" },
];
const page = (data: unknown) => ({ status: 200, notModified: false, data });

it("reads the advertised database projection instead of exporting rows", async () => {
  const request = vi.fn(async () =>
    page({
      changes: [{ frame: { type: "schema", databaseId: "database", role: "editor", database: { locked: false }, properties } }],
    }),
  );
  const remote = { request } as unknown as ReturnType<ConnectionClient["forAccount"]>;
  expect(await databaseSchema(remote, "database", true, signal)).toEqual({ limited: false, properties, role: "editor" });
  expect(request).toHaveBeenCalledWith("/api/mobile/v1/database/projection?databaseId=database&limit=1", { signal });
});

it.each([{ role: "viewer" }, { database: { locked: true } }, { databaseId: "other" }])("refuses an unavailable projection %#", async (fields) => {
  const request = vi.fn(async () =>
    page({
      changes: [{ frame: { type: "schema", databaseId: "database", role: "editor", database: { locked: false }, properties, ...fields } }],
    }),
  );
  const remote = { request } as unknown as ReturnType<ConnectionClient["forAccount"]>;
  await expect(databaseSchema(remote, "database", true, signal)).rejects.toMatchObject({ code: "forbidden" });
});

it("refuses an export preview for another database and one without a title property", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(page({ database: { id: "other" }, properties }))
    .mockResolvedValueOnce(page({ database: { id: "database" }, properties: [{ name: "Action", type: "button" }] }));
  const remote = { request } as unknown as ReturnType<ConnectionClient["forAccount"]>;
  await expect(databaseSchema(remote, "database", false, signal)).rejects.toMatchObject({ code: "malformed" });
  await expect(databaseSchema(remote, "database", false, signal)).rejects.toMatchObject({ code: "malformed" });
});

const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "account" };
const attempt = { key: "attempt", session: "session", generation: "generation", startedAt: Date.now() };
const baseRow: ImportRecord = {
  id: "local-job",
  account: accountKey(identity),
  destination: { workspaceId: "space", parentId: "parent" },
  files: [{ name: "notes.md", size: 12 }],
  startedAt: Date.now(),
  state: "sending",
  attempt,
};
const session = { session: { id: "session" }, user: { id: "account", role: "member" } };
const fileJob = {
  id: "job",
  workspaceId: "space",
  status: "done",
  startedAt: 1,
  undone: false,
  phase: "done",
  done: 1,
  total: 1,
  sources: ["notes.md"],
  error: null,
  report: { pages: 1, databases: 0, rows: 0, files: 0, links: 0, notes: {}, details: {} },
} satisfies FileImportJob;

function setup(current = session) {
  const request = vi.fn().mockResolvedValueOnce(page(current));
  const postStagedImport = vi.fn().mockResolvedValue(page({ job: fileJob }));
  const readCsv = vi.fn(async () => "Name\nAda");
  const remote = { request, postStagedImport };
  const connection = { pinAccount: async () => remote, forAccount: () => remote } as unknown as ConnectionClient;
  return { request, postStagedImport, readCsv, api: importApi(connection, identity, { readCsv, directory: (id) => id }) };
}

it.each([
  { current: { ...session, user: { ...session.user, id: "different" } }, fault: { code: "identity_mismatch" } },
  { current: { ...session, session: { id: "different" } }, fault: { details: { serverCode: "import_session_changed", delivery: "unsent" } } },
  { current: { ...session, user: { ...session.user, role: "viewer" } }, fault: { code: "forbidden" } },
])("rejects a changed user, session or role before transport %#", async ({ current, fault }) => {
  const f = setup(current);
  await expect(f.api.submit(baseRow, signal, () => {})).rejects.toMatchObject(fault);
  expect(f.postStagedImport).not.toHaveBeenCalled();
  expect(f.readCsv).not.toHaveBeenCalled();
});

it("rejects a job for another workspace", async () => {
  const f = setup();
  f.postStagedImport.mockResolvedValueOnce(page({ job: { ...fileJob, workspaceId: "another" } }));
  await expect(f.api.submit(baseRow, signal, () => {})).rejects.toMatchObject({ code: "malformed" });
});

it.each([
  { account: "another-account", code: "identity_mismatch" },
  { files: [{ name: "notes.json", size: 12 }], code: "invalid_request" },
])("refuses an unsafe staged record before using the device session %#", async ({ code, ...change }) => {
  const f = setup();
  await expect(f.api.submit({ ...baseRow, ...change }, signal, () => {})).rejects.toMatchObject({ code, details: { delivery: "unsent" } });
  expect(f.request).not.toHaveBeenCalled();
  expect(f.postStagedImport).not.toHaveBeenCalled();
});

const csvRow = { ...baseRow, destination: { ...baseRow.destination, databaseId: "db" } };
const result = { imported: 1, createdColumns: ["Quantity"], ignoredColumns: ["ID"] };
it.each([{ imported: "1" }, { imported: -1 }, { createdColumns: [2] }, { ignoredColumns: null }])("rejects a malformed CSV summary %#", async (invalid) => {
  const f = setup();
  f.request.mockResolvedValueOnce(page({ ...result, ...invalid }));
  await expect(f.api.submit(csvRow, signal, () => {})).rejects.toMatchObject({ code: "malformed" });
});

it("verifies the CSV before journaling dispatch and uploading", async () => {
  const f = setup();
  const dispatch = vi.fn();
  const damage = new Error("changed copy");
  f.readCsv.mockRejectedValueOnce(damage);
  await expect(f.api.submit(csvRow, signal, () => {}, dispatch)).rejects.toBe(damage);
  expect(dispatch).not.toHaveBeenCalled();
  expect(f.request).toHaveBeenCalledTimes(1);
});

it("validates the undo counts and includes them in the result", async () => {
  const updated = { ...fileJob, undone: true };
  const f = setup();
  f.request.mockResolvedValueOnce(page({ job: updated, trashed: 1, leftInPlace: 2 }));
  expect(await f.api.undo(fileJob, attempt, signal)).toEqual({ job: updated, trashed: 1, leftInPlace: 2 });
  const invalid = setup();
  invalid.request.mockResolvedValueOnce(page({ job: updated, trashed: -1 }));
  await expect(invalid.api.undo(fileJob, attempt, signal)).rejects.toMatchObject({ code: "malformed" });
});

it("scales the upload timeout with the batch size and caps it for the native transport", () => {
  expect(importUploadTimeout(baseRow.files)).toBeLessThan(importUploadTimeout([{ name: "large.md", size: 100 * 1024 ** 2 }]));
  expect(importUploadTimeout([{ name: "large.zip", size: 500 * 1024 ** 2 }])).toBeLessThanOrEqual(900_000);
});

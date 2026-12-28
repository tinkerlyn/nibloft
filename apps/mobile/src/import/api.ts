import { mobileApiPrefix, type ConnectionClient, type RequestResult } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import { accountKey, type AccountIdentity } from "../connection/types";
import type { FileImportJob, FileImportStatus } from "../reuse/fileImport";
import { csvBody, type Property } from "./csv";
import { keyImportPreviewSchema, type KeyImportPreview } from "../reuse/rowKeys";
import { maxUploadBytes, type CsvResult, type ImportRecord, type Source, type UndoResult, type WriteAttempt } from "./jobs";
import { fileSelectionError } from "./sources";

type Remote = ReturnType<ConnectionClient["forAccount"]>;
const filesRoute = "/api/import/files";
const databaseRoute = (id: string) => "/api/databases/" + encodeURIComponent(id);
const query = (key: string, value: string) => "?" + key + "=" + encodeURIComponent(value);

function data<T>(result: RequestResult<T>): T {
  if (result.notModified || result.data === undefined || result.data === null) throw new ConnectionError("malformed");
  return result.data;
}

function jobFrom(value: unknown, workspaceId: string): FileImportJob {
  const job = record(value);
  const report = record(job.report);
  if (
    !job.id ||
    typeof job.id !== "string" ||
    job.workspaceId !== workspaceId ||
    typeof job.startedAt !== "number" ||
    !["running", "done", "failed"].includes(String(job.status)) ||
    typeof job.undone !== "boolean" ||
    typeof job.phase !== "string" ||
    typeof job.done !== "number" ||
    typeof job.total !== "number" ||
    !strings(job.sources) ||
    typeof report.pages !== "number" ||
    typeof report.databases !== "number" ||
    typeof report.rows !== "number" ||
    !report.notes ||
    !report.details
  )
    throw new ConnectionError("malformed");
  return value as FileImportJob;
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((part) => typeof part === "string");

export type SchemaPreview = { properties: Property[]; limited: boolean; /** What the person may do with the whole database. Absent with `limited`. */ role?: "editor" | "full" };

export async function databaseSchema(remote: Remote, id: string, projection: boolean, signal: AbortSignal): Promise<SchemaPreview> {
  let properties: unknown;
  let role: SchemaPreview["role"];
  if (projection) {
    const path = mobileApiPrefix + "/database/projection" + query("databaseId", id) + "&limit=1";
    const { changes } = record(data(await remote.request(path, { signal })));
    const change = Array.isArray(changes) ? changes.map(record).find(({ frame }) => record(frame).type === "schema") : undefined;
    const frame = record(change?.frame);
    if (frame.databaseId !== id || record(frame.database).locked || !["editor", "full"].includes(String(frame.role))) throw new ConnectionError("forbidden");
    properties = frame.properties;
    role = frame.role as SchemaPreview["role"];
  } else {
    // S12b installations can return the names and types via JSON export.
    // That shape excludes button properties and does not report structure locks.
    const response = record(
      data(
        await remote.request(databaseRoute(id) + "/export?format=json", {
          signal,
          maxResponseBytes: 32 * 1024 * 1024,
        }),
      ),
    );
    if (record(response.database).id !== id) throw new ConnectionError("malformed");
    properties = response.properties;
  }
  if (!Array.isArray(properties) || !properties.some((property) => record(property).type === "title")) throw new ConnectionError("malformed");
  const columns = properties.map((property: unknown) => {
    const { name, type } = record(property);
    if (typeof name !== "string" || typeof type !== "string") throw new ConnectionError("malformed");
    return { name, type };
  });
  return { properties: columns, limited: !projection, ...(role && { role }) };
}

/** What the keys in the file would give. Only the server knows which are free: it is asked before the import, and nothing is written. */
export async function checkKeys(remote: Remote, databaseId: string, csv: string, signal: AbortSignal): Promise<KeyImportPreview> {
  const answer = data(
    await remote.request(databaseRoute(databaseId) + "/import/keys", {
      method: "POST",
      body: csvBody(csv, true),
      signal,
      timeoutMs: 120_000,
      maxResponseBytes: 16 * 1024 * 1024,
    }),
  );
  const preview = keyImportPreviewSchema.safeParse(answer);
  if (!preview.success) throw new ConnectionError("malformed");
  return preview.data;
}

export function importUploadTimeout(files: readonly Source[]) {
  // Allow setup time, then budget for a sustained 600 KiB/s upload.
  return Math.min(900_000, 30_000 + Math.ceil((files.reduce((sum, file) => sum + file.size, 0) * 1000) / (600 * 1024)));
}

export function importApi(
  connection: ConnectionClient,
  identity: AccountIdentity,
  source: { directory(id: string): string; readCsv(id: string, file: Source): Promise<string> },
) {
  async function forAttempt(attempt: WriteAttempt, signal: AbortSignal) {
    const remote = await connection.pinAccount(identity);
    const current = record(data(await remote.request(mobileApiPrefix + "/sessions/current", { signal })));
    if (record(current.user).id !== identity.userId) throw new ConnectionError("identity_mismatch");
    if (record(current.session).id !== attempt.session) {
      // A receipt cannot be replayed through another authorization.
      throw new ConnectionError("api_error", { serverCode: "import_session_changed", delivery: "unsent" });
    }
    const role = record(current.user).role;
    if (role !== "member" && role !== "admin") throw new ConnectionError("forbidden", { status: 403 });
    return { remote, contentWrite: { id: attempt.key, generation: attempt.generation } };
  }

  return {
    async submit(row: ImportRecord, signal: AbortSignal, progress: (percent: number) => void, dispatch: () => Promise<void> = async () => {}) {
      if (row.account !== accountKey(identity)) throw new ConnectionError("identity_mismatch", { delivery: "unsent" });
      if (!row.destination.databaseId && fileSelectionError(row.files)) throw new ConnectionError("invalid_request", { delivery: "unsent" });
      const { remote, contentWrite } = await forAttempt(row.attempt!, signal);
      const { databaseId, workspaceId, parentId } = row.destination;
      if (databaseId) {
        const csv = await source.readCsv(row.id, row.files[0]!);
        await dispatch();
        const result = data(
          await remote.request<CsvResult>(databaseRoute(databaseId) + "/import", {
            method: "POST",
            body: csvBody(csv, row.createColumns ?? true, row.keepKeys),
            signal,
            contentWrite,
            timeoutMs: 120_000,
          }),
        );
        if (!Number.isSafeInteger(result.imported) || result.imported < 0 || !strings(result.createdColumns) || !strings(result.ignoredColumns) ||
          (result.keptKeys !== undefined && !Number.isSafeInteger(result.keptKeys)))
          throw new ConnectionError("malformed");
        return { csv: result };
      }
      const result = data(
        await remote.postStagedImport<FileImportStatus>(
          {
            workspaceId,
            parentId,
            directory: source.directory(row.id),
            files: row.files,
            dispatch,
            limit: maxUploadBytes,
            progress,
          },
          { signal, contentWrite, timeoutMs: importUploadTimeout(row.files) },
        ),
      );
      return { job: jobFrom(result.job, workspaceId) };
    },
    async status(workspaceId: string, signal: AbortSignal) {
      const result = data(await connection.forAccount(identity).request<FileImportStatus>(filesRoute + query("workspaceId", workspaceId), { signal }));
      return result.job === null ? null : jobFrom(result.job, workspaceId);
    },
    async undo(job: FileImportJob, attempt: WriteAttempt, signal: AbortSignal) {
      const { remote, contentWrite } = await forAttempt(attempt, signal);
      const result = data(
        await remote.request<UndoResult>(filesRoute + "/" + encodeURIComponent(job.id) + "/undo", {
          method: "POST",
          contentWrite,
          signal,
        }),
      );
      const updated = jobFrom(result.job, job.workspaceId);
      const { trashed, leftInPlace } = result;
      if (
        updated.id !== job.id ||
        !updated.undone ||
        !Number.isSafeInteger(trashed) ||
        trashed < 0 ||
        (leftInPlace !== undefined && (!Number.isSafeInteger(leftInPlace) || leftInPlace < 0))
      )
        throw new ConnectionError("malformed");
      return { job: updated, trashed, leftInPlace };
    },
  };
}

import { mobileApiPrefix, type ConnectionClient } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { fileCheckpoint, type FileCheckpoint, type FileRead } from "../ink/sync/fileCheckpoint";
import type { FileIdentity } from "../ink/sync/annotations";
import { storedValue } from "../ink/sync/stored";
import { activeFileInk, inkGrant } from "../ink/sync/cache";
import { annotationIdSchema, annotationInput } from "../reuse/content";
import { MOBILE_ANNOTATION_PAGE_MAX, mobileAssetIdentitySchema, type MobileAnnotationRead } from "../reuse/contracts";
import type { Replica, WriteTransaction } from "../storage";
import { guardCommit } from "../storage/transaction";
import { DownloadFenced } from "./store";
import { bodyBeforeSend, DownloadFailure, type BodyDownloader, type BodyRequest } from "./wire";

const identitySchema = mobileAssetIdentitySchema.pick({ id: true, sha256: true });
const maxResponseBytes = 8 * 1024 ** 2;
const maxSnapshotBytes = 32 * 1024 ** 2;
const maxPages = 128;
const maxCatchUps = 4;
const token = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 512;
const encoder = new TextEncoder();
const cost = (text: string) => encoder.encode(text).byteLength;
type Row = { id: string; rev: number; value: string; bytes: number };

function sameFile(read: FileRead | undefined, generation: string, file: FileIdentity) {
  return read?.incarnation === generation && read.file_id === file.id && read.file_sha256 === file.sha256;
}

function* publish(tx: WriteTransaction, input: BodyRequest, previous: FileCheckpoint, file: FileIdentity, cursor: string, rows: Map<string, Row>) {
  const { pageId, generation } = input;
  const grant = yield* inkGrant(tx, pageId);
  if (grant?.type !== "file" || grant.generation !== generation) throw new DownloadFenced();
  if (grant.source) yield* tx.run({ table: "ink_sources", key: pageId }, "INSERT OR IGNORE INTO ink_sources VALUES (?, ?)", [pageId, grant.source]);
  const current = yield* fileCheckpoint(tx, pageId);
  const changed =
    current.read?.incarnation !== previous.read?.incarnation ||
    current.read?.file_id !== previous.read?.file_id ||
    current.read?.file_sha256 !== previous.read?.file_sha256 ||
    current.read?.cursor !== previous.read?.cursor ||
    current.revisions.length !== previous.revisions.length ||
    current.revisions.some(({ id, revision }, index) => id !== previous.revisions[index]!.id || revision !== previous.revisions[index]!.revision);
  const receipts = yield* tx.all<{ generation: string; id: string | null; hash: string | null }>(
    "SELECT generation, receipt->>'attachmentId' AS id, intent->>'$.file.hash' AS hash FROM file_page_outbox WHERE receipt->>'pageId' = ?",
    [pageId],
  );
  if (receipts.some((receipt) => receipt.generation !== generation || receipt.id !== file.id || receipt.hash !== file.sha256))
    throw new DownloadFailure("body_unavailable");
  const same = sameFile(current.read, generation, file);
  // The legacy journal carries no file binding. Do not switch a mounted
  // canvas out from under an old gesture, even if it opens during publication.
  if (!same) {
    const checkReader = (): undefined => {
      const replacing = current.read !== undefined;
      const allowed = input.canPublishFile?.(file.id, file.sha256, replacing) ?? !replacing;
      if (!allowed) throw new DownloadFailure("body_unavailable");
    };
    checkReader();
    guardCommit(tx, checkReader);
  }
  // Load also starts foreground sync. It may have committed the exact
  // same GET while this one was in flight. Compare the entire projection
  // under the writer lock and reuse it without rewriting any foreground row.
  if (changed) {
    if (!same || current.read?.cursor !== cursor || current.revisions.length !== rows.size) throw new DownloadFailure("integrity");
    const confirmed = yield* tx.all<{ id: string; revision: number; value: string }>("SELECT id,revision,value FROM file_ink_annotations WHERE page_id = ?", [
      pageId,
    ]);
    for (const { id, revision, value } of confirmed) {
      const row = rows.get(id);
      if (!row || row.rev !== revision || row.value !== value) throw new DownloadFailure("integrity");
    }
  }
  const commands = yield* tx.all<{ annotation_id: string; type: string }>(
    `SELECT annotation_id,type FROM file_ink_commands WHERE page_id = ? AND ${activeFileInk} ORDER BY sequence`,
    [pageId],
  );
  // Old commands have no independent file or revision binding. Never
  // manufacture one for a queued edit, a frozen retry or a failed gesture.
  const revisions = new Map(current.revisions.map(({ id, revision }) => [id, revision]));
  if (commands.length && !same) throw new DownloadFailure("body_unavailable");
  const created = new Set<string>();
  for (const { annotation_id, type } of commands) {
    if (type === "create") created.add(annotation_id);
    const rev = revisions.get(annotation_id);
    if ((rev === undefined && !created.has(annotation_id)) || rev !== rows.get(annotation_id)?.rev) throw new DownloadFailure("integrity");
  }
  if (changed) return;
  if (same && current.revisions.some(({ id, revision }) => (rows.get(id)?.rev ?? revision) < revision)) throw new DownloadFailure("integrity");
  yield* tx.run({ table: "file_ink_annotations", key: pageId }, "DELETE FROM file_ink_annotations WHERE page_id = ?", [pageId]);
  for (const { id, rev, value } of rows.values()) {
    yield* tx.run({ table: "file_ink_annotations", key: id }, "INSERT INTO file_ink_annotations(page_id,id,revision,value) VALUES (?,?,?,?)", [
      pageId,
      id,
      rev,
      value,
    ]);
  }
  yield* tx.run(
    { table: "file_ink_reads", key: pageId },
    "INSERT OR REPLACE INTO file_ink_reads(page_id,incarnation,cursor,file_id,file_sha256) VALUES (?,?,?,?,?)",
    [pageId, generation, cursor, file.id, file.sha256],
  );
}

export function supportsPdf(connection: Pick<ConnectionClient, "getSnapshot">, identity: AccountIdentity) {
  return connection
    .getSnapshot()
    .profiles.some(
      ({ profile }) =>
        profile.issuer === identity.issuer && profile.instanceId === identity.instanceId && profile.descriptor.operations.annotations?.reconcile === true,
    );
}

// A first page may already prove replacement even if the continuation
// fails. Preserve the underlying cancellation or Retry-After for the queue.
export class PdfChanged extends Error {}

/** Start from a full read. A partial response, reset or interrupted continuation
 * cannot advance the reader's checkpoint or overwrite foreground ink. */
export function pdfDownloader(replica: Replica, connection: Pick<ConnectionClient, "pinAccount" | "getSnapshot">, identity: AccountIdentity): BodyDownloader {
  return {
    kind: "file",
    async fetch(input) {
      const { pageId, generation, signal } = input;
      const previous = await replica.readSnapshot((tx) => fileCheckpoint(tx, pageId), { signal });
      const account = await connection.pinAccount(identity);
      const check = (): undefined => {
        if (signal.aborted || !supportsPdf(connection, identity)) throw new DownloadFailure("body_unavailable");
      };
      const beforeSend = bodyBeforeSend(input, Object.assign(check, { checkAtDispatch: check }));
      const params = new URLSearchParams({ pageId, incarnation: generation });
      const rows = new Map<string, Row>();
      const seen = new Set<string>();
      let file: FileIdentity | undefined;
      const round = new Set<string>();
      const revisions = new Map<string, number>();
      let checkpoint: number | undefined;
      let head: number | undefined;
      let catchUps = 0;
      let processedBytes = 0;
      const record = (id: string, revision: number) => {
        if (!annotationIdSchema.safeParse(id).success || round.has(id) || !Number.isSafeInteger(revision) || revision <= (revisions.get(id) ?? 0))
          throw new DownloadFailure("integrity");
        round.add(id);
        revisions.set(id, revision);
      };
      try {
        for (let index = 0; index < maxPages; index++) {
          await beforeSend?.();
          const response = await account
            .request<MobileAnnotationRead>(`${mobileApiPrefix}/annotations?${params}`, { beforeSend, signal, maxResponseBytes })
            .catch((error: unknown) => {
              if (error instanceof ConnectionError && ["file_changed", "file_unavailable"].includes(error.details.serverCode ?? ""))
                throw new DownloadFailure("body_unavailable");
              throw error;
            });
          check();
          const page = response.notModified ? undefined : response.data;
          if (page?.status === "reset" && page.reason === "file_changed") throw new DownloadFailure("body_unavailable");
          if (
            response.status !== 200 ||
            !page ||
            page.status !== "page" ||
            page.incarnation !== generation ||
            ("pageId" in page && page.pageId !== pageId) ||
            page.mode !== (checkpoint === undefined ? "full" : "delta") ||
            !identitySchema.safeParse(page.file).success ||
            !Number.isSafeInteger(page.head) ||
            page.head < (checkpoint ?? 0) ||
            (head !== undefined && head !== page.head) ||
            !Array.isArray(page.annotations) ||
            !Array.isArray(page.deleted) ||
            page.annotations.length + page.deleted.length > MOBILE_ANNOTATION_PAGE_MAX ||
            (checkpoint === undefined && page.deleted.length) ||
            (page.head === checkpoint && (page.annotations.length || page.deleted.length || page.next !== null))
          )
            throw new DownloadFailure("integrity");
          if (file && (file.id !== page.file.id || file.sha256 !== page.file.sha256)) throw new DownloadFailure("body_unavailable");
          file ??= page.file;
          head ??= page.head;
          for (const entry of page.annotations) {
            if (!entry || entry.attachmentId !== file.id || (entry.fileSha !== null && entry.fileSha !== file.sha256) || entry.deletedAt !== null)
              throw new DownloadFailure("integrity");
            record(entry.id, entry.rev);
            const parsed = annotationInput.safeParse({ ...entry, fileSha: entry.fileSha ?? undefined });
            if (!parsed.success || Math.min(...parsed.data.anchor.pages.map(({ page }) => page)) !== entry.page) throw new DownloadFailure("integrity");
            const { id, kind, color, rev, page: first } = entry;
            // Keep the validated wire key order, as FileInkSync does. The
            // schema reorders stroke keys even on the very same GET. The
            // same stored form as FileInkSync: ink as before, text marks with
            // their note.
            const value = JSON.stringify(storedValue({ id, kind, color, anchor: entry.anchor, rev, page: first, comment: entry.comment ?? null }));
            const size = cost(pageId) + cost(id) + 8 + cost(value);
            processedBytes += size;
            if (processedBytes > maxSnapshotBytes) throw new DownloadFailure("integrity");
            rows.set(id, { id, rev, value, bytes: size });
          }
          for (const gone of page.deleted) {
            if (!gone) throw new DownloadFailure("integrity");
            record(gone.id, gone.revision);
            rows.delete(gone.id);
          }
          if (page.next !== null) {
            if (!token(page.next) || page.cursor !== null || (!page.annotations.length && !page.deleted.length) || seen.has(page.next))
              throw new DownloadFailure("integrity");
            seen.add(page.next);
            params.delete("since");
            params.set("next", page.next);
            continue;
          }
          const { cursor } = page;
          if (!cursor || !token(cursor) || (seen.has(cursor) && (head !== checkpoint || cursor !== params.get("since"))))
            throw new DownloadFailure("integrity");
          // A single full response is transactional. Across continuations a
          // row can move past the frozen head. Follow each completed cursor
          // until a delta observes an unchanged head. Share all limits.
          if (index > 0 && head !== checkpoint) {
            if (++catchUps > maxCatchUps) throw new DownloadFailure("integrity");
            seen.add(cursor);
            checkpoint = head;
            head = undefined;
            round.clear();
            params.delete("next");
            params.set("since", cursor);
            continue;
          }
          const original = file;
          const prefix = `pdf:${file.sha256}:`;
          if (
            input.previousRequiredAssets?.[0] === file.id &&
            input.previousVersion?.startsWith(prefix) &&
            Number(input.previousVersion.slice(prefix.length)) > head
          )
            throw new DownloadFailure("integrity");
          // Match removePages' SQLite ordering. Charge only final rows and
          // their proof, even when a catch-up replaced or deleted a row.
          const ownership = [...rows.keys()].sort().map((id) => [id, rows.get(id)!.rev]);
          const rowBytes = [...rows.values()].reduce((sum, row) => sum + row.bytes, 0);
          return {
            version: prefix + head,
            bytes: encoder.encode(JSON.stringify([cursor, ownership])),
            dependencies: [],
            requiredAssets: [file.id],
            stage: {
              bytes: rowBytes + cost(pageId) + cost(generation) + cost(cursor) + cost(file.id) + cost(file.sha256),
              *publish(tx) {
                check();
                guardCommit(tx, check);
                yield* publish(tx, input, previous, original, cursor, rows);
              },
            },
          };
        }
        throw new DownloadFailure("integrity");
      } catch (error) {
        if (file && previous.read && !sameFile(previous.read, generation, file)) throw new PdfChanged("PDF replaced", { cause: error });
        throw error;
      }
    },
    verify: (body) =>
      !!body.stage &&
      body.bytes.byteLength > 0 &&
      /^pdf:[0-9a-f]{64}:[0-9]+$/.test(body.version) &&
      body.requiredAssets.length === 1 &&
      !!body.requiredAssets[0],
    bytes: (body) => body.bytes.byteLength,
  };
}

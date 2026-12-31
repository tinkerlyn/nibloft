import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db, DbLike } from "./db/index.js";
import { attachments, commentAttachments, fileCellUploads, filePageBodies } from "./db/schema.js";
import { t } from "@nibloft/shared";
import { dropAbandonedCommentFiles } from "./comment-files.js";
import { cleanFilePageStages, fileStore, isFileBusy } from "./files.js";
import { isNoStore, isNotModified, KEPT_FILE } from "./http.js";
import { cleanImageCache } from "./image-variants.js";
import { cleanPdfPageCache } from "./pdf.js";
import { retainsAttachmentObject, reconcileStorageReservations } from "./storage-quota.js";

export type AttachmentRow = typeof attachments.$inferSelect;
/** What sending a file needs to know of it: one of a page, or of a comment. */
export type StoredFile = Pick<AttachmentRow, "id" | "filename" | "mimeType" | "size">;

export function insertAttachment(db: DbLike, input: typeof attachments.$inferInsert) {
  return db.insert(attachments).values(input).returning().get();
}

export { uploadsDir } from "./files.js";

/** Keeps a cover attachment record when another use still needs to serve the file. */
export function attachmentStillReferenced(db: DbLike, id: string): boolean {
  const url = `/api/attachments/${id}`;
  return !!db.get(sql`
    SELECT 1 FROM pages
    WHERE cover = ${url} OR instr(content_json, ${id}) OR instr(props, ${id})
    UNION ALL SELECT 1 FROM page_snapshots WHERE instr(content, ${id})
    LIMIT 1
  `);
}

// Types the browser may display inline. Anything else (HTML, SVG, scripts…) is always downloaded,
// so an uploaded file can never run code in the app's origin.
const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "audio/ogg",
  "text/plain",
]);

/**
 * Whether the browser may be sent to the bucket for this request. Scripts reading a file (the PDF reader's fetch, with
 * ranges and cookies) can't follow a redirect to another origin: the browser then sends `Origin: null` and the bucket
 * would have to allow credentials and expose its range headers. Those get the file through the server; navigations,
 * images and media (which don't need CORS) still go straight to the bucket. Browsers without Sec-Fetch-Mode are
 * redirected as before.
 */
const mayRedirect = (fetchMode: string | undefined) => fetchMode !== "cors" && fetchMode !== "same-origin";

/** The request's Sec-Fetch-Mode ("navigate", "no-cors", "cors"…), for `sendAttachment`. */
export const fetchModeOf = (req: FastifyRequest) => {
  const mode = req.headers["sec-fetch-mode"];
  return typeof mode === "string" ? mode : undefined;
};

/**
 * Sends an attached file. A `range` header ("bytes=0-1023") gets that part only, so that videos can be played from
 * any point without being downloaded whole first. With a bucket that allows it (FILES_S3_REDIRECT), the browser is
 * sent to a link signed for a few minutes instead: access has been checked by then.
 *
 * Browsers keep a file but ask before each use: whoever lost access is refused at once, everyone else gets a 304. The
 * bytes under an id never change, so the id names them. An answer marked no-store has no such name.
 */
export async function sendAttachment(
  reply: FastifyReply,
  dataDir: string,
  a: StoredFile,
  opts: {
    download?: boolean;
    range?: string;
    fetchMode?: string;
    noStore?: boolean;
    verified?: { etag: string; ifRange?: string; head?: boolean; authorize: () => void };
  } = {},
) {
  const { verified } = opts;
  const etag = verified?.etag ?? (opts.noStore || isNoStore(reply) ? undefined : `"${a.id}"`);
  const ifRange = verified ? verified.ifRange : reply.request.headers["if-range"];
  const range = ifRange !== undefined && ifRange !== etag ? undefined : opts.range;
  const store = fileStore(dataDir);
  const inline = !opts.download && INLINE_TYPES.has(a.mimeType);
  const contentType = inline ? a.mimeType : "application/octet-stream";
  if (opts.noStore) reply.header("cache-control", "private, no-store");
  const signed = !opts.noStore && mayRedirect(opts.fetchMode) ? store.signedUrl(a.id, { filename: a.filename, contentType, inline }) : null;
  if (signed) return reply.header("cache-control", "private, no-store").redirect(signed, 302);
  const describe = () =>
    reply
      .header("content-type", contentType)
      .header("accept-ranges", "bytes")
      .header("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.filename)}`)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header("cache-control", opts.noStore ? "private, no-store" : KEPT_FILE);
  // The headers go with it: the browser replaces those of its copy, so a rule changed since then applies to it too.
  if (!verified && etag && isNotModified(reply, etag)) return describe().send();
  let part: ReturnType<typeof byteRange> = null;
  let size: number | null = null;
  if (range || verified?.head) {
    size = await store.size(a.id);
    verified?.authorize();
    if (size === null) return notFoundFile(reply);
    if (verified && size !== a.size) return notFoundFile(reply);
    if (range) part = byteRange(range, size);
    if (part === "unsatisfiable") {
      if (verified) reply.header("etag", verified.etag).header("accept-ranges", "bytes");
      return reply.status(416).header("content-range", `bytes */${size}`).send();
    }
  }
  const opened = verified?.head ? null : await store.open(a.id, part ?? undefined);
  if (!verified?.head) {
    if (verified) {
      try {
        verified.authorize();
      } catch (error) {
        opened?.stream.destroy();
        throw error;
      }
      if (opened && opened.size !== a.size) {
        opened.stream.destroy();
        return notFoundFile(reply);
      }
    }
    if (!opened) return notFoundFile(reply);
    size = opened.size;
  }
  if (etag) reply.header("etag", etag);
  if (part) reply.status(206).header("content-range", `bytes ${part.start}-${part.end}/${size}`);
  describe().header("content-length", part ? part.end - part.start + 1 : size!);
  // Only the headers are sent: nothing to transfer.
  if (reply.request.method === "HEAD") opened?.stream.destroy();
  return reply.send(opened?.stream);
}

const notFoundFile = (reply: FastifyReply) => reply.status(404).send({ error: "not_found", message: t("error.fileNotFound") });

/** A single range of bytes ("bytes=500-", "bytes=-500", "bytes=0-99"); null when the header isn't one we take. */
export function byteRange(header: string, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end: number;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

/** The latest pass per data folder, and whether it has started (a pass not started yet also covers later deletions). */
const cleaning = new Map<string, { pass: Promise<number>; started: boolean }>();
const backups = new Map<string, { count: number; deferred: boolean }>();

/** Defers orphan removal while a backup reads originals from the filesystem or bucket. */
export function holdBackupFiles(db: Db, dataDir: string, onError: (error: unknown) => void) {
  const state = backups.get(dataDir) ?? { count: 0, deferred: false };
  backups.set(dataDir, state);
  state.count++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--state.count > 0) return;
    backups.delete(dataDir);
    if (state.deferred) void cleanOrphanFiles(db, dataDir).catch(onError);
  };
}

async function removeOrphanFile(db: Db, dataDir: string, id: string): Promise<boolean> {
  if (isFileBusy(id)) return false;
  // An upload may have published its attachment while cleanup was waiting for I/O.
  if (retainsAttachmentObject(db, id)) return false;
  const backup = backups.get(dataDir);
  if (backup) {
    backup.deferred = true;
    return false;
  }
  await fileStore(dataDir).remove(id);
  return true;
}

/** Reclaims files for a known batch of deleted attachments. Regular sweeps handle caches and interrupted removals. */
export async function cleanDeletedAttachments(db: Db, dataDir: string, ids: string[]): Promise<void> {
  for (const id of ids) await removeOrphanFile(db, dataDir, id);
}

/**
 * Removes files whose attachment row is gone (deleted pages or workspaces). Runs in the background: one pass at a time,
 * per data folder. Calls during a pass share the next pass. Files being written are left alone (`isFileBusy`).
 */
export function cleanOrphanFiles(db: Db, dataDir: string, onAbandonedReservations?: (count: number) => void): Promise<number> {
  const previous = cleaning.get(dataDir);
  // A deletion requested during a running pass may include objects that pass already checked: it waits for the next
  // one. A pass that hasn't started yet lists the store after the caller's deletion, so callers can share it.
  if (previous && !previous.started) return previous.pass;
  const entry = { started: false } as { pass: Promise<number>; started: boolean };
  entry.pass = (async () => {
    if (previous) await previous.pass.catch(() => undefined);
    entry.started = true;
    db.delete(fileCellUploads)
      .where(sql`${fileCellUploads.expiresAt} <= ${Date.now()}`)
      .run();
    dropAbandonedCommentFiles(db);
    const abandoned = reconcileStorageReservations(db);
    if (abandoned) onAbandonedReservations?.(abandoned);
    await cleanFilePageStages(dataDir);
    const store = fileStore(dataDir);
    const ids: string[] = [];
    for await (const f of store.list()) ids.push(f.id);
    // A file whose writing just ended gets its row in the same turn: let that turn finish, then read the rows.
    await new Promise((r) => setImmediate(r));
    const known = new Set(
      db
        .select({ id: attachments.id })
        .from(attachments)
        .all()
        .map((r) => r.id),
    );
    for (const file of db.select({ id: commentAttachments.id }).from(commentAttachments).all()) known.add(file.id);
    for (const body of db.select({ id: filePageBodies.attachmentId }).from(filePageBodies).all()) known.add(body.id);
    // Image variants and PDF thumbnails go with their attachment.
    await cleanImageCache(dataDir, known);
    await cleanPdfPageCache(db, dataDir);
    let removed = 0;
    for (const id of ids) {
      if (!known.has(id) && (await removeOrphanFile(db, dataDir, id))) removed++;
    }
    return removed;
  })().finally(() => {
    if (cleaning.get(dataDir) === entry) cleaning.delete(dataDir);
  });
  cleaning.set(dataDir, entry);
  return entry.pass;
}

import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import Database from "better-sqlite3";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";
import sharp from "sharp";
import { z } from "zod";
import {
  COVER_GRADIENTS,
  MOBILE_COMMAND_RETENTION_MS,
  coverPickInput,
  coverSearchQuery,
  mobileCatalogClockSchema,
  mobileCommandIdSchema,
  t,
  type CoverCredit,
  type CoverPick,
} from "@nibloft/shared";
import { cleanDeletedAttachments, insertAttachment } from "../../attachments.js";
import { coverMaxBytes, discardCoverAttachment, pickPhoto } from "../../covers.js";
import type { Db, DbLike } from "../../db/index.js";
import { fileStore, streamToTemp } from "../../files.js";
import { HttpError, notFound, parseBody } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { assertUnlocked } from "../../locks.js";
import { requirePageRole } from "../../permissions.js";
import { sha256OfFile } from "../../pdf.js";
import { writeStoredAttachment } from "../../storage-quota.js";
import { recheckMobileAccess, type MobileRouteScope } from "../access.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";
import { commandTime } from "../commands/revisions.js";
import { changedCoverReferences, referencedDrafts, startCoverReferenceTracking, stopCoverReferenceTracking } from "./cover-references.js";

const target = z.strictObject({
  incarnation: mobileCatalogClockSchema.shape.incarnation,
  pageId: z.string().min(1).max(128),
  // Optional: older apps send none and get a new pending upload for every request, as before.
  operationId: mobileCommandIdSchema.optional(),
});
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
export const MAX_COVER_DRAFTS_PER_DEVICE = 16;
/** The largest file the cover upload route takes. Discovery announces the same number as `assets.coverUploadMaxBytes`. */
export const coverUploadMaxBytes = (maxUploadMb: number) => Math.floor(maxUploadMb * 1024 * 1024);

function scope(method: "GET" | "POST", route: string): MobileRouteScope {
  return {
    credentials: "device",
    kind: "account",
    target: "self",
    minimum: method === "GET" ? "viewer" : "full",
    methods: [method],
    guests: { method, route },
  };
}

function editor(db: DbLike, req: FastifyRequest, pageId: string, incarnation: string) {
  recheckMobileAccess(db, req);
  assertMobileGeneration(db, incarnation);
  const { user, sessionId } = req.mobilePrincipal!;
  const { page } = requirePageRole(db, user.id, pageId, "editor");
  if (page.kind === "block") throw notFound();
  assertUnlocked(page);
  return { userId: user.id, sessionId, workspaceId: page.workspaceId, createdAt: page.createdAt.getTime() };
}

/** A pending upload of this session with the operation ID `except` is the one being replayed and keeps its slot. */
function assertDraftCapacity(db: DbLike, sessionId: string, except?: string) {
  const others = except === undefined ? sql`` : sql`AND operation_id IS NOT ${except}`;
  const full = db.get(sql`SELECT 1 FROM mobile_cover_drafts WHERE session_id = ${sessionId} ${others} LIMIT 1 OFFSET ${MAX_COVER_DRAFTS_PER_DEVICE - 1}`);
  if (full) throw new HttpError(429, "cover_draft_limit", t("error.tooManyRequests"));
}

/** A device's name for one cover preparation, and the digest of what it asked for under that name. */
type Operation = { id: string; hash: string };

function operation(id: string | undefined, route: "upload" | "photo", input: Record<string, unknown>): Operation | undefined {
  return id === undefined ? undefined : { id, hash: canonicalPayloadHash([`covers.${route}`, input]) };
}

const draftExpired = () => new HttpError(410, "cover_draft_expired", t("cover.draftExpired"));

/**
 * The saved result of this device session's operation, or undefined when there is none and the request runs fresh.
 * Call it after `editor()` in the same transaction, so the replay passes the checks of a fresh request first.
 * The lookup names the session and the account: another session or account never finds the record, so it learns
 * nothing about it and cannot block it.
 */
function replay(db: DbLike, req: FastifyRequest, pageId: string, { id, hash }: Operation, now = Date.now()): CoverPick | undefined {
  const { user, sessionId } = req.mobilePrincipal!;
  const saved = db.get<{ attachmentId: string; hash: string; result: string; expiresAt: number; pageId: string }>(sql`
    SELECT d.attachment_id AS attachmentId, d.operation_hash AS hash, d.operation_result AS result, d.expires_at AS expiresAt, a.page_id AS pageId
    FROM mobile_cover_drafts d JOIN attachments a ON a.id = d.attachment_id
    WHERE d.session_id = ${sessionId} AND d.operation_id = ${id} AND a.created_by = ${user.id}
  `);
  if (!saved) {
    // A draft lives for the command retention from its preparation, which is never earlier than the ID's time.
    if (commandTime(id) <= now - MOBILE_COMMAND_RETENTION_MS) throw draftExpired();
    return;
  }
  if (saved.hash !== hash) throw new HttpError(409, "id_reused", t("error.creationKeyReused"));
  if (saved.expiresAt <= now) throw draftExpired();
  // The page is part of the digest. A draft that moved away from it is not this operation's any more.
  if (saved.pageId !== pageId) throw notFound();
  assertDraftCapacity(db, sessionId, id);
  return JSON.parse(saved.result) as CoverPick;
}

function coverDraft(app: FastifyInstance, req: FastifyRequest, pageId: string, incarnation: string, upload = false, operationId?: string) {
  const { db, config } = app;
  const store = fileStore(config.dataDir);
  const original = editor(db, req, pageId, incarnation);
  if (upload) assertDraftCapacity(db, original.sessionId, operationId);
  return async (
    file: { filename: string; mimeType: string; size: number; sha256: string },
    put: (id: string) => Promise<unknown>,
    credit: CoverCredit | null,
    named?: Operation,
  ) => {
    const id = randomUUID();
    const url = `/api/attachments/${id}`;
    assertDraftCapacity(db, original.sessionId, named?.id);
    const result = await writeStoredAttachment(
      db,
      store,
      { id, workspaceId: original.workspaceId, accountId: original.userId, bytes: file.size },
      () => put(id),
      (tx) => {
        const current = editor(tx, req, pageId, incarnation);
        if (current.createdAt !== original.createdAt) throw notFound();
        const replayed = named && replay(tx, req, pageId, named);
        if (replayed) return { value: { cover: replayed.cover, created: false } };
        assertDraftCapacity(tx, current.sessionId);
        insertAttachment(tx, { id, pageId, ...file, createdBy: current.userId });
        const receipt = named ? JSON.stringify({ cover: url, credit, copied: true } satisfies CoverPick) : null;
        tx.run(sql`INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at, operation_id, operation_hash, operation_result)
          VALUES (${id}, ${current.sessionId}, ${Date.now() + MOBILE_COMMAND_RETENTION_MS}, ${named?.id ?? null}, ${named?.hash ?? null}, ${receipt})`);
        return { value: { cover: url, created: true }, workspaceId: current.workspaceId };
      },
      (err) => app.log.warn({ err }, "Could not discard cover upload"),
    );
    if (result.created) app.extractor.wake();
    return result.cover;
  };
}

/** Replays a committed operation before any new work, with the same checks as a fresh request. */
function replayFirst(db: DbLike, req: FastifyRequest, pageId: string, incarnation: string, named: Operation | undefined) {
  if (!named) return;
  return db.transaction((tx) => {
    editor(tx, req, pageId, incarnation);
    return replay(tx, req, pageId, named);
  });
}

const DRAFTS_PER_WRITE = 4;
const FAILED_DRAFT_RETRY_MS = 60 * 60_000;

const expiryPasses = new Map<string, Promise<void>>();

/** A call during an active pass joins that pass, including its original expiry cutoff. */
export function expireCoverDrafts(app: FastifyInstance, now = Date.now()): Promise<void> {
  const { dataDir } = app.config;
  const running = expiryPasses.get(dataDir);
  if (running) return running;
  const pass = runCoverExpiry(app, now).finally(() => expiryPasses.delete(dataDir));
  expiryPasses.set(dataDir, pass);
  return pass;
}

async function runCoverExpiry(app: FastifyInstance, now: number) {
  const { db } = app;
  const sqlite = db.$client;
  type Draft = { id: string; pageId: string };
  const expired = db.all<Draft>(sql`
    SELECT a.id, a.page_id AS pageId FROM mobile_cover_drafts d JOIN attachments a ON a.id = d.attachment_id
    WHERE d.expires_at <= ${now} ORDER BY d.expires_at LIMIT 100
  `);
  if (!expired.length) return;

  // Temp triggers see only this connection. The version checks cover other connections and
  // a local schema change such as VACUUM, which can renumber the rows used by the scan.
  const version = sqlite.pragma("data_version", { simple: true });
  const schema = sqlite.pragma("schema_version", { simple: true });
  const removed: string[] = [];
  try {
    startCoverReferenceTracking(db);
    const referenced = await referencedDrafts(
      db,
      expired.map(({ id }) => id),
    );
    const batches: Draft[][] = [];
    for (let offset = 0; offset < expired.length; offset += DRAFTS_PER_WRITE) {
      batches.push(expired.slice(offset, offset + DRAFTS_PER_WRITE));
    }
    while (batches.length) {
      const batch = batches.shift()!;
      await nextTurn();
      try {
        const deleted = tryExpiryWrite(db, (tx) => {
          if (version !== sqlite.pragma("data_version", { simple: true }) || schema !== sqlite.pragma("schema_version", { simple: true })) return;
          const changed = changedCoverReferences(
            db,
            batch.map(({ id }) => id),
          );
          if (!changed) return;
          const deleted: string[] = [];
          for (const { id, pageId } of batch) {
            const draft = tx.get(sql`SELECT 1 FROM mobile_cover_drafts WHERE attachment_id = ${id} AND expires_at <= ${now}`);
            if (!draft) continue;
            if (discardCoverAttachment(tx, pageId, id, referenced.has(id) || changed.has(id))) deleted.push(id);
            tx.run(sql`DELETE FROM mobile_cover_drafts WHERE attachment_id = ${id}`);
            // Kept, it is a file like others from now on, also in the section "Files" of a row: a device has the row compared.
            tx.run(sql`INSERT INTO mobile_database_delta_events (database_id, row_id)
              SELECT p.parent_id, p.id FROM pages p JOIN attachments a ON a.page_id = p.id
              WHERE a.id = ${id} AND p.kind = 'row' AND p.parent_id IS NOT NULL`);
            // Without a new revision a device is told that nothing changed, until somebody edits the database.
            tx.run(sql`UPDATE mobile_database_clock SET seq = seq + 1 WHERE id = 1 AND EXISTS (
              SELECT 1 FROM pages p JOIN attachments a ON a.page_id = p.id WHERE a.id = ${id} AND p.kind = 'row')`);
            tx.run(sql`INSERT INTO mobile_database_revisions (database_id, seq)
              SELECT p.parent_id, (SELECT seq FROM mobile_database_clock WHERE id = 1) FROM pages p JOIN attachments a ON a.page_id = p.id
              WHERE a.id = ${id} AND p.kind = 'row' AND p.parent_id IS NOT NULL
              ON CONFLICT(database_id) DO UPDATE SET seq = excluded.seq`);
          }
          return deleted;
        });
        if (!deleted) break;
        removed.push(...deleted);
      } catch (error) {
        if (!(error instanceof Database.SqliteError) || !error.code.startsWith("SQLITE_CONSTRAINT")) throw error;
        // SQLite rolled back the batch. Retry its drafts individually to isolate a bad row.
        if (batch.length > 1) {
          batches.unshift(...batch.map((draft) => [draft]));
        } else {
          app.log.warn({ code: error.code }, "Could not expire a cover draft");
          // Move a persistently failing draft out of the next pass's oldest-first window.
          tryExpiryWrite(db, (tx) => {
            tx.run(sql`UPDATE mobile_cover_drafts SET expires_at = ${now + FAILED_DRAFT_RETRY_MS}
              WHERE attachment_id = ${batch[0]!.id} AND expires_at <= ${now}`);
          });
        }
      }
    }
  } finally {
    if (sqlite.open) stopCoverReferenceTracking(db);
    await cleanDeletedAttachments(db, app.config.dataDir, removed);
  }
}

function tryExpiryWrite<T>(db: Db, write: (tx: DbLike) => T): T | undefined {
  // Background cleanup can retry next minute when another connection is writing.
  const sqlite = db.$client;
  const timeout = sqlite.pragma("busy_timeout", { simple: true });
  sqlite.pragma("busy_timeout = 0");
  try {
    return db.transaction(write, { behavior: "immediate" });
  } catch (error) {
    if (error instanceof Database.SqliteError && error.code.startsWith("SQLITE_BUSY")) return;
    throw error;
  } finally {
    sqlite.pragma(`busy_timeout = ${timeout}`);
  }
}

export function registerDeviceCovers(app: FastifyInstance) {
  const { config, coverSearch } = app;
  const store = fileStore(config.dataDir);
  let pending: Promise<void> | undefined;
  const cleanup = setInterval(() => {
    pending ??= expireCoverDrafts(app)
      .catch((err) => app.log.warn({ err }, "Could not expire cover uploads"))
      .finally(() => {
        pending = undefined;
      });
  }, 60_000).unref();
  app.addHook("onClose", async () => {
    clearInterval(cleanup);
    await pending;
  });

  app.get(
    "/v1/covers/sources",
    {
      exposeHeadRoute: false,
      config: { mobileScopes: [scope("GET", "/api/covers/sources")] },
    },
    async () => ({ sources: coverSearch.sources(), gradients: COVER_GRADIENTS }),
  );
  app.get(
    "/v1/covers/search",
    {
      exposeHeadRoute: false,
      config: { mobileScopes: [scope("GET", "/api/covers/search")], rateLimit: { max: 40, timeWindow: "1 minute" } },
    },
    async (req) => {
      const { source, q, page } = parseBody(coverSearchQuery, req.query);
      return coverSearch.search(source, q, page);
    },
  );
  app.post(
    "/v1/covers/photo",
    {
      config: { mobileScopes: [scope("POST", "/api/pages/:id/cover/photo")], rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req) => {
      const { incarnation, pageId, operationId } = parseBody(target, req.query);
      const input = parseBody(coverPickInput, req.body);
      const named = operation(operationId, "photo", { pageId, source: input.source, id: input.id });
      const save = coverDraft(app, req, pageId, incarnation, false, operationId);
      const saved = replayFirst(app.db, req, pageId, incarnation, named);
      if (saved) return saved;
      const maxBytes = coverMaxBytes(config.maxUploadMb);
      const result = await pickPhoto(
        coverSearch,
        app.db,
        config.dataDir,
        maxBytes,
        {
          pageId,
          userId: req.mobilePrincipal!.user.id,
          ...input,
        },
        ({ filename, mime, data }, credit) =>
          save(
            { filename, mimeType: mime, size: data.length, sha256: createHash("sha256").update(data).digest("hex") },
            (id) => store.putBuffer(id, data, mime),
            credit,
            named,
          ),
      );
      editor(app.db, req, pageId, incarnation);
      return result;
    },
  );
  app.post(
    "/v1/covers/upload",
    {
      config: { mobileScopes: [scope("POST", "/api/pages/:id/attachments")], rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req) => {
      const { incarnation, pageId, operationId } = parseBody(target, req.query);
      const save = coverDraft(app, req, pageId, incarnation, true, operationId);
      const file = await req.file({ throwFileSizeLimit: false });
      if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
      const maxMb = config.maxUploadMb;
      const tooLarge = () => new HttpError(413, "too_large", t("error.fileTooLarge", { max: maxMb }));
      const { file: tmp, size } = await streamToTemp(store, file.file, coverUploadMaxBytes(maxMb), tooLarge);
      try {
        if (file.file.truncated) throw tooLarge();
        const metadata = await sharp(tmp)
          .metadata()
          .catch(() => undefined);
        const mime = metadata?.mediaType;
        if (!mime || !imageTypes.has(mime)) throw new HttpError(415, "cover_not_image", t("cover.notImage"));
        const filename = (file.filename || "cover").replace(/[\\/\r\n]/g, "_").slice(0, 255);
        const sha256 = await sha256OfFile(tmp);
        const named = operation(operationId, "upload", { pageId, filename, mediaType: mime, size, sha256 });
        const saved = replayFirst(app.db, req, pageId, incarnation, named);
        if (saved) return saved;
        const cover = await save({ filename, mimeType: mime, size, sha256 }, (id) => store.putFile(id, tmp, mime), null, named);
        return { cover, credit: null, copied: true };
      } finally {
        await rm(tmp, { force: true });
      }
    },
  );
}

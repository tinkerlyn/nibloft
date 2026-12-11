import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";
import sharp from "sharp";
import { z } from "zod";
import { COVER_GRADIENTS, MOBILE_COMMAND_RETENTION_MS, coverPickInput, coverSearchQuery, mobileCatalogClockSchema, t } from "@nibloft/shared";
import { cleanOrphanFiles, insertAttachment } from "../../attachments.js";
import { coverMaxBytes, discardCoverAttachment, pickPhoto } from "../../covers.js";
import type { Db, DbLike } from "../../db/index.js";
import { fileStore, holdFiles, streamToTemp } from "../../files.js";
import { HttpError, notFound, parseBody } from "../../http.js";
import { assertUnlocked } from "../../locks.js";
import { requirePageRole } from "../../permissions.js";
import { sha256OfFile } from "../../pdf.js";
import { recheckMobileAccess, type MobileRouteScope } from "../access.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";

const target = z.strictObject({ incarnation: mobileCatalogClockSchema.shape.incarnation, pageId: z.string().min(1).max(128) });
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
export const MAX_COVER_DRAFTS_PER_DEVICE = 16;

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
  return { userId: user.id, sessionId, createdAt: page.createdAt.getTime() };
}

function assertDraftCapacity(db: DbLike, sessionId: string) {
  const full = db.get(sql`SELECT 1 FROM mobile_cover_drafts WHERE session_id = ${sessionId} LIMIT 1 OFFSET ${MAX_COVER_DRAFTS_PER_DEVICE - 1}`);
  if (full) throw new HttpError(429, "cover_draft_limit", t("error.tooManyRequests"));
}

function coverDraft(app: FastifyInstance, req: FastifyRequest, pageId: string, incarnation: string, upload = false) {
  const { db, config } = app;
  const store = fileStore(config.dataDir);
  const original = editor(db, req, pageId, incarnation);
  if (upload) assertDraftCapacity(db, original.sessionId);
  return async (filename: string, mimeType: string, size: number, sha256: string, put: (id: string) => Promise<unknown>) => {
    const id = randomUUID();
    assertDraftCapacity(db, original.sessionId);
    await holdFiles([id], async () => {
      try {
        await put(id);
        db.transaction(
          (tx) => {
            const current = editor(tx, req, pageId, incarnation);
            if (current.createdAt !== original.createdAt) throw notFound();
            assertDraftCapacity(tx, current.sessionId);
            insertAttachment(tx, { id, pageId, filename, mimeType, size, sha256, createdBy: current.userId });
            tx.run(sql`INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at)
              VALUES (${id}, ${current.sessionId}, ${Date.now() + MOBILE_COMMAND_RETENTION_MS})`);
          },
          { behavior: "immediate" },
        );
      } catch (error) {
        await store.remove(id).catch((err) => app.log.warn({ err }, "Could not discard cover upload"));
        throw error;
      }
    });
    app.extractor.wake();
    return `/api/attachments/${id}`;
  };
}

function referencedDrafts(db: Db, ids: string[]) {
  const wanted = new Set(ids);
  const referenced = new Set<string>();
  const matches = new RegExp(ids.map((id) => id.replace(/[^a-z0-9]/gi, "\\$&")).join("|"), "g");
  const rows = db.$client
    .prepare<[], { cover: string | null; body: string | null; props: string | null }>(
      `
    SELECT cover, content_json AS body, props FROM pages
    UNION ALL SELECT NULL, content, NULL FROM page_snapshots
  `,
    )
    .iterate();
  for (const { cover, body, props } of rows) {
    const coverId = cover?.startsWith("/api/attachments/") ? cover.slice(17) : undefined;
    if (coverId && wanted.has(coverId)) referenced.add(coverId);
    for (const value of [body, props]) {
      if (!value) continue;
      matches.lastIndex = 0;
      for (let match = matches.exec(value); match; match = matches.exec(value)) {
        referenced.add(match[0]);
        matches.lastIndex = match.index + 1;
      }
    }
    if (referenced.size === wanted.size) break;
  }
  return referenced;
}

export async function expireCoverDrafts(app: FastifyInstance, now = Date.now()) {
  const { db } = app;
  const version = db.$client.pragma("data_version", { simple: true });
  const expired = db.all<{ id: string; pageId: string }>(sql`
    SELECT a.id, a.page_id AS pageId FROM mobile_cover_drafts d JOIN attachments a ON a.id = d.attachment_id
    WHERE d.expires_at <= ${now} ORDER BY d.expires_at LIMIT 100
  `);
  if (!expired.length) return;
  const referenced = referencedDrafts(
    db,
    expired.map(({ id }) => id),
  );
  const removed = db.transaction(
    (tx) => {
      // Another SQLite connection may have attached or referenced a draft during the scan.
      if (version !== db.$client.pragma("data_version", { simple: true })) return false;
      let removed = false;
      for (const { id, pageId } of expired) {
        const draft = tx.get(sql`SELECT 1 FROM mobile_cover_drafts WHERE attachment_id = ${id} AND expires_at <= ${now}`);
        if (!draft) continue;
        removed = discardCoverAttachment(tx, pageId, id, referenced.has(id)) || removed;
        tx.run(sql`DELETE FROM mobile_cover_drafts WHERE attachment_id = ${id}`);
      }
      return removed;
    },
    { behavior: "immediate" },
  );
  if (removed) await cleanOrphanFiles(db, app.config.dataDir);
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
      const { incarnation, pageId } = parseBody(target, req.query);
      const input = parseBody(coverPickInput, req.body);
      const save = coverDraft(app, req, pageId, incarnation);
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
        ({ filename, mime, data }) =>
          save(filename, mime, data.length, createHash("sha256").update(data).digest("hex"), (id) => store.putBuffer(id, data, mime)),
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
      const { incarnation, pageId } = parseBody(target, req.query);
      const save = coverDraft(app, req, pageId, incarnation, true);
      const file = await req.file({ throwFileSizeLimit: false });
      if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
      const maxMb = config.maxUploadMb;
      const tooLarge = () => new HttpError(413, "too_large", t("error.fileTooLarge", { max: maxMb }));
      const { file: tmp, size } = await streamToTemp(store, file.file, maxMb * 1024 * 1024, tooLarge);
      try {
        if (file.file.truncated) throw tooLarge();
        const metadata = await sharp(tmp)
          .metadata()
          .catch(() => undefined);
        const mime = metadata?.mediaType;
        if (!mime || !imageTypes.has(mime)) throw new HttpError(415, "cover_not_image", t("cover.notImage"));
        const filename = (file.filename || "cover").replace(/[\\/\r\n]/g, "_").slice(0, 255);
        const cover = await save(filename, mime, size, await sha256OfFile(tmp), (id) => store.putFile(id, tmp, mime));
        return { cover, credit: null, copied: true };
      } finally {
        await rm(tmp, { force: true });
      }
    },
  );
}

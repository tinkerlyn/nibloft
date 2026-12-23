import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { notionImportInput, t, type NotionImportStatus } from "@nibloft/shared";
import { notionConnections } from "../db/schema.js";
import { assertDocumentCreation, assertMayHaveChildren } from "../page-types.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { CAN_CREATE_ROOT_PAGES, requirePageRole, requireWorkspaceRole } from "../permissions.js";
import { decryptSecret, encryptSecret, secretKey } from "../secrets.js";
import { requestLocale, withLocale } from "../i18n.js";
import { NotionClient, NotionError } from "../notion/api.js";
import { runNotionImport, type ImportJob } from "../notion/importer.js";
import { storageLimitReason } from "../storage-quota.js";

/** Import of a Notion workspace into a space, run in the background; the browser follows its progress. */
export const notionRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;
  const key = secretKey(app.config.appSecret, "nibloft-notion-token");
  // Latest job of each space. Kept in memory: a restart forgets the progress, not what was imported.
  const jobs = new Map<string, ImportJob>();

  const publicJob = (job: ImportJob | undefined, viewerId: string) => {
    if (!job) return null;
    const { userId, errorReason, ...rest } = job;
    // Everyone who can add pages to the space sees the job. Which limit it reached can be about the importer alone.
    return errorReason && userId === viewerId ? { ...rest, errorReason } : rest;
  };

  app.get<{ Querystring: { workspaceId?: string } }>("/", async (req): Promise<NotionImportStatus> => {
    const user = requireUser(req);
    const workspaceId = req.query.workspaceId ?? "";
    requireWorkspaceRole(db, user.id, workspaceId, CAN_CREATE_ROOT_PAGES);
    const connection = db.select().from(notionConnections).where(eq(notionConnections.workspaceId, workspaceId)).get();
    return {
      connected: !!connection,
      lastImportAt: connection?.lastImportAt?.toISOString() ?? null,
      job: publicJob(jobs.get(workspaceId), user.id),
    };
  });

  app.post("/", async (req) => {
    const user = requireUser(req);
    const input = parseBody(notionImportInput, req.body);
    requireWorkspaceRole(db, user.id, input.workspaceId, CAN_CREATE_ROOT_PAGES);
    if (input.parentId) {
      const { page } = requirePageRole(db, user.id, input.parentId, "editor");
      if (page.workspaceId !== input.workspaceId) throw notFound();
      assertMayHaveChildren(page);
      if (page.kind !== "page") throw notFound();
    }
    assertDocumentCreation(db, req.body);
    if (jobs.get(input.workspaceId)?.status === "running") throw new HttpError(409, "import_running", t("error.importRunning"));

    const saved = db.select().from(notionConnections).where(eq(notionConnections.workspaceId, input.workspaceId)).get();
    const token = input.token ?? (saved ? decryptSecret(key, saved.token) : null);
    if (!token) throw new HttpError(400, "notion_token", t("error.notionTokenMissing"));
    const client = new NotionClient(token, app.config.notionApiUrl, {
      minInterval: app.config.notionRequestInterval,
      retryDelay: app.config.notionRequestInterval ? 1000 : 10,
    });
    try {
      await client.me();
    } catch (e) {
      if (e instanceof NotionError && (e.status === 401 || e.status === 403)) throw new HttpError(400, "notion_token", t("error.notionTokenRefused"));
      throw new HttpError(502, "notion_unreachable", t("error.notionUnreachable"));
    }
    // Two requests can both start validating a token before either has registered a job.
    if (jobs.get(input.workspaceId)?.status === "running") throw new HttpError(409, "import_running", t("error.importRunning"));
    db.insert(notionConnections)
      .values({ workspaceId: input.workspaceId, token: encryptSecret(key, token), createdBy: user.id })
      .onConflictDoUpdate({ target: notionConnections.workspaceId, set: { token: encryptSecret(key, token) } })
      .run();

    const job: ImportJob = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      userId: user.id,
      status: "running",
      phase: "discover",
      done: 0,
      total: 0,
      report: { pages: 0, databases: 0, rows: 0, files: 0, updated: 0, unchanged: 0, notes: {}, details: {}, formulas: [] },
      error: null,
      startedAt: Date.now(),
    };
    jobs.set(input.workspaceId, job);
    // Pages get their default names in the language of the person importing.
    void withLocale(requestLocale(req), () =>
      runNotionImport({
        db,
        collab: app.collab,
        client,
        dataDir: app.config.dataDir,
        maxFileBytes: app.config.maxUploadMb * 1024 * 1024,
        workspaceId: input.workspaceId,
        parentId: input.parentId ?? null,
        refresh: input.refresh ?? false,
        userId: user.id,
        job,
        log: (message, data) => req.log.info({ workspaceId: input.workspaceId, ...data }, message),
      }),
    )
      .then(() => {
        job.status = "done";
        req.log.info({ workspaceId: input.workspaceId, report: job.report }, "Notion import done");
        db.update(notionConnections).set({ lastImportAt: new Date() }).where(eq(notionConnections.workspaceId, input.workspaceId)).run();
      })
      .catch((e) => {
        req.log.error(e, "Notion import failed");
        job.status = "failed";
        job.error = e instanceof NotionError ? `Notion: ${e.message}` : e instanceof Error ? e.message : String(e);
        if (e instanceof HttpError && e.code === "storage_limit") {
          job.errorCode = e.code;
          job.errorReason = storageLimitReason(e);
        }
      });
    return { job: publicJob(job, user.id) };
  });

  // Forgets the saved token.
  app.delete<{ Querystring: { workspaceId?: string } }>("/connection", async (req) => {
    const user = requireUser(req);
    const workspaceId = req.query.workspaceId ?? "";
    requireWorkspaceRole(db, user.id, workspaceId, CAN_CREATE_ROOT_PAGES);
    db.delete(notionConnections).where(eq(notionConnections.workspaceId, workspaceId)).run();
    return { ok: true };
  });
};

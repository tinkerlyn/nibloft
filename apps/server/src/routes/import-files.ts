import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { FastifyPluginAsync } from "fastify";
import { t, WORKSPACE_ROLES, type FileImportJob, type FileImportStatus } from "@nibloft/shared";
import { scopeAllows } from "../api-tokens.js";
import { importing, requestChange } from "../change-context.js";
import { assertDocumentCreation, assertMayHaveChildren } from "../page-types.js";
import { HttpError, notFound, requireUser } from "../http.js";
import { CAN_CREATE_ROOT_PAGES, requirePageRole, requireWorkspaceRole } from "../permissions.js";
import { recheckRequest } from "../request-credentials.js";
import { requestLocale, withLocale } from "../i18n.js";
import { ImportLimitError, runFileImport, undoFileImport, type FileImportServerJob } from "../import-files.js";
import { readContent } from "../collab.js";
import { recordChanges } from "../row-changes.js";
import { storageLimitReason } from "../storage-quota.js";

import type { DbLike } from "../db/index.js";
import { acceptMobileImport, importUploadDigest } from "../mobile/parity/content-admin/interchange.js";
import { replaceDocument } from "../mobile/parity/content-admin/history.js";
import { contentBudget, contentHeaders, contentWrite } from "../mobile/parity/content-admin/requests.js";

const MAX_UPLOADS = 1000;

/** Import of files (Markdown, HTML, Word, text, CSV, or a zip of them) into a space, run in the background. */
export const fileImportRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;
  // Latest job of each person in each space. Kept in memory: a restart forgets the progress and the undo, not what was imported.
  const jobs = new Map<string, FileImportServerJob>();
  const jobKey = (workspaceId: string, userId: string) => `${workspaceId}\n${userId}`;
  const maxBytes = app.config.importMaxMb * 1024 * 1024;

  const publicJob = (job: FileImportServerJob | undefined): FileImportJob | null => {
    if (!job) return null;
    const { userId: _u, parentId: _p, created: _c, ...rest } = job;
    return rest;
  };

  const checkTarget = (db: DbLike, userId: string, workspaceId: string, parentId: string | null, access: "read" | "edit" = "edit") => {
    if (!parentId) {
      requireWorkspaceRole(db, userId, workspaceId, access === "edit" ? CAN_CREATE_ROOT_PAGES : WORKSPACE_ROLES);
      return;
    }
    const { page } = requirePageRole(db, userId, parentId, access === "edit" ? "editor" : "viewer");
    if (page.workspaceId !== workspaceId) throw notFound();
    if (access === "read") return;
    assertMayHaveChildren(page);
    if (page.kind !== "page" && page.kind !== "database") throw notFound();
  };

  app.get<{ Querystring: { workspaceId?: string } }>("/", async (req, reply): Promise<FileImportStatus> => {
    contentBudget(req, reply);
    const user = requireUser(req);
    const workspaceId = req.query.workspaceId ?? "";
    if (!scopeAllows(workspaceId)) throw notFound();
    const job = jobs.get(jobKey(workspaceId, user.id));
    if (job) checkTarget(db, user.id, job.workspaceId, job.parentId, "read");
    return { job: publicJob(job) };
  });

  // The files come as a form: "workspaceId" and "parentId" first, then the files.
  app.post("/", async (req, reply) => {
    const user = requireUser(req);
    const mobile = !!req.mobilePrincipal;
    if (mobile) {
      contentBudget(req, reply, true);
      contentHeaders(req);
    }
    if (!req.isMultipart()) throw new HttpError(400, "no_file", t("fileImport.error.noFiles"));
    const id = randomUUID();
    const workDir = path.join(app.config.dataDir, "tmp", `import-${id}`);
    fs.mkdirSync(workDir, { recursive: true });
    const uploads: { name: string; disk: string; size: number; digest?: string }[] = [];
    let workspaceId = "";
    let parentId: string | null = null;
    let pageType: string | undefined;
    let total = 0;
    let started = false;
    try {
      for await (const part of req.parts({ limits: { fileSize: maxBytes, files: MAX_UPLOADS, parts: MAX_UPLOADS + 10 } })) {
        if (part.type === "field") {
          if (uploads.length && (part.fieldname === "workspaceId" || part.fieldname === "parentId"))
            throw new HttpError(400, "import_target_order", t("fileImport.error.targetOrder"));
          if (part.fieldname === "workspaceId") workspaceId = String(part.value);
          if (part.fieldname === "parentId") parentId = part.value ? String(part.value) : null;
          if (part.fieldname === "pageType" || part.fieldname === "page_type") pageType = String(part.value);
          continue;
        }
        if (!uploads.length) {
          // Check before staging any files.
          checkTarget(db, user.id, workspaceId, parentId);
        }
        const disk = path.join(workDir, `u${uploads.length}`);
        const fingerprint = mobile ? importUploadDigest() : undefined;
        if (fingerprint) await pipeline(part.file, fingerprint.stream, fs.createWriteStream(disk));
        else await pipeline(part.file, fs.createWriteStream(disk));
        const size = fs.statSync(disk).size;
        total += size;
        if (part.file.truncated || total > maxBytes)
          throw new HttpError(413, "too_large", t("fileImport.error.uploadTooLarge", { max: app.config.importMaxMb }));
        uploads.push({ name: (part.filename || "file").slice(0, 255), disk, size, digest: fingerprint?.digest() });
      }
      if (!uploads.length) throw new HttpError(400, "no_file", t("fileImport.error.noFiles"));
      const checkDestination = (tx: DbLike) => {
        checkTarget(tx, user.id, workspaceId, parentId);
        assertDocumentCreation(tx, { pageType });
      };
      const checkRunning = () => {
        if ([...jobs.values()].some((j) => j.workspaceId === workspaceId && j.status === "running"))
          throw new HttpError(409, "import_running", t("error.importRunning"));
      };

      const job: FileImportServerJob = {
        id,
        workspaceId,
        userId: user.id,
        parentId,
        created: [],
        status: "running",
        phase: "read",
        done: 0,
        total: uploads.length,
        report: { pages: 0, databases: 0, rows: 0, files: 0, links: 0, notes: {}, details: {} },
        error: null,
        errorCode: null,
        startedAt: Date.now(),
        undone: false,
        sources: uploads.map((u) => u.name).slice(0, 50),
      };
      const answer = { job: publicJob(job)! };
      const deviceAnswer = mobile && { job: structuredClone(answer.job) };
      const accepted = deviceAnswer
        ? acceptMobileImport(
            req,
            {
              workspaceId,
              parentId,
              pageType,
              uploads: uploads.map(({ name, digest }) => ({ name, digest })),
            },
            deviceAnswer,
            checkDestination,
            checkRunning,
          )
        : undefined;
      if (accepted?.previous) return accepted.previous;
      if (!accepted) {
        checkDestination(db);
        checkRunning();
      }
      jobs.set(jobKey(workspaceId, user.id), job);
      started = true;
      const change = importing(requestChange(req));
      // Pages get their default names in the language of the person importing.
      void withLocale(requestLocale(req), () =>
        runFileImport({
          db,
          collab: app.collab,
          dataDir: app.config.dataDir,
          appUrl: app.config.appUrl,
          uploads,
          workDir,
          limits: { maxFileBytes: app.config.maxUploadMb * 1024 * 1024, maxTotalBytes: maxBytes * 4, maxEntries: 20_000 },
          workspaceId,
          parentId,
          userId: user.id,
          change,
          job,
          authorize: accepted?.authorize ?? ((tx) => recheckRequest(tx, req, () => checkDestination(tx))),
          writeDocument(pageId, doc, append, tx) {
            const current = append ? readContent(app.collab, tx, pageId) : null;
            const content = current ? { ...current, content: [...(current.content ?? []), ...(doc.content ?? [])] } : doc;
            return replaceDocument(app, tx, pageId, content);
          },
          log: (message, data) => req.log.info({ workspaceId, ...data }, message),
        }),
      )
        .then(() => {
          job.status = "done";
          req.log.info({ workspaceId, report: { ...job.report, details: undefined } }, "File import done");
        })
        .catch((e) => {
          if (!(e instanceof ImportLimitError)) req.log.error(e, "File import failed");
          job.status = "failed";
          job.error = e instanceof Error ? e.message : String(e);
          if (e instanceof HttpError) {
            job.errorCode = e.code;
            const reason = storageLimitReason(e);
            if (reason) job.errorReason = reason;
          }
        })
        .finally(() => {
          fs.rmSync(workDir, { recursive: true, force: true });
          app.extractor.wake();
        });
      return deviceAnswer || { job: publicJob(job) };
    } finally {
      if (!started) fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  // Undoes the import: everything it made goes to the trash.
  app.post<{ Params: { id: string } }>("/:id/undo", async (req, reply) => {
    const user = requireUser(req);
    const mobile = !!req.mobilePrincipal;
    const checkJob = (tx: DbLike) => {
      const job = [...jobs.values()].find((j) => j.id === req.params.id && j.userId === user.id);
      if (!job) throw notFound();
      checkTarget(tx, user.id, job.workspaceId, job.parentId, mobile ? "edit" : "read");
      return job;
    };
    let committed: { job: FileImportServerJob; trashed: string[] } | undefined;
    const result = contentWrite(
      req,
      reply,
      (tx) => {
        const job = checkJob(tx);
        if (job.status === "running") throw new HttpError(409, "import_running", t("error.importRunning"));
        const trashed = recordChanges(tx, requestChange(req), () => undoFileImport(tx, job, user.id, mobile));
        committed = { job, trashed };
        return { job: publicJob({ ...job, undone: true }), trashed: trashed.length };
      },
      checkJob,
    );
    if (committed) {
      committed.job.undone = true;
      app.collab.closePages(committed.trashed);
    }
    return result;
  });
};

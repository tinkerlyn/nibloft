import type { FastifyPluginAsync } from "fastify";
import { FILE_INTERCHANGE_VERSION, WORKSPACE_ROLES } from "@nibloft/shared";
import { workspaces } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { exportPagesZip, safeName } from "../export.js";
import { fullBackupZip } from "../backups.js";
import { notFound, requireAdmin, requireUser } from "../http.js";
import { listWorkspacePages } from "../pages.js";
import { requirePageRole, requireWorkspaceRole } from "../permissions.js";
import { attachmentHeader } from "./databases.js";
import { mobileExport, workspaceExportRoots } from "../mobile/parity/content-admin/interchange.js";
import { audit } from "../audit.js";
import { recheckMobileAccess } from "../mobile/access.js";

const today = () => new Date().toISOString().slice(0, 10);

/** Markdown exports of pages and workspaces, and the admin's full backup. */
export const exportRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  // A page and its subpages (and databases), as Markdown / CSV files in a zip.
  app.get<{ Params: { id: string } }>("/pages/:id/export", async (req, reply) => {
    const mobile = mobileExport(req, reply);
    const user = requireUser(req);
    const { page } = requirePageRole(db, user.id, req.params.id, "viewer");
    await app.collab.flushPendingStores();
    mobile?.authorize();
    const zip = await exportPagesZip(
      db,
      app.config,
      user.id,
      [page],
      (read) => app.reads.member(req, (id) => requirePageRole(db, id, page.id, "viewer"), read, { without: ["text"] }),
      mobile,
    );
    audit(db, req, { action: "export.page", target: { type: "page", id: page.id, label: page.title } });
    reply.raw.once("close", () => zip.stream.destroy());
    if (reply.raw.destroyed) zip.stream.destroy();
    if (zip.hasFileManifest) reply.header("nibloft-file-interchange", String(FILE_INTERCHANGE_VERSION));
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", attachmentHeader(`${safeName(page.title)}.zip`))
      .send(zip.stream);
  });

  // Every page of a workspace the user can see.
  app.get<{ Params: { id: string } }>("/workspaces/:id/export", async (req, reply) => {
    const mobile = mobileExport(req, reply);
    const user = requireUser(req);
    requireWorkspaceRole(db, user.id, req.params.id, WORKSPACE_ROLES);
    const ws = db.select().from(workspaces).where(eq(workspaces.id, req.params.id)).get();
    if (!ws) throw notFound();
    await app.collab.flushPendingStores();
    if (mobile) {
      mobile.authorize();
      requireWorkspaceRole(db, user.id, ws.id, WORKSPACE_ROLES);
    }
    const roots = mobile ? workspaceExportRoots(db, ws.id) : listWorkspacePages(db, ws.id).filter((p) => !p.parentId);
    const zip = await exportPagesZip(
      db,
      app.config,
      user.id,
      roots,
      (read) => app.reads.member(req, (id) => requireWorkspaceRole(db, id, ws.id, WORKSPACE_ROLES), read, { without: ["text"] }),
      mobile && {
        ...mobile,
        authorize: () => {
          mobile.authorize();
          requireWorkspaceRole(db, user.id, ws.id, WORKSPACE_ROLES);
        },
      },
      "workspace",
    );
    audit(db, req, { action: "export.workspace", target: { type: "workspace", id: ws.id, label: ws.name } });
    const name = safeName(ws.name);
    reply.raw.once("close", () => zip.stream.destroy());
    if (reply.raw.destroyed) zip.stream.destroy();
    if (zip.hasFileManifest) reply.header("nibloft-file-interchange", String(FILE_INTERCHANGE_VERSION));
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", attachmentHeader(`${name} ${today()}.zip`))
      .send(zip.stream);
  });

  // Full backup: a consistent copy of the database and every file of /data. Restoring = unzipping into /data.
  app.get("/admin/backup", async (req, reply) => {
    requireAdmin(req);
    const { stream } = await fullBackupZip(app);
    try {
      if (req.mobilePrincipal) {
        recheckMobileAccess(db, req);
        audit(db, req, { action: "export.backup" }, { atomic: true });
      } else {
        audit(db, req, { action: "export.backup" });
      }
    } catch (error) {
      stream.destroy();
      throw error;
    }
    reply.raw.once("close", () => stream.destroy());
    if (reply.raw.destroyed) stream.destroy();
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", attachmentHeader(`nibloft-backup-${today()}.zip`))
      .send(stream);
  });
};

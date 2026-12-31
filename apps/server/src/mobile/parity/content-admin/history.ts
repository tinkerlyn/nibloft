import { createHmac } from "node:crypto";
import { t } from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as Y from "yjs";
import { z } from "zod";
import {
  encodeContent,
  readContent,
  saveDocumentContent,
  setProsemirrorJSON,
  STORED_ORIGIN,
  writeInitialContent,
  type ProseMirrorNode,
} from "../../../collab.js";
import { requestChange } from "../../../change-context.js";
import type { DbLike } from "../../../db/index.js";
import { pages } from "../../../db/schema.js";
import {
  finishHistoryRestore,
  listVersions,
  prepareHistoryRestore,
  recordSnapshot,
  requireHistoryPage,
  requireVersion,
  shownSnapshot,
} from "../../../history.js";
import { HttpError, parseBody } from "../../../http.js";
import { getPageMeta } from "../../../pages.js";
import { syncReminders } from "../../../reminders.js";
import { recordChanges } from "../../../row-changes.js";
import { secretKey } from "../../../secrets.js";
import { recheckMobileAccess } from "../../access.js";
import { mobileGeneration } from "../../commands/generation.js";
import { contentBudget, contentOptions, contentPath, contentReceipt, listQuery, resourceId } from "./requests.js";

// Persist the change and its receipt first. The live room receives the same Yjs operations in this turn.
export function replaceDocument(app: FastifyInstance, tx: DbLike, id: string, content: ProseMirrorNode) {
  const live = app.collab.documents.get(id);
  if (!live) {
    if (app.collab.loadingDocuments.has(id)) throw new HttpError(409, "document_loading", t("contentAdmin.documentLoading"));
    const json = writeInitialContent(tx, id, content);
    return () => app.collab.storeHooks.onStored?.(id, json);
  }
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
    setProsemirrorJSON(doc, content);
    const encoded = encodeContent(doc);
    saveDocumentContent(tx, id, encoded);
    syncReminders(tx, id, encoded.json);
    return () => {
      Y.applyUpdate(live, encoded.state, STORED_ORIGIN);
      app.collab.storeHooks.onStored?.(id, encoded.json);
    };
  } finally {
    doc.destroy();
  }
}

function revision(tx: DbLike, req: FastifyRequest, id: string, incarnation: string, stored = false) {
  const { user, sessionId } = req.mobilePrincipal!;
  const live = !stored && req.server.collab.documents.get(id);
  const state = live ? Y.encodeStateAsUpdate(live) : tx.select({ state: pages.contentState }).from(pages).where(eq(pages.id, id)).get()?.state;
  const { title, locked, parentId, workspaceId, deletedAt, kind, pageType } = getPageMeta(tx, id)!;
  const key = secretKey(req.server.config.appSecret, "nibloft-history-revision-v1");
  return createHmac("sha256", key)
    .update(JSON.stringify([user.id, sessionId, incarnation, id, title, locked, parentId, workspaceId, deletedAt, kind, pageType]))
    .update(state ?? JSON.stringify(readContent(null, tx, id)))
    .digest("base64url");
}

const idQuery = z.object({ id: resourceId });
const versionQuery = idQuery.extend({ versionId: resourceId });
const restoreBody = versionQuery.extend({ revision: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const history = "/api/pages/:id/history";

export function historyRoutes(app: FastifyInstance) {
  const { db } = app;
  app.get(contentPath + "/history", contentOptions({ method: "GET", route: history }), (req, reply) => {
    contentBudget(req, reply);
    const { id, limit, offset } = parseBody(listQuery.merge(idQuery), req.query);
    return db.transaction((tx) => {
      recheckMobileAccess(tx, req);
      requireHistoryPage(tx, req.mobilePrincipal!.user.id, id, "viewer");
      const incarnation = mobileGeneration(tx);
      const versions = listVersions(tx, req.mobilePrincipal!.user.id, id, { limit: limit + 1, offset });
      return {
        versions: versions.slice(0, limit),
        nextOffset: versions.length > limit ? offset + limit : null,
        incarnation,
        revision: revision(tx, req, id, incarnation),
      };
    });
  });
  app.get(contentPath + "/history/version", contentOptions({ method: "GET", route: history + "/:versionId" }), (req, reply) => {
    contentBudget(req, reply);
    const { id, versionId } = parseBody(versionQuery, req.query);
    return db.transaction((tx) => {
      recheckMobileAccess(tx, req);
      requireHistoryPage(tx, req.mobilePrincipal!.user.id, id, "viewer");
      const snapshot = requireVersion(tx, req.mobilePrincipal!.user.id, id, versionId);
      return { ...shownSnapshot(tx, req.mobilePrincipal!.user.id, snapshot), title: snapshot.title };
    });
  });
  app.post(
    contentPath + "/history/restore",
    {
      ...contentOptions({ method: "POST", route: history + "/:versionId/restore" }),
      bodyLimit: 4096,
    },
    async (req, reply) => {
      contentBudget(req, reply, true);
      const input = parseBody(restoreBody, req.body);
      const receipt = contentReceipt<{ ok: true; revision: string }>(req);
      await app.collab.loadingDocuments.get(input.id);
      let publish: (() => void) | undefined;
      const result = db.transaction(
        (tx) => {
          const previous = receipt.read(tx);
          const { user } = req.mobilePrincipal!;
          if (previous) {
            requireHistoryPage(tx, user.id, input.id, "editor");
            return previous;
          }
          const incarnation = mobileGeneration(tx);
          const { page, snapshot } = prepareHistoryRestore(tx, user.id, input.id, input.versionId, req.body);
          const current = revision(tx, req, page.id, incarnation);
          if (input.revision !== current) throw new HttpError(409, "history_revision_changed", t("contentAdmin.historyChanged"), { revision: current });
          recordSnapshot(tx, page.id, { content: readContent(app.collab, tx, page.id), force: true });
          publish = replaceDocument(app, tx, page.id, snapshot.content as ProseMirrorNode);
          // Of the stored body: a live room gets the restore once this transaction is committed.
          const content = readContent(null, tx, page.id);
          recordChanges(tx, requestChange(req), () => finishHistoryRestore(tx, page.id, user.id, snapshot, content));
          // A body-only restore leaves the catalog frame intact. Still journal the touched page.
          if (page.title === snapshot.title)
            tx.run(sql`
              INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
              SELECT 'page', ${page.id}, ${page.workspaceId}, ${page.parentId}, 0
              WHERE ${page.kind} <> 'row' OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = ${page.id})
            `);
          return receipt.save(tx, { ok: true, revision: revision(tx, req, page.id, incarnation, true) });
        },
        { behavior: "immediate" },
      );
      publish?.();
      return result;
    },
  );
}

import { t } from "@nibloft/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { openedDatabase, templatesOfPart } from "../../../database-part.js";
import { findRowTemplate, listRowTemplates } from "../../../databases.js";
import type { Db, DbLike } from "../../../db/index.js";
import { HttpError, notFound, parseBody } from "../../../http.js";
import { toSummary } from "../../../pages.js";
import { requirePageRole } from "../../../permissions.js";
import { createDatabaseRow } from "../../../routes/databases.js";
import { applyPageTemplate, createPage, listPageTemplates } from "../../../routes/pages.js";
import { enqueueEffect, wakeCommandEffects } from "../../commands/effects.js";
import { recheckMobileAccess } from "../../access.js";
import { replaceDocument } from "./history.js";
import { contentBudget, contentOptions, contentPath, contentReceipt, listQuery, resourceId } from "./requests.js";

function templateReceipt<T extends object>(req: FastifyRequest, reply: FastifyReply, guard: (tx: DbLike, saved: T) => void, payload?: unknown) {
  contentBudget(req, reply, true);
  const receipt = contentReceipt<T>(req, payload);
  class Replay extends Error {
    constructor(readonly result: T) {
      super();
    }
  }
  function read(tx: DbLike) {
    const saved = receipt.read(tx);
    if (saved) guard(tx, saved);
    return saved;
  }
  return {
    readCommitted: (db: Db) => db.transaction(read, { behavior: "immediate" }),
    beforeCommit(tx: DbLike) {
      const saved = read(tx);
      if (saved) throw new Replay(saved);
    },
    save: receipt.save,
    id: receipt.id,
    actor: receipt.actor,
    replay(error: unknown) {
      return error instanceof Replay ? error.result : undefined;
    },
  };
}

export function mobilePageTemplateReceipt(req: FastifyRequest, reply: FastifyReply, templateId?: string) {
  if (!templateId) throw new HttpError(400, "bad_template", t("error.badTemplate"));
  const userId = req.mobilePrincipal!.user.id;
  const receipt = templateReceipt<{ page: ReturnType<typeof toSummary> }>(req, reply, (tx, saved) => requirePageRole(tx, userId, saved.page.id, "viewer"));
  return {
    ...receipt,
    savePage(tx: DbLike, id: string, linkInParent: boolean) {
      const { page } = requirePageRole(tx, userId, id, "viewer");
      if (page.parentId && linkInParent) {
        enqueueEffect(tx, receipt.actor, receipt.id, { type: "relocate_link", pageId: id, previousParent: null, parentId: page.parentId, closePages: false });
      }
      return receipt.save(tx, { page: toSummary(page) });
    },
    wakeLinks: () => wakeCommandEffects(req.server.db),
  };
}

export function mobileRowTemplateReceipt(req: FastifyRequest, reply: FastifyReply, databaseId: string) {
  const userId = req.mobilePrincipal!.user.id;
  const receipt = templateReceipt<{ id: string; parentId: string }>(
    req,
    reply,
    (tx, saved) => {
      openedDatabase(tx, userId, databaseId);
      if (requirePageRole(tx, userId, saved.id, "viewer").page.parentId !== databaseId) throw notFound();
    },
    { databaseId, body: req.body },
  );
  return { ...receipt, saveRow: (tx: DbLike, id: string, parentId: string) => receipt.save(tx, { id, parentId }) };
}

export function mobileTemplateApplication(req: FastifyRequest, reply: FastifyReply, id: string) {
  const receipt = templateReceipt<{ ok: true }>(req, reply, (tx) => requirePageRole(tx, req.mobilePrincipal!.user.id, id, "editor"));
  let publish: (() => void) | undefined;
  return {
    ...receipt,
    copyOptions: {
      beforeCommit: receipt.beforeCommit,
      afterCommit: () => publish?.(),
      applyContent(tx: DbLike, pageId: string, content: Parameters<typeof replaceDocument>[3]) {
        publish = replaceDocument(req.server, tx, pageId, content);
      },
      onCreate(tx: DbLike) {
        receipt.save(tx, { ok: true });
      },
    },
  };
}

const listRowQuery = listQuery.extend({ databaseId: resourceId });

export function templateRoutes(app: FastifyInstance) {
  app.get(contentPath + "/templates", contentOptions({ method: "GET", route: "/api/pages/templates" }), (req, reply) => {
    contentBudget(req, reply);
    const paging = parseBody(listQuery, req.query);
    return app.db.transaction((tx) => {
      recheckMobileAccess(tx, req);
      return listPageTemplates(tx, req.mobilePrincipal!.user.id, paging);
    });
  });
  app.get(contentPath + "/templates/rows", contentOptions({ method: "GET", route: "/api/databases/:id" }), (req, reply) => {
    contentBudget(req, reply);
    const { databaseId, limit, offset } = parseBody(listRowQuery, req.query);
    return app.db.transaction((tx) => {
      recheckMobileAccess(tx, req);
      const opened = openedDatabase(tx, req.mobilePrincipal!.user.id, databaseId);
      const { page } = opened;
      const theirs = opened.kind === "part" ? templatesOfPart(tx, opened) : undefined;
      const templates = theirs?.slice(offset, offset + limit + 1) ?? listRowTemplates(tx, databaseId, { limit: limit + 1, offset });
      const activeDefault = theirs
        ? theirs.find(({ id }) => id === page.defaultTemplateId)
        : page.defaultTemplateId
          ? findRowTemplate(tx, databaseId, page.defaultTemplateId)
          : undefined;
      return {
        templates: templates.slice(0, limit),
        nextOffset: templates.length > limit ? offset + limit : null,
        defaultTemplateId: activeDefault?.id ?? null,
      };
    });
  });
  app.post(contentPath + "/templates/pages", contentOptions({ method: "POST", route: "/api/pages" }), (req, reply) => createPage(req, reply, true));
  app.post(contentPath + "/templates/rows", contentOptions({ method: "POST", route: "/api/databases/:id/rows" }), (req, reply) =>
    createDatabaseRow(req, reply, true),
  );
  app.post(contentPath + "/templates/apply", contentOptions({ method: "POST", route: "/api/pages/:id/apply-template" }), (req, reply) =>
    applyPageTemplate(req, reply, true),
  );
}

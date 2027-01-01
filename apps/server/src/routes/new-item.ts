import { z } from "zod";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { listsFiles } from "@nibloft/shared/new-item";
import { appendContent, readContent } from "../collab.js";
import { pages } from "../db/schema.js";
import { parseBody, requireUser } from "../http.js";
import { assertUnlocked } from "../locks.js";
import { fileBlocks, newItemDatabases, newItemPeople, newItemSettings, similarItems } from "../new-item.js";
import { requirePageRole } from "../permissions.js";
import { readRow } from "../narrowing.js";
import { readPresentation } from "../presentations.js";
import { recheckRequest } from "../request-credentials.js";

const peopleQuery = z.object({ project: z.string().min(1).max(200).optional() });
const similarQuery = z.object({ title: z.string().max(500).default("") });
const filesInput = z.strictObject({ ids: z.array(z.string().min(1).max(64)).min(1).max(20) });

/** The "New item" window (src/new-item.ts). The row is made by POST /databases/:id/rows. */
export const newItemRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  app.addHook("onSend", async (_req, reply) => {
    reply.header("cache-control", "private, no-store");
  });

  app.get("/databases", async (req) => ({ databases: newItemDatabases(db, requireUser(req).id) }));

  app.get<{ Params: { id: string } }>("/databases/:id", async (req) => ({ settings: newItemSettings(db, requireUser(req).id, req.params.id) }));

  app.get<{ Params: { id: string } }>("/databases/:id/people", async (req) => {
    const user = requireUser(req);
    return { people: newItemPeople(db, user, req.params.id, parseBody(peopleQuery, req.query).project) };
  });

  app.get<{ Params: { id: string } }>("/databases/:id/similar", async (req) => {
    const user = requireUser(req);
    return { items: similarItems(db, user.id, req.params.id, parseBody(similarQuery, req.query).title) };
  });

  /**
   * Shows files that were uploaded to a new row's page, where its page has no list of files: as blocks at the end of its
   * text. With such a list, in the layout that this row has, there is nothing to do.
   */
  app.post<{ Params: { id: string } }>("/pages/:id/files", async (req) => {
    const user = requireUser(req);
    const { ids } = parseBody(filesInput, req.body);
    const check = (userId: string) => {
      const found = requirePageRole(db, userId, req.params.id, "editor");
      assertUnlocked(found.page);
      return found;
    };
    const { page, role } = check(user.id);
    const named = [...new Set(ids)];
    const blocks = fileBlocks(db, page.id, named);
    // The layout and the cells as this person gets them: what the page of the item goes by.
    const { properties, row } = readRow(db, user.id, page.parentId!, page.id, role);
    const { document } = readPresentation(db, user.id, page.parentId!, page.id);
    if (listsFiles(document, properties, row.values)) return { ok: true };
    // Once is enough: a file that the text already names, as after a request that was sent again, isn't added.
    const text = JSON.stringify(readContent(app.collab, db, page.id));
    const missing = blocks.filter((_, at) => !text.includes(named[at]!));
    if (missing.length) {
      await appendContent(app.collab, db, page.id, missing, () => void recheckRequest(db, req, check));
      db.update(pages).set({ updatedAt: new Date(), updatedBy: user.id }).where(eq(pages.id, page.id)).run();
    }
    return { ok: true };
  });
};

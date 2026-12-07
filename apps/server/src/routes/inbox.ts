import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { captureInput, captureTargetInput, t, type CaptureTarget, type CaptureTargetInfo } from "@nibloft/shared";
import { HttpError, parseBody, requireUser } from "../http.js";
import { capture, captureDestination, captureTargetPage, ensureInbox, inboxItems, presetCells, presettable } from "../inbox.js";
import { requirePageRole } from "../permissions.js";
import { caller, requestRunner } from "../buttons.js";
import { listProperties } from "../databases.js";
import { users } from "../db/schema.js";

/** Each user's inbox: quick notes, filed later. */
export const inboxRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  /** The inbox, for whoever may write in it: with an API token, one that reaches the personal space, read and write. */
  const inboxOf = (userId: string, min: "viewer" | "editor") => {
    const pageId = ensureInbox(db, userId);
    requirePageRole(db, userId, pageId, min);
    return pageId;
  };

  app.get("/inbox", async (req) => {
    const pageId = inboxOf(requireUser(req).id, "viewer");
    return { pageId, items: inboxItems(db, pageId) };
  });

  app.post("/inbox", async (req) => {
    const user = requireUser(req);
    const input = parseBody(captureInput, req.body);
    // Notes sent elsewhere don't need the inbox; the destination is checked with the same reach (a token's spaces).
    if (!captureDestination(db, user.id)) inboxOf(user.id, "editor");
    return { page: await capture(db, app.collab, user, input, caller(app, requestRunner(req).headers)) };
  });

  /** Where quick notes go (My account › Quick capture). */
  app.get("/inbox/target", async (req): Promise<CaptureTargetInfo> => {
    const user = requireUser(req);
    const target = db.select({ captureTarget: users.captureTarget }).from(users).where(eq(users.id, user.id)).get()?.captureTarget ?? null;
    const page = target && captureTargetPage(db, user.id, target.pageId);
    return {
      target,
      page: page ? { id: page.id, title: page.title, icon: page.icon, kind: page.kind as "page" | "database" | "row" } : null,
    };
  });

  app.put("/inbox/target", async (req): Promise<{ target: CaptureTarget | null }> => {
    const user = requireUser(req);
    const input = parseBody(captureTargetInput, req.body).target;
    let target: CaptureTarget | null = null;
    if (input) {
      const page = captureTargetPage(db, user.id, input.pageId);
      if (!page) throw new HttpError(400, "bad_target", t("inbox.badTarget"));
      // A database keeps the values of the columns it has, once they read well; a page has none.
      const properties = page.kind === "database" ? listProperties(db, page.id).filter(presettable) : [];
      const values = Object.fromEntries(Object.entries(input.values).filter(([id, text]) => text.trim() && properties.some((p) => p.id === id)));
      presetCells(db, user, properties, values, undefined, true);
      target = { pageId: page.id, values };
    }
    db.update(users).set({ captureTarget: target }).where(eq(users.id, user.id)).run();
    return { target };
  });
};

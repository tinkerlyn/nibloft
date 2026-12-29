import type { FastifyPluginAsync } from "fastify";
import { copying, requestChange } from "../change-context.js";
import { requireUser } from "../http.js";
import { ensureHomePage, homePageOf, recentPages } from "../home.js";
import { createDemo } from "../demo.js";
import { accountSpaceOf } from "../own-space.js";

/** Each user's home page and the pages they visited lately. */
export const homeRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get("/home", async (req) => {
    const user = requireUser(req);
    // A user's very first visit also gets the demo page. `examples` says so: the sidebar may have its list already.
    const first = !homePageOf(db, user.id);
    const pageId = ensureHomePage(db, user.id);
    if (first && app.config.demoPage !== false) {
      try {
        await createDemo(db, app.config.dataDir, user.id, copying(requestChange(req)));
        return { pageId, examples: true };
      } catch (err) {
        req.log.error(err, "demo page not created");
      }
    }
    return { pageId };
  });

  // The account space holding the home page (own-space.ts), for its trash; null until it is made.
  app.get("/account-space", async (req) => ({ id: accountSpaceOf(db, requireUser(req).id) ?? null }));

  // The demo page again, on request (from the account page).
  app.post("/demo", async (req) => ({ pageId: await createDemo(db, app.config.dataDir, requireUser(req).id, copying(requestChange(req))) }));

  app.get<{ Querystring: { limit?: string } }>("/recent", async (req) => {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 12));
    return { pages: recentPages(db, requireUser(req).id, limit) };
  });
};

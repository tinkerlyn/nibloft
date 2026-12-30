import {
  doneNoticesInput,
  laterNoticesInput,
  NOTICE_COUNT_MAX,
  noticesQuery,
  readNoticesInput,
  t,
  watchInput,
  watchPrefsInput,
  type Locale,
} from "@nibloft/shared";
import type { FastifyPluginAsync } from "fastify";
import type { DbLike } from "../db/index.js";
import { HttpError, parseBody, requireUser } from "../http.js";
import { countUnread, markDone, markRead, putOff, readInbox } from "../inbox.js";
import { requirePageRole } from "../permissions.js";
import { setWatching, setWatchPrefs, watchInfo, watchPrefs } from "../watching.js";

/** The inbox, and who watches a page. Like the older notifications, none of it is open to API tokens (api-tokens.ts). */
export const noticeRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get("/notices", async (req) => {
    const user = requireUser(req);
    return readInbox(db, user.id, user.locale as Locale, parseBody(noticesQuery, req.query));
  });

  app.get("/notices/count", async (req) => ({ unread: countUnread(db, requireUser(req).id), max: NOTICE_COUNT_MAX }));

  app.post("/notices/read", async (req) => {
    const user = requireUser(req);
    const { ids } = parseBody(readNoticesInput, req.body ?? {});
    db.transaction((tx) => markRead(tx, user.id, ids));
    return { ok: true };
  });

  app.post("/notices/done", async (req) => {
    const user = requireUser(req);
    const input = parseBody(doneNoticesInput, req.body);
    db.transaction((tx) => markDone(tx, user.id, "ids" in input ? input.ids : "read"));
    return { ok: true };
  });

  app.post("/notices/later", async (req) => {
    const user = requireUser(req);
    const { ids, until } = parseBody(laterNoticesInput, req.body);
    db.transaction((tx) => putOff(tx, user.id, ids, until === null ? null : new Date(until)));
    return { ok: true };
  });

  app.get("/account/watching", async (req) => ({ prefs: watchPrefs(db, requireUser(req).id) }));

  app.put("/account/watching", async (req) => {
    const user = requireUser(req);
    const input = parseBody(watchPrefsInput, req.body);
    db.transaction((tx) => setWatchPrefs(tx, user.id, input));
    return { prefs: watchPrefs(db, user.id) };
  });

  app.get<{ Params: { id: string } }>("/pages/:id/watch", async (req) => {
    const user = requireUser(req);
    requireWatchable(db, user.id, req.params.id);
    return watchInfo(db, user.id, req.params.id);
  });

  app.put<{ Params: { id: string } }>("/pages/:id/watch", async (req) => {
    const user = requireUser(req);
    requireWatchable(db, user.id, req.params.id);
    const { watching } = parseBody(watchInput, req.body);
    setWatching(db, user.id, req.params.id, watching);
    return watchInfo(db, user.id, req.params.id);
  });
};

/** Whoever can read a page or a row can watch it. Databases come later. */
function requireWatchable(db: DbLike, userId: string, pageId: string) {
  const { page } = requirePageRole(db, userId, pageId, "viewer");
  if (page.kind !== "page" && page.kind !== "row") throw new HttpError(400, "not_a_page", t("error.notAPage"));
}

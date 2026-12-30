import {
  addWatchersInput,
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
import { needsPageError } from "../databases.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { countUnread, markDone, markRead, putOff, readInbox } from "../inbox.js";
import { noteAdded } from "../notices.js";
import { requirePageRole } from "../permissions.js";
import { setWatchingView, viewFor, watchedViews } from "../view-watching.js";
import { addableWatchers, addWatcher, setWatching, setWatchPrefs, watchInfo, watchPrefs } from "../watching.js";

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

  // Whom one can add to those who watch: people one knows and who can read the page.
  app.get<{ Params: { id: string } }>("/pages/:id/watch/people", async (req) => {
    const user = requireUser(req);
    requireWatchable(db, user.id, req.params.id, "commenter");
    return { people: addableWatchers(db, user, req.params.id) };
  });

  app.post<{ Params: { id: string } }>("/pages/:id/watch/people", async (req) => {
    const user = requireUser(req);
    const { userIds } = parseBody(addWatchersInput, req.body);
    const { id: pageId } = req.params;
    db.transaction(
      (tx) => {
        requireWatchable(tx, user.id, pageId, "commenter");
        const addable = new Set(addableWatchers(tx, user, pageId).map(({ id }) => id));
        // Whoever is shown as watching already stays as they are, and isn't told.
        const shown = new Set(watchInfo(tx, user.id, pageId).people.map(({ id }) => id));
        // Somebody unknown, who can't read it or who isn't there is answered alike.
        if (userIds.some((id) => !addable.has(id) && !shown.has(id))) throw new HttpError(400, "not_addable", t("error.notAddable"));
        const at = new Date();
        for (const userId of new Set(userIds)) {
          if (!addable.has(userId)) continue;
          addWatcher(tx, pageId, userId, at);
          noteAdded(tx, { userId, pageId, actorId: user.id, at: at.getTime() });
        }
      },
      { behavior: "immediate" },
    );
    return watchInfo(db, user.id, pageId);
  });

  app.get("/account/watched-views", async (req) => ({ views: watchedViews(db, requireUser(req).id) }));

  app.put<{ Params: { id: string } }>("/views/:id/watch", async (req) => {
    const user = requireUser(req);
    const { watching } = parseBody(watchInput, req.body);
    db.transaction((tx) => {
      if (watching) {
        const view = viewFor(tx, user.id, req.params.id);
        if (!view) throw notFound();
        if (!view.watchable) throw needsPageError();
      }
      // Stopping is answered alike whether there is such a view or not.
      setWatchingView(tx, user.id, req.params.id, watching);
    });
    return { views: watchedViews(db, user.id) };
  });
};

/** Whoever can read a page or a row can watch it. Of a database, its views are watched. */
function requireWatchable(db: DbLike, userId: string, pageId: string, role: "viewer" | "commenter" = "viewer") {
  const { page } = requirePageRole(db, userId, pageId, role);
  if (page.kind !== "page" && page.kind !== "row") throw new HttpError(400, "not_a_page", t("error.notAPage"));
}

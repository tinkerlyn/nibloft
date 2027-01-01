import {
  accountPushInput,
  addWatchersInput,
  doneNoticesInput,
  FEATURE_NOTICE_CHANNELS,
  featureNoticesInput,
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
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { countUnread, markDone, markRead, putOff, readInbox } from "../inbox.js";
import { advancePreferenceClocks } from "../mobile/parity/account-admin/preferences.js";
import { contentBudget } from "../mobile/parity/content-admin/requests.js";
import { noteAdded } from "../notices.js";
import { requireWatchableView, setWatchingView, watchedViews } from "../view-watching.js";
import { addableWatchers, addWatcher, requireWatchable, setWatching, setWatchPrefs, watchInfo, watchPrefs } from "../watching.js";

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
    db.transaction((tx) => {
      setWatchPrefs(tx, user.id, input);
      advancePreferenceClocks(tx, user.id, Object.keys(input).map((reason) => `watch.${reason}`));
    });
    return { prefs: watchPrefs(db, user.id) };
  });

  // Kinds of notices that features for spaces have. Somebody in no space with one, who was never told anything, has none to choose from.
  const featureSettings = (userId: string) => app.spaceFeatures.notices.settings(db, userId, app.mailer.enabled());
  app.get("/account/feature-notices", async (req) => featureSettings(requireUser(req).id));

  app.put<{ Params: { channel: string } }>("/account/feature-notices/:channel", async (req) => {
    const { id } = requireUser(req);
    const channel = FEATURE_NOTICE_CHANNELS.find((one) => one === req.params.channel);
    const input = parseBody(featureNoticesInput, req.body);
    const known = new Set(featureSettings(id).kinds.map(({ key }) => key));
    if (!channel || Object.keys(input).some((key) => !known.has(key))) throw notFound();
    db.transaction((tx) => app.spaceFeatures.notices.choose(tx, id, channel, input), { behavior: "immediate" });
    return featureSettings(id);
  });

  // What the iPads of this person are sent pushes about. An iPad reads and changes its own choice at /api/mobile/v1/push.
  app.get("/account/push", async (req) => app.mobilePush.devices(requireUser(req).id));

  app.put<{ Params: { id: string } }>("/account/push/:id", async (req) => {
    const user = requireUser(req);
    const input = parseBody(accountPushInput, req.body);
    const changed = app.mobilePush.changeDevice(user.id, req.params.id, input);
    if (!changed) throw notFound();
    return changed;
  });

  // Devices ask here too. They watch and stop with a command (`page.watch`).
  app.get<{ Params: { id: string } }>("/pages/:id/watch", async (req, reply) => {
    const user = requireUser(req);
    contentBudget(req, reply);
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

  // Whom one can add to those who watch: people one knows and who can read the page. Devices ask here, and add here.
  app.get<{ Params: { id: string } }>("/pages/:id/watch/people", async (req, reply) => {
    const user = requireUser(req);
    contentBudget(req, reply);
    requireWatchable(db, user.id, req.params.id, "commenter");
    return { people: addableWatchers(db, user, req.params.id) };
  });

  app.post<{ Params: { id: string } }>("/pages/:id/watch/people", async (req, reply) => {
    const user = requireUser(req);
    contentBudget(req, reply);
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

  // Devices too. They watch and stop with a command (`view.watch`).
  app.get("/account/watched-views", async (req, reply) => {
    const user = requireUser(req);
    contentBudget(req, reply);
    return { views: watchedViews(db, user.id) };
  });

  app.put<{ Params: { id: string } }>("/views/:id/watch", async (req) => {
    const user = requireUser(req);
    const { watching } = parseBody(watchInput, req.body);
    db.transaction((tx) => {
      if (watching) requireWatchableView(tx, user.id, req.params.id);
      // Stopping is answered alike whether there is such a view or not.
      setWatchingView(tx, user.id, req.params.id, watching);
    });
    return { views: watchedViews(db, user.id) };
  });
};

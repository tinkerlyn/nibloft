import { teamDirectoryKey, teamWorkspacesKey } from "../team-workspaces/client";
import { teamGroupsKey } from "../team-groups/client";
import { useEffect } from "react";
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { DatabaseData, PageDetail } from "@nibloft/shared";
import { instanceSettingsSaved } from "./api";
import { capabilitiesKey } from "./capabilities";
import { joinStream } from "./live-share";
import { forgetEdits, isOwnEdit, liveStream, setLiveTells } from "./live-stream";
import { isLinkedPages, isPageView, keys, linksToRowsOf } from "./queries";
import { readerKeys } from "./reader";
import { dispatchPluginLive } from "../plugins/registry";
import { flush } from "./offline";
import { dbKey } from "../database/hooks";
import { isPart, presentationKey } from "../database/presentation";
import { commentsKey } from "../comments/queries";
import { activityKey } from "./activity";
import { noticesKey, watchKey } from "../notices/queries";
import { remindersKey } from "./reminders";
import { pageFilesKey } from "./pageFiles";
import { refreshClientPolicy } from "./client-policy";

export const surfaceLiveEvent = "nibloft:surface-live";
export type SurfaceLiveEvent =
  { type: "surface"; pageId: string; seq: number } | { type: "page"; pageId: string } | { type: "pages" | "access" | "connected" | "disconnected" };

export const surfaceStreamConnected = () => liveStream.connected;
const emitSurfaceEvent = (detail: SurfaceLiveEvent) => window.dispatchEvent(new CustomEvent(surfaceLiveEvent, { detail }));

type LiveEvent =
  | { type: "surface"; pageId: string; seq: number }
  | { type: "pages"; workspaceId: string }
  | { type: "access" }
  | { type: "page"; pageId: string }
  | { type: "database"; pageId: string; edits?: string[] }
  | { type: "presentation"; pageId: string; databaseId: string }
  | { type: "comments"; pageId: string }
  | { type: "notices" }
  | { type: "watching"; pageId: string }
  | { type: "favorite-views" }
  | { type: "files"; pageId: string }
  | { type: "web-links"; pageId: string }
  | { type: "page-links"; pageId: string }
  | { type: "annotations"; attachmentId: string }
  | { type: "plugin"; pluginId: string; data: unknown };

/**
 * What a change to a space's page tree (or to every space's, after a lost connection) may have changed: the sidebar
 * and lists, and the pages open in that space, which may have been renamed, moved, put in the trash or restored by
 * someone else (a page in the trash no longer loads, and shows as such). Only the page views reload: links and tabs
 * showing a page keep what they have (each reload is a request), and the pages opened before reload when next shown.
 * Without a space, access may have changed too: what was kept of pages no longer shown goes, so that none shows again
 * before the server allowed it.
 */
export const refreshTree = (qc: QueryClient, workspaceId?: string) => {
  if (!workspaceId) qc.removeQueries({ queryKey: ["page"], predicate: (query) => query.getObserversCount() === 0 });
  return Promise.all([
    qc.invalidateQueries({ queryKey: workspaceId ? keys.pages(workspaceId) : ["pages"] }),
    qc.invalidateQueries({
      queryKey: ["page"],
      // Not what is nested under a page's key (a file's body).
      predicate: (query) => query.queryKey.length === 2 && (!workspaceId || (query.state.data as PageDetail | undefined)?.workspaceId === workspaceId),
      refetchType: "none",
    }),
    qc.invalidateQueries({
      queryKey: ["page"],
      predicate: (query) =>
        query.observers.some((observer) => isPageView(observer.options.meta)) &&
        (!workspaceId || (query.state.data as PageDetail | undefined)?.workspaceId === workspaceId),
    }),
    // Titles of the pages that the texts on the screen link to: one request for each text.
    qc.invalidateQueries({ queryKey: ["page"], predicate: isLinkedPages }),
    qc.invalidateQueries({ queryKey: keys.shared }),
    qc.invalidateQueries({ queryKey: ["plugin-database-workspaces"] }),
    qc.invalidateQueries({ queryKey: ["plugin-resource-workspace"] }),
    qc.invalidateQueries({ queryKey: ["gallery"] }),
    // Discard even an in-flight first decision if the page moved or access changed.
    qc.resetQueries({ queryKey: keys.galleryDestinations }),
    qc.invalidateQueries({ queryKey: keys.favorites }),
    qc.invalidateQueries({ queryKey: keys.favoriteViews }),
    qc.invalidateQueries({ queryKey: ["trash"] }),
    qc.invalidateQueries({ queryKey: ["library"] }),
    qc.invalidateQueries({ queryKey: ["graph"] }),
  ]);
};

/** What an event has read again now or did a moment ago; true once another came since. */
const rereading = new Map<string, boolean>();
/**
 * The time between two such reads: many people editing a large database don't have it downloaded each time. Longer when
 * a read takes long (a large database, a busy server), up to how often it is asked for without a stream.
 */
const rest = (took: number) => Math.min(5000, Math.max(1000, took * 10));
/** The server writes something every 25 seconds: a stream silent for longer (ms) is lost, though nothing says so. */
const SILENCE = 60_000;

/**
 * Reads again what the server said has changed: at once, then at most every second while changes go on. A read
 * under way may be from before the change: it is left to finish, and the next one mostly finds nothing new. A tab nobody
 * sees only takes note, and reads when it is shown.
 */
export async function reread(qc: QueryClient, queryKey: QueryKey) {
  const id = JSON.stringify(queryKey);
  if (rereading.has(id)) return void rereading.set(id, true);
  do {
    rereading.set(id, false);
    await qc.refetchQueries({ queryKey, fetchStatus: "fetching" }, { cancelRefetch: false });
    const started = Date.now();
    const refetchType = document.visibilityState === "visible" ? "active" : "none";
    await qc.invalidateQueries({ queryKey, refetchType }, { cancelRefetch: false });
    await new Promise((resolve) => setTimeout(resolve, rest(Date.now() - started)));
  } while (rereading.get(id));
  rereading.delete(id);
}

/** Reads a database again, and those on screen whose relations (and the rollups and formulas through them) read it. */
function rereadDatabase(qc: QueryClient, id: string) {
  const ids = new Set([id]);
  for (const [key, data] of qc.getQueriesData<DatabaseData>({ queryKey: ["database"], type: "active" }))
    if (data?.properties.some((p) => p.type === "relation" && p.config.databaseId === id)) ids.add(key[1] as string);
  for (const each of ids) void reread(qc, dbKey(each));
  rereadRows(qc, id);
}

/** The rows of a database that are open as pages: what is above their text is read by itself. */
function rereadRows(qc: QueryClient, databaseId: string) {
  for (const { queryKey } of qc.getQueryCache().findAll({ queryKey: ["database-row"], type: "active", predicate: ({ meta }) => meta?.databaseId === databaseId }))
    void reread(qc, queryKey);
}

/** The activity of its rows, on screen. Of one's own changes too: they are in it only once the server has them. */
function rereadActivity(qc: QueryClient, databaseId: string) {
  for (const { queryKey } of qc.getQueryCache().findAll({ queryKey: ["activity"], type: "active", predicate: ({ meta }) => meta?.databaseId === databaseId }))
    void reread(qc, queryKey);
}

/** How much of a project, a sprint or a release is done (trackers/Progress.tsx), on screen: of one's own changes too, as the server counts. */
function rereadProgress(qc: QueryClient, databaseId: string) {
  const counts = ({ state }: { state: { data: unknown } }) => (state.data as { databaseId: string } | null | undefined)?.databaseId === databaseId;
  for (const { queryKey } of qc.getQueryCache().findAll({ queryKey: ["tracker-progress"], type: "active", predicate: counts })) void reread(qc, queryKey);
}

export const refreshSharingViews = (qc: QueryClient) =>
  Promise.all([
    qc.resetQueries({ queryKey: teamDirectoryKey }),
    qc.invalidateQueries({ queryKey: teamGroupsKey }),
    qc.resetQueries({ queryKey: ["shares"] }),
    qc.resetQueries({ queryKey: ["members"] }),
    qc.resetQueries({ queryKey: ["public-link"] }),
  ]);

export function refreshGrantAccess(qc: QueryClient) {
  void refreshClientPolicy(true).then(() => flush(true));
  return Promise.all([
    qc.invalidateQueries({ queryKey: keys.workspaces }),
    // Whether a feature is on for a page shared with somebody who isn't in its space (components/PluginSections.tsx).
    qc.invalidateQueries({ queryKey: ["feature-page"] }),
    qc.resetQueries({ queryKey: teamWorkspacesKey }),
    qc.invalidateQueries({ queryKey: ["page"] }),
    // Which rows, options and names one gets hangs on what one may open elsewhere.
    qc.invalidateQueries({ queryKey: ["database"] }),
    qc.invalidateQueries({ queryKey: ["database-row"] }),
    qc.resetQueries({ queryKey: ["activity"] }),
    qc.invalidateQueries({ queryKey: ["tracker-progress"] }),
    qc.resetQueries({ queryKey: ["page-files"] }),
    qc.invalidateQueries({ queryKey: ["page-links"] }),
    qc.invalidateQueries({ queryKey: ["web-links"] }),
    qc.invalidateQueries({ queryKey: ["pull-requests"] }),
    qc.invalidateQueries({ queryKey: ["file-info"] }),
    qc.invalidateQueries({ queryKey: ["presentation"] }),
    // The people and groups one sees are those one shares something with.
    qc.invalidateQueries({ queryKey: keys.users }),
    qc.invalidateQueries({ queryKey: keys.groups }),
    refreshSharingViews(qc),
    refreshTree(qc),
  ]);
}

/**
 * Listens to the server for changes made by others (a page added to a shared space, a new share…) and refetches
 * what they change, so the sidebar is up to date without reloading. The tabs of an account share one stream.
 */
export function useLiveEvents(signedIn: boolean, accountId?: string) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!signedIn || typeof EventSource === "undefined") return;
    const refreshCapabilities = () => {
      void qc.invalidateQueries({ queryKey: capabilitiesKey });
      void qc.invalidateQueries({ queryKey: ["shares"] });
    };
    window.addEventListener(instanceSettingsSaved, refreshCapabilities);
    let opened = false;
    let source: Pick<EventSource, "readyState" | "close">;
    let failures = 0;
    let openedAt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // When the stream last said something; 0 while there is none, or one of an older server, which sends nothing to see.
    let heard = 0;
    // By the clock, not a timer of a minute: those stop while a computer sleeps.
    const listening = setInterval(() => {
      if (heard && Date.now() - heard > SILENCE) onError();
    }, 10_000);
    // The server can end a stream (a person's oldest one when they open too many, or a lagging one): reconnect,
    // waiting longer after each failure, from the stream's own 5 seconds up to 5 minutes. A stream that stayed up a
    // minute counts as healthy again; coming back online reconnects at once.
    const reconnect = (delay: number) => {
      clearTimeout(retry);
      retry = setTimeout(() => connect(), delay);
    };
    const onOnline = () => {
      if (source.readyState !== EventSource.CLOSED) return;
      failures = 0;
      reconnect(0);
    };
    window.addEventListener("online", onOnline);
    const connect = (share = true) => {
      const shared = share && accountId ? joinStream(accountId, () => connect(false)) : undefined;
      const stream = shared ?? new EventSource("/api/events");
      source = stream;
      stream.addEventListener("hello", onHello);
      stream.addEventListener("ping", () => (heard = Date.now()));
      stream.onopen = onOpen;
      stream.onerror = onError;
      stream.onmessage = onMessage;
    };
    const onOpen = () => {
      openedAt = Date.now();
      void refreshClientPolicy();
      // After a lost connection, catch up on what was missed meanwhile.
      if (opened) {
        void Promise.all([
          qc.invalidateQueries({ queryKey: capabilitiesKey }),
          refreshTree(qc),
          qc.invalidateQueries({ queryKey: keys.workspaces }),
          qc.resetQueries({ queryKey: teamWorkspacesKey }),
          qc.invalidateQueries({ queryKey: ["annotations"] }),
          refreshSharingViews(qc),
        ]);
      }
      opened = liveStream.connected = true;
      liveStream.since = openedAt;
      emitSurfaceEvent({ type: "connected" });
    };
    // From now on the server tells of these changes: polling slows down, after a last look at what came before.
    const onHello = (e: MessageEvent<string>) => {
      const { events, account } = JSON.parse(e.data) as { events: string[]; account?: string };
      // Opened with the cookie of another account, which this tab hasn't noticed yet: nothing of it is for this tab.
      if (accountId && account && account !== accountId) return onError();
      heard = Date.now();
      setLiveTells(events);
      // The events of these may have been missed, and named them to others. All is read now.
      forgetEdits();
      void reread(qc, ["database"]);
      void reread(qc, ["presentation"]);
      void reread(qc, ["database-row"]);
      void reread(qc, ["comments"]);
      void reread(qc, ["activity"]);
      void reread(qc, noticesKey);
      void reread(qc, ["page-files"]);
      void reread(qc, ["page-links"]);
      void reread(qc, ["web-links"]);
      void reread(qc, ["pull-requests"]);
    };
    const onError = () => {
      heard = 0;
      liveStream.connected = false;
      setLiveTells([]);
      emitSurfaceEvent({ type: "disconnected" });
      source.close();
      if (openedAt && Date.now() - openedAt > 60_000) failures = 0;
      openedAt = 0;
      reconnect(Math.min(300_000, 5_000 * 2 ** failures++));
    };
    const onMessage = (e: MessageEvent<string>) => {
      const event = JSON.parse(e.data) as LiveEvent;
      if (event.type === "surface" || event.type === "page" || event.type === "pages" || event.type === "access") emitSurfaceEvent(event);
      if (event.type === "surface") return;
      if (event.type === "plugin") dispatchPluginLive(event.pluginId, event.data);
      else if (event.type === "pages") {
        void refreshTree(qc, event.workspaceId);
        // A linked page may have another title now, be in the trash or back.
        void reread(qc, ["page-links"]);
      }
      // Locked or unlocked elsewhere: the page (or database) shows read-only, or editable again, at once.
      else if (event.type === "page")
        void Promise.all([
          qc.invalidateQueries({ queryKey: keys.page(event.pageId) }),
          qc.resetQueries({ queryKey: [...keys.galleryDestinations, event.pageId] }),
          qc.invalidateQueries({ queryKey: ["database", event.pageId] }),
        ]);
      // Not the page: only what it lists.
      else if (event.type === "database") {
        if (!isOwnEdit(event.edits)) rereadDatabase(qc, event.pageId);
        rereadActivity(qc, event.pageId);
        // The same of a linked item.
        void reread(qc, ["page-links"]);
        rereadProgress(qc, event.pageId);
        // Of one's own changes too: only the database shows them already.
        for (const { queryKey } of qc.getQueryCache().findAll({ predicate: linksToRowsOf(event.pageId) })) void reread(qc, queryKey);
      } else if (event.type === "presentation") {
        void reread(qc, presentationKey(event.databaseId));
        // Which columns somebody gets who reads only some of the rows depends on it.
        if (isPart(qc, event.databaseId)) rereadRows(qc, event.databaseId);
      }
      else if (event.type === "comments") {
        void reread(qc, commentsKey(event.pageId));
        void reread(qc, activityKey(event.pageId));
      } else if (event.type === "notices") {
        void reread(qc, noticesKey);
        void reread(qc, remindersKey);
      } else if (event.type === "watching") {
        // One's own bell too: watching begins by itself.
        void reread(qc, watchKey(event.pageId));
        void reread(qc, keys.page(event.pageId));
      } else if (event.type === "favorite-views") void reread(qc, keys.favoriteViews);
      else if (event.type === "files") void reread(qc, pageFilesKey(event.pageId));
      // They come with the row; a page that is no row asks for them.
      else if (event.type === "web-links") {
        void reread(qc, ["database-row", event.pageId]);
        void reread(qc, ["web-links", event.pageId]);
        void reread(qc, ["pull-requests"]);
      } else if (event.type === "page-links") void reread(qc, ["page-links", event.pageId]);
      // Annotations of a file changed: a reader showing it asks for what changed since its cursor (reader/annotations.ts).
      else if (event.type === "annotations")
        void Promise.all([
          qc.invalidateQueries({ queryKey: readerKeys.annotations(event.attachmentId) }),
          qc.invalidateQueries({ queryKey: readerKeys.references(event.attachmentId) }),
        ]);
      // A type this version does not know is ignored (docs/SURFACE_SYNC.md, "Change notification").
      else if (event.type === "access") void refreshGrantAccess(qc);
    };
    connect();
    return () => {
      clearTimeout(retry);
      clearInterval(listening);
      window.removeEventListener("online", onOnline);
      source.close();
      liveStream.connected = false;
      setLiveTells([]);
      forgetEdits();
      emitSurfaceEvent({ type: "disconnected" });
      window.removeEventListener(instanceSettingsSaved, refreshCapabilities);
    };
  }, [signedIn, accountId, qc]);
}

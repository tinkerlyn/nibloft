import { useEffect } from "react";
import { useQueryClient, type FetchQueryOptions, type QueryClient, type QueryFunction, type QueryKey } from "@tanstack/react-query";
import { hasDocumentBody, type PageDetail } from "@nibloft/shared";
import { commentsQuery } from "../comments/queries";
import { databaseQuery, dbKey, rowFromDatabase, rowQuery } from "../database/hooks";
import { warm as warmDocument } from "../editor/document-pool";
import { isFileBody, pageBodyQuery } from "../page-types/fileBody";
import { preloadSurface } from "../page-types/registry";
import { tasksQuery } from "../tasks/queries";
import { ApiError, isOnline, readAhead } from "./api";
import { hasPageAccessLoss } from "./offline-authorization";
import { isPlacePath } from "./panes";
import { presentationKey, presentationQuery } from "../database/presentation";
import { backlinksQuery, graphQuery, isPageView, keys, knownPage, libraryQuery, pageQuery } from "./queries";
import { fileInfoQuery } from "./reader";
import { preloadPlace } from "./screens";
import { getSessionUser } from "./session";

/**
 * Loads what a link opens while the person is still pointing at it, so that it is there when they click.
 *
 * One listener on the document (`usePrefetch`, in the app's frame) covers every link to a place of the app, wherever it
 * is drawn. Something else that opens a place says which with `data-prefetch="/page/<id>"`. The pointer has to rest on it
 * for a moment, or the keyboard to reach it; pressing it starts at once. What is loaded goes in the query cache, under
 * the same keys and with the same requests and access checks as when the place is opened. Reading is not visiting
 * (lib/visit.ts), and pointing changes nothing on screen: what can't be read any more is only taken off it when the
 * place is opened (`readAhead` in lib/api.ts). Nor is anything kept for offline use before that (public/sw.js). The text
 * of a Document waits in a pool of its own (editor/document-pool.ts). Public pages have no such listener.
 */

/** How long the pointer rests on a target before it is loaded: less, and moving down a list loads all of it. */
const REST = 100;
/** Targets loading at the same time. The latest one pointed at waits for its turn; the others are left out. */
const AT_ONCE = 2;
/** For this long, what was loaded ahead is not loaded ahead again. */
const FRESH = 10_000;
/** Databases can be large: they are kept longer, and only so many are loaded ahead in a minute. */
const DATABASE_FRESH = 30_000;
const DATABASES_PER_MINUTE = 10;
/** What nobody opened leaves the memory after this long. Opening it gives it the time its view asks for. */
const KEPT = 60_000;
/** After a failure (no network, a server that is down or asks to wait), nothing is loaded ahead for this long. */
const PAUSE = 30_000;

type Warm = (place: string) => Promise<unknown>;

/** The place of the app a path leads to, without what it points at in there; null for anything else. */
const placeOf = (path: string | null | undefined) => (path && isPlacePath(path) ? path.split(/[?#]/)[0]! : null);

/** The place that opens from an element of the page, if any. */
export function targetOf(element: EventTarget | null) {
  const target = (element as Element | null)?.closest?.<HTMLElement>("[data-prefetch], a[href]");
  if (!target) return null;
  if (target.dataset.prefetch) return placeOf(target.dataset.prefetch);
  const link = target as HTMLAnchorElement;
  return link.origin === location.origin && !link.hasAttribute("download") ? placeOf(link.pathname) : null;
}

/** Whether loading ahead is welcome now: not on a metered or very slow connection, nor in a tab nobody sees. */
export function mayPrefetch() {
  const { connection } = navigator as { connection?: { saveData?: boolean; effectiveType?: string } };
  return isOnline() && document.visibilityState === "visible" && !connection?.saveData && !connection?.effectiveType?.endsWith("2g");
}

/** Decides when a place is worth loading (`warm`) from what is pointed at. */
export function createIntent(warm: Warm, allowed: () => boolean = mayPrefetch) {
  let resting: { place: string; timer: ReturnType<typeof setTimeout> } | undefined;
  let waiting: string | undefined;
  let loading = 0;
  const loaded = new Map<string, number>();

  function load(place: string, pressed = false) {
    const now = Date.now();
    for (const [other, at] of loaded) if (now - at >= FRESH) loaded.delete(other);
    if (loaded.has(place) || !allowed()) return;
    if (loading >= AT_ONCE && !pressed) {
      waiting = place;
      return;
    }
    loaded.set(place, now);
    loading++;
    void warm(place)
      .catch(() => {})
      .finally(() => {
        loading--;
        const next = waiting;
        waiting = undefined;
        if (next) load(next);
      });
  }

  /** The pointer or the keyboard is on something that opens this place, or on nothing that opens one. */
  function rest(path: string | null | undefined) {
    const place = placeOf(path);
    if (place && place === resting?.place) return;
    clearTimeout(resting?.timer);
    waiting = undefined;
    resting = place ? { place, timer: setTimeout(() => load(place), REST) } : undefined;
  }

  /** It is being pressed: the click comes in a moment. */
  function press(path: string | null) {
    rest(null);
    const place = placeOf(path);
    if (place) load(place, true);
  }

  return { rest, press };
}
type Intent = ReturnType<typeof createIntent>;

/** Tells `intent` what the person points at, anywhere in the document. */
export function watchPointing(intent: Intent) {
  const listeners = {
    // With a button held, something is being dragged, resized or selected.
    pointerover: (event: PointerEvent) => intent.rest(event.buttons ? null : targetOf(event.target)),
    // Out of the window.
    pointerout: (event: PointerEvent) => event.relatedTarget === null && intent.rest(null),
    // Not a finger, which may be about to scroll: one that stays is like a pointer that rests (it is "over" as it lands).
    pointerdown: (event: PointerEvent) => event.pointerType !== "touch" && intent.press(targetOf(event.target)),
    dragstart: () => intent.rest(null),
    // Also on a button between two links: with Tab held down, none of them is loaded.
    focusin: (event: FocusEvent) => intent.rest(targetOf(event.target)),
  };
  const all = Object.entries(listeners) as [string, EventListener][];
  for (const [type, listener] of all) document.addEventListener(type, listener, { passive: true });
  return () => {
    for (const [type, listener] of all) document.removeEventListener(type, listener);
  };
}

/** Loads places into the query cache. */
export function createWarmer(qc: QueryClient): Warm {
  let pausedUntil = 0;
  let databases: number[] = [];

  async function read<T, K extends QueryKey>(options: FetchQueryOptions<T, Error, T, K>, staleTime = FRESH) {
    const { queryKey } = options;
    const queryFn = options.queryFn as QueryFunction<T, K>;
    const find = () => qc.getQueryCache().find<T>({ queryKey, exact: true });
    // What showed it all along, as a link or a tab does with a page's title, hasn't opened it.
    const showing = new Set(find()?.observers);
    const opened = () => !!find()?.observers.some((observer) => !showing.has(observer));
    let failure: unknown;
    await qc.prefetchQuery({
      ...options,
      staleTime,
      gcTime: KEPT,
      // Only what was opened in the meantime is worth another try.
      retry: (failures, error) => opened() && typeof options.retry === "function" && options.retry(failures, error),
      queryFn: async (context) => {
        failure = undefined;
        try {
          return await readAhead(
            () => !opened(),
            () => queryFn(context),
          );
        } catch (error) {
          failure = error;
          // As if it had not been asked for: opening the place asks again, and reports what is wrong.
          if (!opened()) void find()?.cancel({ revert: true, silent: true });
          throw error;
        }
      },
    });
    if (!failure) return;
    const refused = failure instanceof ApiError && [401, 403, 404].includes(failure.status);
    if (!refused) pausedUntil = Date.now() + PAUSE;
    const query = find();
    if (!query || opened()) return;
    if (!query.getObserversCount() && (refused || query.state.data === undefined)) qc.removeQueries({ queryKey, exact: true });
    else if (refused) query.invalidate();
  }

  async function database(id: string) {
    const now = Date.now();
    const kept = qc.getQueryState(dbKey(id));
    if (kept && !kept.isInvalidated && now - kept.dataUpdatedAt < DATABASE_FRESH) return;
    databases = databases.filter((at) => now - at < 60_000);
    if (databases.length >= DATABASES_PER_MINUTE) return;
    databases.push(now);
    await read(databaseQuery(id), DATABASE_FRESH);
  }

  /** What the view of a page asks for once it has the page. */
  const content = ({ id, kind, pageType, parentId }: Pick<PageDetail, "id" | "kind" | "pageType" | "parentId">) => {
    const account = getSessionUser()?.id;
    return Promise.all([
      preloadSurface(pageType),
      account && hasDocumentBody({ kind, pageType }) && warmDocument(id, account),
      read(backlinksQuery(id)),
      kind === "database" ? database(id) : read(commentsQuery(id)),
      // From a view of its database, a row already has its properties.
      kind === "row" && parentId && !rowFromDatabase(qc, parentId, id) && read(rowQuery(parentId, id)),
      kind === "row" && parentId && !qc.getQueryData(presentationKey(parentId)) && read(presentationQuery(parentId, id)),
    ]);
  };

  /** Which PDF a File page shows, then what is known of it. The PDF itself is only read once the page is opened. */
  async function file(page: PageDetail) {
    const query = pageBodyQuery(page);
    await read(query);
    const body = qc.getQueryData(query.queryKey);
    if (body && isFileBody(body) && body.actions.includes("download")) await read(fileInfoQuery(body.attachmentId));
  }

  async function page(id: string) {
    const key = keys.page(id);
    const open = qc
      .getQueryCache()
      .find({ queryKey: key, exact: true })
      ?.observers.some(({ options }) => isPageView(options.meta));
    if (open || hasPageAccessLoss(id)) return;
    // Its kind is in the lists: no need to wait for the page to know what else it takes.
    const known = qc.getQueryData<PageDetail>(key) ?? knownPage(qc, id);
    const detail = async () => {
      await read(pageQuery(id));
      const answer = qc.getQueryData<PageDetail>(key);
      if (answer) await Promise.all([!known && content(answer), answer.pageType === "file" && file(answer)]);
    };
    await Promise.all([detail(), known && content(known)]);
  }

  const places: Record<string, (id: string) => Promise<unknown> | undefined> = {
    page,
    file: (id) => Promise.all([import("../reader/Reader"), read(fileInfoQuery(id))]),
    tasks: () => read(tasksQuery()),
    pages: () => read(libraryQuery),
    graph: () => read(graphQuery),
    // The home page is a page of its own.
    "": () => {
      const home = qc.getQueryData<string>(["home"]);
      return home ? page(home) : undefined;
    },
  };

  return async (place) => {
    if (Date.now() < pausedUntil) return;
    const [, area = "", id = ""] = place.split("/");
    await Promise.all([preloadPlace(place), places[area]?.(id)]);
  };
}

let current: Intent | undefined;

/** For what is chosen without pointing at it or focusing it: a search result reached with the arrow keys. */
export const restOn = (path: string | null | undefined) => current?.rest(path);

/** Loads places of the app ahead while signed in. */
export function usePrefetch() {
  const qc = useQueryClient();
  useEffect(() => {
    const intent = (current = createIntent(createWarmer(qc)));
    const stop = watchPointing(intent);
    return () => {
      stop();
      intent.rest(null);
      current = undefined;
    };
  }, [qc]);
}

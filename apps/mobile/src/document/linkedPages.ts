import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import type { LinkedItem } from "../database/model";
import { LINK_LOOKUP_MAX, type ItemMark } from "../reuse/links";
import type { PageKind } from "../reuse/sidebar";
import type { Shell } from "../shell/context";
import { askLinkedPages, openAccountDatabaseModel } from "../sync/native";
import { pageAt } from "./places";
import { pageLinkLabel, type PageItems, type PageTitles } from "./read/model";
import type { ServedPages } from "./servedLinks";

/**
 * What the links of a text show, and where they lead. A text holds the ids of the pages and items it links to and nothing
 * else, so each reader's own copy says what they are called: the catalog for pages, the databases kept here for items, with
 * the changes made on this iPad. For an item that is not here the server is asked while there is a connection. It answers
 * for this reader, and what it says stays in memory only.
 */

type AskServer = (ids: readonly string[], signal?: AbortSignal) => Promise<ServedPages>;
type CatalogPages = ReadonlyMap<string, { title: string; kind?: PageKind; parentId?: string | null }>;

/** The catalog, for what the shell doesn't hand it to: the comments beside a page and on it. */
export const CatalogPagesContext = createContext<CatalogPages | undefined>(undefined);

/** What the server said is asked again after this long, once something changes here. */
export const SERVED_FOR = 30_000;

type State = {
  /** Null for a page that is no row kept here. An id that is missing was not looked up yet. */
  held: ReadonlyMap<string, LinkedItem | null>;
  served: ServedPages;
  /** Asked for without an answer. */
  failed: ReadonlySet<string>;
};
const nothing: State = { held: new Map(), served: new Map(), failed: new Set() };

/** Where a link leads; "gone" for a page that isn't there for this reader, "unknown" when nobody could say. */
export type Found = { databaseId?: string } | "gone" | "unknown";

/** What this iPad and the server know of the pages that one text links to. Those asked for while it is drawn are looked up together. */
export class LinkedPageStore {
  private state = nothing;
  private readonly asked = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private pages?: CatalogPages;
  private server?: AskServer;
  private servedAt = -Infinity;
  private reading?: Promise<void>;
  private changed = false;
  private readable = false;
  private request?: AbortController;
  /** Another number each time nothing may be shown: an answer asked for before is not kept. */
  private access = 0;
  private ended = true;

  constructor(
    private readonly identity: AccountIdentity | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Follows what changes on this iPad, until the returned function is called. */
  follow = () => {
    let stop: (() => void) | undefined;
    let ended = false;
    this.ended = false;
    void this.model().then((model) => {
      if (!ended) stop = model?.subscribeColumns(() => this.plan());
    });
    this.plan();
    return () => {
      ended = true;
      this.ended = true;
      stop?.();
      this.request?.abort();
      this.request = undefined;
    };
  };

  /** The catalog, and how to ask the server while there is a connection. */
  update(pages: CatalogPages | undefined, server: AskServer | undefined) {
    const reconnected = server !== this.server && !!server;
    if (server !== this.server) {
      this.request?.abort();
      this.request = undefined;
    }
    this.pages = pages;
    this.server = server;
    if (reconnected) {
      this.servedAt = -Infinity;
      if (this.state.failed.size) this.set({ failed: new Set() });
    }
    this.plan();
  }

  title(id: string, pages = this.pages): ReturnType<PageTitles> {
    const page = pages?.get(id);
    if (page && page.kind !== "row") return page.title;
    if (!pages) return;
    const { held, served, failed } = this.look(id);
    const known = held.get(id) ?? page ?? served.get(id);
    if (known) return known.title;
    if (served.get(id) === null) return null;
    return !held.has(id) || (this.server && this.readable && !failed.has(id)) ? undefined : false;
  }

  item(id: string, pages = this.pages): ItemMark | undefined {
    const page = pages?.get(id);
    if (!pages || (page && page.kind !== "row")) return;
    const { held, served } = this.look(id);
    return (held.get(id) ?? served.get(id))?.item;
  }

  /** Where a link leads: at once when it is known here, else as the server says. */
  find(id: string): Found | Promise<Found> {
    // Before the catalog is read, the page's own view waits for it.
    if (!this.pages) return {};
    const page = this.pages.get(id);
    if (page && page.kind !== "row") return {};
    const held = this.state.held.get(id);
    if (held) return { databaseId: held.databaseId };
    if (page) return page.parentId ? { databaseId: page.parentId } : {};
    return this.ask(id);
  }

  private async ask(id: string): Promise<Found> {
    const items = await this.model()
      .then((model) => model?.readLinkedItems([id]))
      .catch(() => undefined);
    const held = items?.get(id);
    if (held) return { databaseId: held.databaseId };
    if (!items) return "unknown";
    if (this.server) {
      const { access } = this;
      try {
        const served = await this.server([id]);
        if (access === this.access) this.set({ served: new Map([...this.state.served, ...served]) });
        const page = served.get(id);
        return page ? { databaseId: page.databaseId } : "gone";
      } catch {
        // As without a connection.
      }
    }
    const served = this.state.served.get(id);
    return served ? { databaseId: served.databaseId } : "unknown";
  }

  private look(id: string) {
    if (!this.asked.has(id)) {
      this.asked.add(id);
      this.plan();
    }
    return this.state;
  }

  private async model() {
    try {
      return this.identity && (await openAccountDatabaseModel(this.identity));
    } catch {
      return undefined;
    }
  }

  private set(next: Partial<State>) {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }

  /** One reading at a time, and one more after it for what changed meanwhile: a large download changes much at once. */
  private plan() {
    this.changed = true;
    if (this.reading || this.ended || !this.asked.size) return;
    this.reading = Promise.resolve()
      .then(async () => {
        while (this.changed && !this.ended) {
          this.changed = false;
          await this.read();
        }
      })
      .finally(() => {
        this.reading = undefined;
        // A change that came as the last reading ended.
        if (this.changed) this.plan();
      });
  }

  private async read() {
    const ids = [...this.asked];
    const found = await this.model()
      .then((model) => model?.readLinkedItems(ids))
      .catch(() => undefined);
    if (this.ended) return;
    // Nothing may be shown now: what the server said before is no longer known to hold either.
    if (!found) {
      // Nor is an answer that is still on its way.
      this.access++;
      this.request?.abort();
      this.request = undefined;
      if (this.state.served.size) this.set({ served: new Map(), failed: new Set() });
    }
    this.readable = !!found;
    const { held } = this.state;
    if (held.size !== ids.length || ids.some((id) => JSON.stringify(held.get(id)) !== JSON.stringify(found?.get(id) ?? null)))
      this.set({ held: new Map(ids.map((id) => [id, found?.get(id) ?? null])) });
    void this.askServer();
  }

  /** Asks for what is not here: links that nobody was asked about yet, and all of them again once the answers are old. */
  private async askServer() {
    const { server } = this;
    if (!server || !this.readable || this.request || this.ended) return;
    const old = this.now() - this.servedAt >= SERVED_FOR;
    const { held, served, failed } = this.state;
    const ids = [...held].flatMap(([id, item]) => {
      const page = this.pages?.get(id);
      return item || !this.pages || (page && page.kind !== "row") || (!old && (served.has(id) || failed.has(id))) ? [] : [id];
    });
    if (!ids.length) return;
    if (old) this.servedAt = this.now();
    const request = (this.request = new AbortController());
    for (let from = 0; from < ids.length; from += LINK_LOOKUP_MAX) {
      const some = ids.slice(from, from + LINK_LOOKUP_MAX);
      const answer = await server(some, request.signal).catch(() => undefined);
      if (this.request !== request) return;
      const failed = new Set(this.state.failed);
      for (const id of some) if (answer) failed.delete(id); else failed.add(id);
      this.set(answer ? { served: new Map([...this.state.served, ...answer]), failed } : { failed });
    }
    this.request = undefined;
    // Links drawn meanwhile.
    void this.askServer();
  }
}

export type LinkedPages = {
  title: PageTitles;
  /** The key and status of an item, for a link to it. */
  item: PageItems;
  find(pageId: string): Found | Promise<Found>;
};

/** What the links of a page show: a new object whenever that changes, so that what is drawn with it is drawn again. */
export function useLinkedPages(pageId: string, pages: CatalogPages | undefined): LinkedPages {
  const { account, profile } = useAccountPreferences();
  const identity = account?.identity;
  const online = account?.state === "online" && profile?.profile.descriptor.operations.documents?.links === true;
  const store = useMemo(() => new LinkedPageStore(identity), [identity]);
  const server = useMemo<AskServer | undefined>(
    () => (online && identity ? (ids, signal) => askLinkedPages(identity, pageId, ids, signal) : undefined),
    [online, identity, pageId],
  );
  useEffect(() => store.follow(), [store]);
  useEffect(() => store.update(pages, server), [store, pages, server]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  return useMemo(
    () => ({ title: (id) => store.title(id, pages), item: (id) => store.item(id, pages), find: (id) => store.find(id) }),
    // `state` makes the object a new one.
    [store, pages, state],
  );
}

/** What a link to a page in a comment on `pageId` is shown as: the key and title of an item, the title of a page, or that there is none. */
export function useLinkLabels(pageId: string): (id: string) => string {
  const { t } = useAccountPresentation();
  const { title, item } = useLinkedPages(pageId, useContext(CatalogPagesContext));
  return useMemo(() => (id) => pageLinkLabel({ pageId: id, title: "" }, title, t, item), [title, item, t]);
}

/**
 * Opens the page or item a link leads to, or says that there is none. One that isn't there and one this person can't read
 * get the same words. Without a connection, an item that is not here is not said to be missing.
 */
export function useOpenLinked(find: LinkedPages["find"] | undefined, open: Shell["open"] | undefined) {
  const { t } = useAccountPresentation();
  const latest = useRef({ find, t });
  useEffect(() => {
    latest.current = { find, t };
  });
  // Counts what was opened: an answer that comes after something else was opened, or the page left, opens nothing.
  const turn = useRef(0);
  useEffect(() => () => void turn.current++, []);
  return useMemo(() => {
    if (!open) return;
    return (id: string, block?: string) => {
      const mine = ++turn.current;
      const go = (found: Found) => {
        if (mine !== turn.current) return;
        const { t } = latest.current;
        if (found === "gone") Alert.alert(t("page.notFound"), t("page.notFoundHelp"));
        else if (found === "unknown") Alert.alert(t("mobileItem.notHere"), t("mobileItem.notHereHelp"));
        else open(pageAt(id, block, found.databaseId));
      };
      const found = latest.current.find?.(id) ?? {};
      if (found instanceof Promise) void found.then(go);
      else go(found);
    };
  }, [open]);
}

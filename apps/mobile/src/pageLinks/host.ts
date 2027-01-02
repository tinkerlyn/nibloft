import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useAsked } from "../notices/watching/useShown";
import type { SyncEngine } from "../sync/engine";
import type { LinkChange, ShownLinks, ShownPage } from "./replica";
import type { LinkLists } from "./store";

/** What the sections that show a page's links need, from the shell around them. */
export type LinkHost = {
  engine: Pick<SyncEngine, "supportsPageLinks" | "readPageLinks" | "queuePageLink" | "askPageLinks" | "subscribePageLinks" | "search">;
  /** The server's lists of a page, as this account may read them. */
  ask(pageId: string): Promise<LinkLists>;
  /** The person's Home, which nothing links to. */
  home?: string;
  online: boolean;
  send(): void;
  open(page: ShownPage): void;
};
export const LinkHostContext = createContext<LinkHost | undefined>(undefined);

/** How often the title of a new address is asked for again while the server still reads it. */
const titleTries = 2;
const titleAfter = 3000;

export type Links = {
  /** Undefined: not read from this iPad's copy yet, or the page can't be opened here. */
  shown?: ShownLinks;
  /** Why the server's last answer is missing. */
  failed: boolean;
  online: boolean;
  home?: string;
  change(change: LinkChange): Promise<void>;
  open(page: ShownPage): void;
  search: LinkHost["engine"]["search"];
};

/**
 * A page's lists: what this iPad has of them, asked of the server when they are shown, when there is a connection again and
 * when a change made here has arrived. Undefined where this server doesn't offer them.
 */
export function useLinks(pageId: string | undefined): Links | undefined {
  const host = useContext(LinkHostContext);
  const engine = pageId && host?.engine.supportsPageLinks() ? host.engine : undefined;
  const online = !!engine && !!host?.online;
  const [read, setRead] = useState<{ pageId: string; shown?: ShownLinks }>();
  useEffect(() => {
    if (!engine || !pageId) return;
    let live = true;
    let version = 0;
    const refresh = () => {
      const at = ++version;
      const keep = (shown?: ShownLinks) => {
        if (live && at === version) setRead({ pageId, shown });
      };
      void engine.readPageLinks(pageId).then(keep, () => keep());
    };
    const stop = engine.subscribePageLinks(refresh);
    refresh();
    return () => {
      live = false;
      stop();
    };
  }, [engine, pageId]);
  const shown = read?.pageId === pageId ? read?.shown : undefined;
  const server = host?.ask;
  const ask = useCallback(
    () => (engine && pageId && server ? engine.askPageLinks(pageId, server) : Promise.resolve()),
    [engine, pageId, server],
  );
  const error = useAsked(ask, { online, waiting: !!shown?.waiting, open: false });
  // The server reads the title of a new address after it took the link.
  const untitled = !!shown?.web.some(({ title }) => title === null);
  const tries = useRef({ pageId, count: 0 });
  useEffect(() => {
    if (tries.current.pageId !== pageId) tries.current = { pageId, count: 0 };
    if (!online || !untitled || shown?.waiting || tries.current.count >= titleTries) return;
    const timer = setTimeout(() => {
      tries.current.count++;
      void ask().catch(() => undefined);
    }, titleAfter);
    return () => clearTimeout(timer);
  }, [pageId, online, untitled, shown?.waiting, shown?.readAt, ask]);
  if (!engine || !host) return;
  return {
    shown,
    failed: error !== undefined,
    online,
    home: host.home,
    change: async (change) => {
      await engine.queuePageLink(change);
      host.send();
    },
    open: host.open,
    search: engine.search,
  };
}

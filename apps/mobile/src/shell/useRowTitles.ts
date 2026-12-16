import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { AccountIdentity } from "../connection/types";
import type { RowTitle } from "../database/model/view";
import { pageTitle, type Target, type Translate } from "../sidebar/model";
import { openAccountDatabaseModel } from "../sync/native";
import type { PageFrame } from "../sync/types";
import { shownTab, type Tab, type WindowTabs } from "../tabs/model";
import { databaseRowParent } from "./state";

const historyMenuLimit = 20;

export function historyEntries(tab: Tab, direction: "back" | "forward") {
  const { current, entries } = tab;
  const start = direction === "back" ? Math.max(0, current - historyMenuLimit) : current + 1;
  const end = direction === "back" ? current : start + historyMenuLimit;
  const items = entries.slice(start, end).map(({ target }, index) => ({ id: "history:" + (start + index), target }));
  return direction === "back" ? items.reverse() : items;
}

function rowKey(target: Target, pages: ReadonlyMap<string, PageFrame>) {
  if (target.type !== "page") return;
  const database = databaseRowParent(target, pages.get(target.id));
  if (database) return JSON.stringify([database, target.id, !pages.has(database)]);
}

class RowTitles {
  private readonly rows = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();
  private titles = new Map<string, RowTitle>();

  constructor(private readonly identity: AccountIdentity) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.titles;

  private publish(titles: Map<string, RowTitle>) {
    this.titles = titles;
    for (const listener of this.listeners) listener();
  }

  watch(keys: Set<string>) {
    const titles = new Map(this.titles);
    for (const [key, stop] of this.rows) {
      if (keys.has(key)) continue;
      stop();
      this.rows.delete(key);
      titles.delete(key);
    }
    if (titles.size !== this.titles.size) this.publish(titles);
    const added = [...keys].filter((key) => !this.rows.has(key));
    if (!added.length) return;
    const model = openAccountDatabaseModel(this.identity);
    for (const key of added) {
      let cancel: (() => void) | undefined;
      const stop = () => cancel?.();
      this.rows.set(key, stop);
      const receive = (title: RowTitle) => {
        if (this.rows.get(key) !== stop || (this.titles.has(key) && this.titles.get(key) === title)) return;
        this.publish(new Map(this.titles).set(key, title));
      };
      void model
        .then((opened) => {
          if (this.rows.get(key) !== stop) return;
          const [databaseId, rowId, scoped] = JSON.parse(key) as [string, string, boolean];
          cancel = opened.observeRowTitle(databaseId, rowId, receive, scoped);
        })
        .catch(() => receive(undefined));
    }
  }
}

export function useRowTitles(identity: AccountIdentity, navigation: WindowTabs, pages: ReadonlyMap<string, PageFrame>, t: Translate) {
  const store = useMemo(() => new RowTitles(identity), [identity]);
  const scope = useMemo(() => {
    const targets = [navigation.main, navigation.side].flatMap((pane) => pane?.tabs.map((tab) => tab.entries[tab.current]!.target) ?? []);
    const tab = shownTab(navigation[navigation.focused] ?? navigation.main);
    targets.push(...[...historyEntries(tab, "back"), ...historyEntries(tab, "forward")].map(({ target }) => target));
    return new Set(targets.map((target) => rowKey(target, pages)).filter((key) => key !== undefined));
  }, [navigation, pages]);
  useEffect(() => {
    store.watch(scope);
  }, [scope, store]);
  useEffect(() => () => store.watch(new Set()), [store]);
  const titles = useSyncExternalStore(store.subscribe, store.snapshot);

  return (target: Extract<Target, { type: "page" }>) => {
    const databaseId = databaseRowParent(target, pages.get(target.id));
    if (!databaseId) return;
    const key = rowKey(target, pages)!;
    if (!titles.has(key)) return t("common.loading");
    const title = titles.get(key);
    if (title === null) {
      const parent = pages.get(databaseId);
      if (parent) return pageTitle(parent, t);
    }
    return typeof title === "string" ? title.trim() || t("common.untitled") : t("mobileSidebar.accessLost");
  };
}

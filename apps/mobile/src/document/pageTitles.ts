import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useAccountPreferences } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { openAccountDatabaseModel } from "../sync/native";
import type { PageTitles } from "./read/model";

/**
 * Titles of database rows, which are not in the catalog but in the databases this iPad keeps. The rows that a page asks
 * for while it is drawn are read together, and again when a database or the account's access changes.
 */
export class RowTitles {
  private titles: ReadonlyMap<string, string | null> = new Map();
  private readonly asked = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private planned = false;
  private revision = 0;

  constructor(private readonly identity: AccountIdentity | undefined) {}

  snapshot = () => this.titles;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  title(id: string): string | null | undefined {
    if (!this.asked.has(id)) {
      this.asked.add(id);
      this.plan();
    }
    return this.titles.get(id);
  }

  /** Reads the titles again after changes, until the returned function is called. */
  follow = () => {
    let stop: (() => void) | undefined;
    let ended = false;
    void this.model().then((model) => {
      if (!ended) stop = model?.subscribeRelationChoices(() => this.asked.size && this.plan());
    });
    return () => {
      ended = true;
      stop?.();
    };
  };

  private async model() {
    try {
      return this.identity && (await openAccountDatabaseModel(this.identity));
    } catch {
      return undefined;
    }
  }

  private plan() {
    if (this.planned) return;
    this.planned = true;
    queueMicrotask(() => {
      this.planned = false;
      void this.read(++this.revision);
    });
  }

  private async read(revision: number) {
    const ids = [...this.asked];
    const found = await this.model()
      .then((model) => model?.readRowTitles(ids))
      .catch(() => undefined);
    if (revision !== this.revision) return;
    const titles = new Map(ids.map((id) => [id, found?.get(id) ?? null]));
    if (titles.size === this.titles.size && ids.every((id) => this.titles.get(id) === titles.get(id))) return;
    this.titles = titles;
    for (const listener of this.listeners) listener();
  }
}

/** The titles links are shown with: the catalog's, else those of the rows in the databases on this iPad. */
export function usePageTitles(pages: ReadonlyMap<string, { title: string }> | undefined): PageTitles {
  const identity = useAccountPreferences().account?.identity;
  const rows = useMemo(() => new RowTitles(identity), [identity]);
  useEffect(() => rows.follow(), [rows]);
  const titles = useSyncExternalStore(rows.subscribe, rows.snapshot);
  // `titles` is a dependency, so that what is drawn with the function is drawn again when they change.
  return useCallback((id) => (pages ? (pages.get(id)?.title ?? titles.get(id) ?? rows.title(id)) : undefined), [pages, rows, titles]);
}

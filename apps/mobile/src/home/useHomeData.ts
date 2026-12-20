import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AccountIdentity } from "../connection/types";
import { useDatabase } from "../database/useDatabase";
import type { DatabaseSelection, ViewWindow } from "../database/model";
import { useDownloadQueue } from "../downloads/context";
import { usePageReader } from "../downloads/ReaderActions";
import { readReferenceDocument } from "../library/document";
import { DEFAULT_HOME_BLOCKS, homeBlocks, type HomeBlock } from "./model";
import type { SyncEngine } from "../sync";
import type { TasksSnapshot } from "../tasks/model";

/** Read Home and its link-card images from the same account and page. */
export function useHomeDocument(pageId: string | undefined, issuer?: string) {
  const reader = usePageReader(pageId);
  const { queue, readiness } = reader;
  const [loaded, setLoaded] = useState<{
    queue: typeof queue;
    pageId: string;
    issuer?: string;
    version: string;
    shown: string;
    blocks: readonly HomeBlock[];
  }>();
  useEffect(() => {
    if (!queue || !pageId) return;
    let current = true;
    void queue
      .readDocument(pageId)
      .then((snapshot) => {
        if (!current) return;
        if (!snapshot) return setLoaded(undefined);
        setLoaded((previous) =>
          previous?.queue === queue && previous.pageId === pageId && previous.issuer === issuer && previous.shown === snapshot.shown
            ? previous
            : { queue, pageId, issuer, version: snapshot.version, shown: snapshot.shown, blocks: homeBlocks(readReferenceDocument(snapshot.body), issuer) },
        );
      })
      .catch(() => {
        if (current) setLoaded(undefined);
      });
    return () => {
      current = false;
    };
  }, [queue, pageId, readiness, issuer]);
  const document = loaded && loaded.queue === queue && loaded.pageId === pageId && loaded.issuer === issuer ? loaded : undefined;
  const blocks = document?.blocks ?? DEFAULT_HOME_BLOCKS;
  return { reader, blocks, version: document?.version };
}

/** Open to-dos from the device's task list, refreshed as it changes. */
export function useHomeTasks(engine: SyncEngine | undefined, available: boolean) {
  const [snapshot, setSnapshot] = useState<{ engine: SyncEngine; value: TasksSnapshot }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!engine || !available) return;
    let current = true;
    let version = 0;
    const refresh = () => {
      const visit = ++version;
      void engine.readTasks().then(
        (value) => {
          if (!current || visit !== version) return;
          setSnapshot({ engine, value });
          setFailed(false);
        },
        () => {
          if (current && visit === version) setFailed(true);
        },
      );
    };
    const unsubscribe = engine.subscribeTasks(refresh);
    refresh();
    return () => {
      current = false;
      unsubscribe();
    };
  }, [engine, available]);
  return { snapshot: snapshot?.engine === engine ? snapshot?.value : undefined, failed };
}

const emptySubscribe = () => () => {};

/** The first rows of one database view from the local replica. The mounted widget refreshes the projection. */
export function useDatabaseWindow(identity: AccountIdentity, databaseId: string, viewId: string | null, limit: number) {
  const selection = useMemo<DatabaseSelection>(() => ({ databaseId }), [databaseId]);
  const { model, failed } = useDatabase(identity, selection);
  const queue = useDownloadQueue();
  const title = useSyncExternalStore(queue?.subscribe ?? emptySubscribe, () => {
    const page = queue?.getSnapshot().catalog.get(databaseId);
    return page?.kind === "database" ? page.title : undefined;
  });
  const [state, setState] = useState<{ key: object; window: ViewWindow | undefined; failed: boolean }>();
  const key = useMemo(() => ({ model, selection, viewId, limit }), [model, selection, viewId, limit]);
  useEffect(() => {
    if (!model) return;
    const view = model.openView(selection, { viewId: viewId ?? undefined, fallbackToFirst: true });
    let current = true;
    let revision = 0;
    const read = () => {
      const reading = ++revision;
      void view.read(0, limit).then(
        (window) => {
          if (current && revision === reading) setState({ key, window, failed: false });
        },
        () => {
          if (current && revision === reading) setState({ key, window: undefined, failed: true });
        },
      );
    };
    const unsubscribe = view.subscribe((change) => {
      if (change.unavailable) setState(undefined);
      read();
    });
    read();
    return () => {
      current = false;
      unsubscribe();
      view.close();
    };
  }, [model, selection, viewId, limit, key]);
  const shown = state?.key === key ? state : undefined;
  return {
    model,
    selection,
    title,
    window: shown?.window,
    loading: !shown && !failed,
    failed: failed || !!shown?.failed,
  };
}

import { useEffect, useMemo, useState } from "react";
import type { AccountIdentity } from "../connection/types";
import { useDatabase } from "../database/useDatabase";
import type { DatabaseSelection, ViewWindow } from "../database/model";
import { useDownloadQueue, usePageReadiness } from "../downloads/context";
import { readReferenceDocument } from "../library/document";
import type { ProseMirrorNode } from "../reuse/discovery";
import type { SyncEngine } from "../sync";
import type { TasksSnapshot } from "../tasks/model";

/** The Home page's downloaded body, read again whenever its download changes; undefined until it is on the device. */
export function useHomeDocument(pageId: string | undefined) {
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(pageId ?? "");
  const [loaded, setLoaded] = useState<{ pageId: string; doc: ProseMirrorNode | undefined }>();
  useEffect(() => {
    // Opening Home counts as opening its page, so automatic downloads keep its body on the device.
    if (pageId) void queue?.recordOpen(pageId).catch(() => undefined);
  }, [queue, pageId]);
  useEffect(() => {
    if (!queue || !pageId) return;
    let current = true;
    void queue
      .readDocument(pageId)
      .then((snapshot) => {
        if (current) setLoaded({ pageId, doc: snapshot ? readReferenceDocument(snapshot.body) : undefined });
      })
      .catch(() => {
        if (current) setLoaded({ pageId, doc: undefined });
      });
    return () => {
      current = false;
    };
  }, [queue, pageId, readiness]);
  return loaded && loaded.pageId === pageId ? loaded.doc : undefined;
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

/** The first rows of one database view from the device's database replica, refreshed from the server when online. */
export function useDatabaseWindow(identity: AccountIdentity, databaseId: string, viewId: string | null, online: boolean, limit: number) {
  const selection = useMemo<DatabaseSelection>(() => ({ databaseId }), [databaseId]);
  const { model, failed, refreshing } = useDatabase(identity, selection, online);
  const [state, setState] = useState<{ key: string; window: ViewWindow | undefined; failed: boolean }>();
  const key = `${databaseId}:${viewId ?? ""}:${limit}`;
  useEffect(() => {
    if (!model) return;
    const view = model.openView(selection, { viewId: viewId ?? undefined, fallbackToFirst: true });
    let current = true;
    const read = () =>
      void view.read(0, limit).then(
        (window) => {
          if (current) setState({ key, window, failed: false });
        },
        () => {
          if (current) setState({ key, window: undefined, failed: true });
        },
      );
    const unsubscribe = view.subscribe(read);
    read();
    return () => {
      current = false;
      unsubscribe();
      view.close();
    };
  }, [model, selection, viewId, limit, key, refreshing]);
  const shown = state?.key === key ? state : undefined;
  return {
    model,
    selection,
    window: shown?.window,
    loading: !shown || refreshing,
    failed: failed || !!shown?.failed,
  };
}

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AccountIdentity } from "../connection/types";
import { openAccountDatabaseModel } from "../sync/native";
import type { DatabaseModel, DatabaseSelection, ViewOptions, ViewWindow } from "./model";
import { emptyWindow, Viewport } from "./table/window";

export function useDatabase(identity: AccountIdentity, selection: DatabaseSelection, online: boolean) {
  const [model, setModel] = useState<DatabaseModel>();
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(online);
  useEffect(() => {
    let current = true;
    let release: (() => void) | undefined;
    void openAccountDatabaseModel(identity)
      .then(async (model) => {
        if (!current) return;
        release = await model.retainForViewing(selection);
        if (!current) release();
        if (current) {
          setFailed(false);
          setModel(model);
        }
      })
      .catch(() => {
        if (current) {
          setFailed(true);
          setRefreshing(false);
        }
      });
    return () => {
      current = false;
      release?.();
    };
  }, [identity, selection]);

  useEffect(() => {
    if (!online || !model) return;
    let current = true;
    void model.refreshForViewing(selection).then(
      () => {
        if (current) {
          setFailed(false);
          setRefreshing(false);
        }
      },
      () => {
        if (current) {
          setFailed(true);
          setRefreshing(false);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [model, online, selection]);

  return { model, failed, refreshing: online && refreshing };
}

const emptySubscribe = () => () => undefined;
const emptySnapshot = () => emptyWindow;

export function useViewport(model: DatabaseModel | undefined, selection: DatabaseSelection, options: ViewOptions) {
  const [viewport, setViewport] = useState<Viewport>();
  const current = useRef<{ model: DatabaseModel; selection: DatabaseSelection; viewport: Viewport } | undefined>(undefined);
  const viewRef = useRef<ReturnType<DatabaseModel["openView"]> | undefined>(undefined);
  const { viewId, weekStartsOn, folded } = options;
  // Keep the store and its last authorized window while a different saved view opens.
  useEffect(() => {
    if (!model) return;
    const view = model.openView(selection, { viewId, weekStartsOn, fallbackToFirst: true });
    viewRef.current = view;
    const previous = current.current;
    if (previous?.model === model && previous.selection === selection) previous.viewport.replace(view);
    else {
      previous?.viewport.close();
      const next = new Viewport(view);
      current.current = { model, selection, viewport: next };
      setViewport(next);
    }
    return () => {
      view.close();
    };
  }, [model, selection, viewId, weekStartsOn]);
  useEffect(() => {
    if (folded) viewRef.current?.setFolded(folded);
  }, [folded, model, selection, viewId, weekStartsOn]);
  useEffect(
    () => () => {
      current.current?.viewport.close();
      current.current = undefined;
    },
    [],
  );
  const snapshot = useSyncExternalStore(viewport?.subscribe ?? emptySubscribe, viewport?.getSnapshot ?? emptySnapshot);
  const editorOptions = useCallback(() => viewRef.current?.editorOptions() ?? Promise.resolve(undefined), []);
  return { viewport, snapshot, editorOptions };
}

export function useDatabaseRow(model: DatabaseModel | undefined, selection: DatabaseSelection, rowId: string, weekStartsOn: 0 | 1) {
  const [value, setValue] = useState<{ key: object; window?: ViewWindow; failed?: boolean }>();
  const key = useMemo(() => ({ model, selection, rowId, weekStartsOn }), [model, selection, rowId, weekStartsOn]);
  useEffect(() => {
    if (!model) return;
    const view = model.openView(selection, { weekStartsOn });
    let current = true;
    let revision = 0;
    function load() {
      const reading = ++revision;
      void view.readRowWindow(rowId).then(
        (window) => {
          if (current && revision === reading) setValue({ key, window });
        },
        () => {
          if (current && revision === reading) setValue((previous) => (previous?.key === key && previous.window ? previous : { key, failed: true }));
        },
      );
    }
    const stop = view.subscribe((change) => {
      if (change.unavailable) setValue(undefined);
      if (!change.rows || change.rows.includes(rowId)) load();
    });
    load();
    return () => {
      current = false;
      stop();
      view.close();
    };
  }, [key, model, selection, rowId, weekStartsOn]);
  return value?.key === key ? value : undefined;
}

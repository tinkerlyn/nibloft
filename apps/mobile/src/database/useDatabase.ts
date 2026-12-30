import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AccountIdentity } from "../connection/types";
import { openAccountDatabaseModel } from "../sync/native";
import type { DatabaseModel, DatabaseSelection, ViewOptions, ViewWindow } from "./model";
import { emptyWindow, Viewport } from "./table/window";

/** Register local interest only. The account loop owns effective pin and receipt refreshes. */
export function useDatabase(identity: AccountIdentity, selection: DatabaseSelection) {
  const key = useMemo(() => ({ identity, selection }), [identity, selection]);
  const [opened, setOpened] = useState<{ key: object; model?: DatabaseModel; failed?: boolean }>();
  useEffect(() => {
    let current = true;
    let release: (() => void) | undefined;
    void openAccountDatabaseModel(identity)
      .then(async (model) => {
        if (!current) return;
        release = await model.retainForViewing(selection);
        if (!current) release();
        else setOpened({ key, model });
      })
      .catch(() => {
        if (current) setOpened({ key, failed: true });
      });
    return () => {
      current = false;
      release?.();
    };
  }, [identity, selection, key]);
  const active = opened?.key === key ? opened : undefined;
  return { model: active?.model, failed: !!active?.failed };
}

const emptySubscribe = () => () => undefined;
const emptySnapshot = () => emptyWindow;

export function useViewport(model: DatabaseModel | undefined, selection: DatabaseSelection, options: ViewOptions) {
  const [opened, setOpened] = useState<{ model: DatabaseModel; selection: DatabaseSelection; viewport: Viewport }>();
  const viewport = opened && opened.model === model && opened.selection === selection ? opened.viewport : undefined;
  const current = useRef<{ model: DatabaseModel; selection: DatabaseSelection; viewport: Viewport } | undefined>(undefined);
  const viewRef = useRef<ReturnType<DatabaseModel["openView"]> | undefined>(undefined);
  const { viewId, weekStartsOn, folded, section } = options;
  // Keep the store and its last authorized window while a different saved view opens.
  useEffect(() => {
    if (!model) return;
    const view = model.openView(selection, { viewId, weekStartsOn, section, fallbackToFirst: !section });
    viewRef.current = view;
    const previous = current.current;
    if (previous?.model === model && previous.selection === selection) previous.viewport.replace(view);
    else {
      previous?.viewport.close();
      const next = new Viewport(view);
      current.current = { model, selection, viewport: next };
      setOpened(current.current);
    }
    return () => {
      view.close();
    };
  }, [model, selection, viewId, weekStartsOn, section]);
  useEffect(() => {
    if (folded) viewRef.current?.setFolded(folded);
  }, [folded, model, selection, viewId, weekStartsOn, section]);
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
    // A cached source can supply full editing and optimistic creates. Observing
    // it must never register a missing parent for a row-only visit.
    const release = selection.rowId ? undefined : model.protectViewing(selection);
    const view = model.openView(selection, { weekStartsOn, rowPageId: rowId });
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
      if (!change.rows?.length || change.rows.includes(rowId)) load();
    });
    load();
    return () => {
      current = false;
      stop();
      view.close();
      release?.();
    };
  }, [key, model, selection, rowId, weekStartsOn]);
  return value?.key === key ? value : undefined;
}

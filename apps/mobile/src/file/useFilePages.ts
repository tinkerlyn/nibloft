import { useEffect, useLayoutEffect, useRef } from "react";
import { Alert } from "react-native";
import { connectionKeychain } from "../../modules/connection-keychain";
import { ConnectionError } from "../connection/errors";
import type { Translate } from "../sidebar/model";
import { nativePageId } from "../sync/native";
import type { SyncEngine } from "../sync";
import type { PaneId } from "../tabs/model";
import { fileFailure, type Destination, type PendingFile } from "./create";

export function useFilePages(
  engine: SyncEngine | undefined,
  pending: readonly PendingFile[] | undefined,
  offline: boolean,
  t: Translate,
  pane: PaneId,
  expand: (id: string) => void,
  open: (target: { id: string; pane: PaneId }) => void,
  local: boolean,
) {
  const opening = useRef(new Map<string, PaneId>());
  const shown = useRef(new Set<string>());
  const active = useRef<SyncEngine>(undefined);
  useLayoutEffect(() => {
    active.current = engine;
    return () => {
      active.current = undefined;
      opening.current.clear();
      shown.current.clear();
    };
  }, [engine]);
  useEffect(
    () =>
      engine?.filePages.subscribe((key, id) => {
        const target = opening.current.get(key);
        opening.current.delete(key);
        if (target && key !== id) open({ id, pane: target });
      }),
    [engine, open],
  );

  function send() {
    if (!offline && engine)
      void Promise.resolve(engine.drain())
        .then(() => engine.sync())
        .catch(() => Alert.alert(t("mobileSidebar.editFailed")));
  }

  async function show(item: PendingFile) {
    const current = await engine?.filePages.visible(item.id);
    if (!current || active.current !== engine) return;
    const { id, failure } = current;
    const title = t("pageType.file");
    if (!failure && current.pageId) return open({ id: current.pageId, pane });
    if (!failure || !engine) {
      opening.current.set(id, pane);
      send();
      Alert.alert(title, t(offline ? "offline.pending" : "sync.pending", { count: 1 }));
      return;
    }
    function review(action: "discard" | "retry") {
      if (active.current !== engine) return;
      shown.current.delete(id);
      if (action === "discard") opening.current.delete(id);
      else opening.current.set(id, pane);
      void engine?.filePages
        .review(id, action)
        .then(() => {
          if (action === "retry") send();
        })
        .catch(() => Alert.alert(t("mobileSidebar.editFailed")));
    }
    Alert.alert(title, t(failure.message, failure.limit ? { limit: failure.limit } : undefined), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("mobileSidebar.discard"), style: "destructive", onPress: () => review("discard") },
      ...(failure.retry ? [{ text: t("surfaceSync.retry"), onPress: () => review("retry") }] : []),
    ]);
  }

  useEffect(() => {
    for (const item of pending ?? []) {
      if (item.failure && opening.current.has(item.id) && !shown.current.has(item.id)) {
        shown.current.add(item.id);
        void show(item).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
      }
    }
  }, [pending]);

  async function pick(destination: Destination) {
    if (!engine) return;
    try {
      const pageId = local ? nativePageId() : undefined;
      const id = await engine.filePages.pick(destination, async (path) => {
        const picked = await connectionKeychain.pickPagePDF(path);
        if (picked && "error" in picked) {
          if (picked.error === "pdf_disk_full") throw new ConnectionError("storage", { serverCode: picked.error });
          throw new ConnectionError(picked.error);
        }
        return picked;
      }, pageId);
      if (!id || active.current !== engine || !(await engine.filePages.visible(id)) || active.current !== engine) return;
      opening.current.set(id, pane);
      expand("space:" + destination.workspaceId);
      const parent = destination.databaseId ?? destination.parentId;
      if (parent) expand("page:" + parent);
      if (pageId) open({ id: pageId, pane });
      send();
    } catch (error) {
      if (active.current !== engine) return;
      if (error instanceof ConnectionError && error.code === "cancelled") return;
      const message = error instanceof ConnectionError && error.code === "invalid_request" ? "typedCreate.invalidPdf" : fileFailure(error)?.message;
      Alert.alert(t(message ?? "mobileImport.pickFailed"));
    }
  }

  return { pick, show: (item: PendingFile) => void show(item).catch(() => Alert.alert(t("mobileSidebar.editFailed"))) };
}

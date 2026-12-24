import { useEffect, useLayoutEffect, useRef } from "react";
import { Alert } from "react-native";
import { connectionKeychain } from "../../modules/connection-keychain";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { ConnectionError } from "../connection/errors";
import { connection } from "../connection/runtime";
import { checkStorageRetry, readMemberStorage, storageRetryFailure } from "../policy/member-storage";
import { formatStorage } from "../policy/storage-figures";
import { storageLimitKey } from "../policy/storage-limit";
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
  const { account } = useAccountPreferences();
  const { locale } = useAccountPresentation();
  const opening = useRef(new Map<string, PaneId>());
  const shown = useRef(new Set<string>());
  const reading = useRef(new Set<string>());
  const checking = useRef(new Set<string>());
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

  /** What the person can add now, read afresh. Undefined where it doesn't apply, isn't known or has no limit. */
  async function storageLeft({ workspaceId }: Destination) {
    const storage = account && (await readMemberStorage(connection, account.identity, workspaceId));
    if (storage && storage.availableBytes !== null) return [t("policy.storage.available"), formatStorage(storage.availableBytes, locale)].join(" · ");
  }

  /** Asks the server about the space once more before a file it had no storage for is sent again. */
  async function recheckStorage({ id, destination }: PendingFile) {
    if (checking.current.has(id)) return false;
    checking.current.add(id);
    try {
      const catalog = await engine?.readSpaceCatalog();
      const listed = catalog?.spaces.some((space) => space.id === destination.workspaceId);
      if (account) await checkStorageRetry(connection, account.identity, listed ? destination.workspaceId : undefined);
      // Access or the file itself can have changed during that read.
      return active.current === engine && !!(await engine?.filePages.visible(id)) && active.current === engine;
    } finally {
      checking.current.delete(id);
    }
  }

  async function show(item: PendingFile) {
    if (reading.current.has(item.id)) return;
    let current = await engine?.filePages.visible(item.id);
    if (!current || active.current !== engine) return;
    let left: string | undefined;
    if (current.failure?.message === "policy.storageLimit") {
      reading.current.add(item.id);
      try {
        left = await storageLeft(current.destination);
        // Access or the file itself can have changed during that read.
        current = await engine?.filePages.visible(item.id);
      } finally {
        reading.current.delete(item.id);
      }
      if (!current || active.current !== engine) return;
    }
    const { id, failure } = current;
    const refused = current;
    const title = t("pageType.file");
    if (!failure && current.pageId) return open({ id: current.pageId, pane });
    if (!failure || !engine) {
      opening.current.set(id, pane);
      send();
      Alert.alert(title, t(offline ? "offline.pending" : "sync.pending", { count: 1 }));
      return;
    }
    const storageLimited = failure.message === "policy.storageLimit";
    async function review(action: "discard" | "retry") {
      if (active.current !== engine) return;
      if (action === "retry" && storageLimited) {
        try {
          if (!(await recheckStorage(refused))) return;
        } catch (error) {
          if (active.current !== engine) return;
          // A sync locks the file if the person can no longer add pages there.
          if (error instanceof ConnectionError && error.code === "forbidden") send();
          return Alert.alert(t(storageRetryFailure(error)));
        }
      }
      shown.current.delete(id);
      if (action === "discard") opening.current.delete(id);
      else opening.current.set(id, pane);
      await engine?.filePages.review(id, action);
      if (action === "retry") send();
    }
    const decide = (action: "discard" | "retry") => void review(action).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
    const message = storageLimited
      ? [t(storageLimitKey(failure.reason)), ...(left ? [left] : [])].join("\n\n")
      : t(failure.message, failure.limit ? { limit: failure.limit } : undefined);
    Alert.alert(title, message, [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("mobileSidebar.discard"), style: "destructive", onPress: () => decide("discard") },
      ...(failure.retry ? [{ text: t("surfaceSync.retry"), onPress: () => decide("retry") }] : []),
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

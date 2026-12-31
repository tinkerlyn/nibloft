import { useCallback, useEffect, useRef, useState } from "react";
import { nibloftCore } from "../../../modules/nibloft-core";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { useDownloadQueue, usePageReadiness } from "../../downloads/context";
import { outOfRoom } from "../../downloads/messages";
import type { FileCellRuntime } from "./native";

/**
 * Opens a file of an item with the system's viewer: the copy that was downloaded with the item or its database, or the one kept
 * here until it is sent. One that isn't here yet is downloaded, and opens then, unless something else was opened meanwhile.
 */
export function useFilePreview({
  identity,
  databaseId,
  rowId,
  runtime,
  online,
  allowed,
  say,
}: {
  identity?: AccountIdentity;
  databaseId?: string;
  rowId?: string;
  runtime: FileCellRuntime | undefined;
  online: boolean;
  /** Asked just before the file is shown. */
  allowed?: () => boolean;
  say: (notice?: string) => void;
}) {
  const { t } = useAccountPresentation();
  const downloads = useDownloadQueue();
  const readiness = usePageReadiness(rowId ?? "");
  const noRoom = outOfRoom(readiness);
  const [wanted, setWanted] = useState<{ id: string; name: string }>();
  // Where the item itself isn't open, nothing else asks for its files.
  const [fetching, setFetching] = useState(false);
  const live = useRef(true);
  const permitted = useRef(allowed);
  useEffect(() => {
    permitted.current = allowed;
  });
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => (fetching && rowId ? downloads?.viewPage(rowId) : undefined), [fetching, downloads, rowId]);
  const show = useCallback(
    async (id: string, name: string) => {
      if (!identity || !rowId) return false;
      const path =
        (await downloads?.readAsset(rowId, id)) ??
        (databaseId ? ((await downloads?.readAsset(databaseId, id)) ?? (await runtime?.uploads.localFile(databaseId, rowId, id))) : undefined);
      if (!path || !live.current || permitted.current?.() === false) return false;
      await nibloftCore.previewDatabaseFile(path, name, accountKey(identity));
      return true;
    },
    [downloads, runtime, databaseId, rowId, identity],
  );
  useEffect(() => {
    if (!wanted) return;
    let current = true;
    void show(wanted.id, wanted.name).then(
      (shown) => {
        if (!current || !shown) return;
        setWanted(undefined);
        say(undefined);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [wanted, readiness, show, say]);
  useEffect(() => {
    if (wanted) say(noRoom ? t(noRoom) : t("mobilePageFiles.opensLater", { name: wanted.name }));
  }, [wanted, noRoom, say, t]);
  return async (id: string, name: string) => {
    say(undefined);
    setWanted(undefined);
    try {
      if (await show(id, name)) return;
      if (online && rowId) await downloads?.recordOpen(rowId);
    } catch {
      // Said below: it isn't here.
    }
    if (!live.current) return;
    if (online && downloads) {
      setFetching(true);
      setWanted({ id, name });
    } else say(t(online ? "mobileSidebar.notDownloaded" : "offline.unavailable"));
  };
}

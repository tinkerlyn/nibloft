import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { instanceSettingsSaved } from "./api";
import { capabilitiesKey } from "./capabilities";
import { keys } from "./queries";
import { readerKeys } from "./reader";
import { dispatchPluginLive } from "../plugins/registry";

type LiveEvent =
  | { type: "pages"; workspaceId: string }
  | { type: "access" }
  | { type: "page"; pageId: string }
  | { type: "annotations"; attachmentId: string }
  | { type: "plugin"; pluginId: string; data: unknown };

/**
 * Listens to the server for changes made by others (a page added to a shared space, a new share…) and refetches
 * what they change, so the sidebar is up to date without reloading.
 */
export function useLiveEvents(signedIn: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!signedIn || typeof EventSource === "undefined") return;
    const refreshCapabilities = () => void qc.invalidateQueries({ queryKey: capabilitiesKey });
    window.addEventListener(instanceSettingsSaved, refreshCapabilities);
    const source = new EventSource("/api/events");
    const refreshTree = (workspaceId?: string) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: workspaceId ? keys.pages(workspaceId) : ["pages"] }),
        qc.invalidateQueries({ queryKey: keys.shared }),
        qc.invalidateQueries({ queryKey: keys.favorites }),
        qc.invalidateQueries({ queryKey: ["trash"] }),
        qc.invalidateQueries({ queryKey: ["library"] }),
        qc.invalidateQueries({ queryKey: ["graph"] }),
      ]);
    let opened = false;
    source.onopen = () => {
      // After a lost connection, catch up on what was missed meanwhile.
      if (opened)
        void Promise.all([
          qc.invalidateQueries({ queryKey: capabilitiesKey }),
          refreshTree(),
          qc.invalidateQueries({ queryKey: keys.workspaces }),
          qc.invalidateQueries({ queryKey: ["annotations"] }),
        ]);
      opened = true;
    };
    source.onmessage = (e) => {
      const event = JSON.parse(e.data) as LiveEvent;
      if (event.type === "plugin") dispatchPluginLive(event.pluginId, event.data);
      else if (event.type === "pages") void refreshTree(event.workspaceId);
      // Locked or unlocked elsewhere: the page (or database) shows read-only, or editable again, at once.
      else if (event.type === "page")
        void Promise.all([qc.invalidateQueries({ queryKey: keys.page(event.pageId) }), qc.invalidateQueries({ queryKey: ["database", event.pageId] })]);
      // Annotations of a file changed: a reader showing it asks for what changed since its cursor (reader/annotations.ts).
      else if (event.type === "annotations")
        void Promise.all([
          qc.invalidateQueries({ queryKey: readerKeys.annotations(event.attachmentId) }),
          qc.invalidateQueries({ queryKey: readerKeys.references(event.attachmentId) }),
        ]);
      else
        void Promise.all([
          qc.invalidateQueries({ queryKey: keys.workspaces }),
          qc.invalidateQueries({ queryKey: ["page"] }),
          qc.invalidateQueries({ queryKey: ["file-info"] }),
          refreshTree(),
        ]);
    };
    return () => {
      source.close();
      window.removeEventListener(instanceSettingsSaved, refreshCapabilities);
    };
  }, [signedIn, qc]);
}

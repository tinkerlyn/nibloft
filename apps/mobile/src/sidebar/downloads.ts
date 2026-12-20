import { useMemo } from "react";
import { useDownloadStatuses } from "../downloads/context";
import type { Readiness } from "../downloads/model";
import type { MessageKey } from "../reuse/i18n";
import type { Translate } from "./model";

type Status = Exclude<Readiness["status"], "not_downloaded">;

/** The page header's symbols for the same states (`shell/pageDownload.ts`), without its pin details. */
const marks = {
  ready: ["checkmark.circle.fill", "mobileDownloads.ready"],
  stale: ["arrow.clockwise.circle", "mobileDownloads.stale"],
  downloading: ["arrow.down.circle.fill", "mobileDownloads.downloading"],
  queued: ["clock", "mobileDownloads.queued"],
  incomplete: ["exclamationmark.circle", "mobileSidebar.downloadIncomplete"],
} as const satisfies Record<Status, readonly [string, MessageKey]>;

export type SidebarDownloads = {
  /** One symbol and spoken value per state, so each page sends only its state. */
  legend: Partial<Record<Status, { symbol: string; label: string; checked: boolean }>>;
  pages: Record<string, Status>;
};

/**
 * The sidebar's download marks. A page that is simply not downloaded has no mark.
 * The native sidebar repaints only the rows whose state changed.
 */
export function sidebarDownloads(statuses: ReadonlyMap<string, Readiness["status"]>, t: Translate): SidebarDownloads {
  const pages: Record<string, Status> = {};
  const legend: SidebarDownloads["legend"] = {};
  for (const [id, status] of statuses) {
    if (status === "not_downloaded" || !(status in marks)) continue;
    pages[id] = status;
    if (!legend[status]) {
      const [symbol, key] = marks[status];
      legend[status] = { symbol, label: t(key), checked: status === "ready" };
    }
  }
  return { legend, pages };
}

/** The JSON the native sidebar reads. It keeps its identity while no page changes state. */
export function useSidebarDownloads(t: Translate) {
  const statuses = useDownloadStatuses();
  return useMemo(() => JSON.stringify(sidebarDownloads(statuses, t)), [statuses, t]);
}

import type { Pause, Readiness, Reason } from "./model";

export const reasons = {
  storage: "mobileDownloads.storageFull",
  free_space: "mobileDownloads.freeSpace",
  budget: "mobileDownloads.budgetPaused",
  unsent: "mobileDownloads.unsent",
  object_unavailable: "mobileDownloads.objectUnavailable",
  dependency_unavailable: "mobileDownloads.sourceUnavailable",
  body_unavailable: "mobileDownloads.bodyUnavailable",
  integrity: "mobileDownloads.integrity",
  network: "mobileDownloads.networkError",
} as const satisfies Record<Reason, string>;
export const pauses = {
  account: "mobileDownloads.accountPaused",
  offline: "mobileDownloads.offlinePaused",
  free_space: "mobileDownloads.freeSpace",
  budget: "mobileDownloads.budgetPaused",
} as const satisfies Record<Pause, string>;

/** What to say where a page's files don't come because this iPad may not or can't keep more. Nothing if they are only not here yet. */
export function outOfRoom(readiness: Readiness) {
  const why = readiness.status === "incomplete" ? readiness.reason : readiness.status === "queued" ? readiness.paused : undefined;
  return why === "budget" || why === "free_space" || why === "storage" ? reasons[why] : undefined;
}

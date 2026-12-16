import type { Pause, Reason } from "./model";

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
  wifi: "mobileDownloads.wifiPaused",
  free_space: "mobileDownloads.freeSpace",
  budget: "mobileDownloads.budgetPaused",
} as const satisfies Record<Pause, string>;

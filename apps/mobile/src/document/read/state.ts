import type { Readiness } from "../../downloads/model";
import type { LoadedDocument } from "./load";

/**
 * What the reader shows for a page:
 * - `blocks`: a downloaded copy, also while a newer one downloads or when its images are incomplete;
 * - `pending`: the first read of the local copy has not answered yet (nothing, to avoid a flash);
 * - `loading`: no copy yet and the download queue is fetching one;
 * - `keep-offline`: no copy, and automatic downloads are off, so only keeping the page offline fetches it;
 * - `otherwise`: the shell's own message (offline and not downloaded, access lost, body unavailable).
 */
export type ReaderState = "blocks" | "pending" | "loading" | "keep-offline" | "otherwise";

export function readerState(input: { queue: boolean; document: LoadedDocument | null | undefined; readiness: Readiness; automatic: boolean }): ReaderState {
  const { queue, document, readiness, automatic } = input;
  if (document) return "blocks";
  if (!queue) return "otherwise";
  if (document === undefined) return "pending";
  if (readiness.status === "downloading" || (readiness.status === "queued" && !readiness.paused)) return "loading";
  // Opening the page records a visit; with automatic downloads on, the queue picks it up next.
  if (readiness.status === "not_downloaded") return automatic ? "loading" : "keep-offline";
  return "otherwise";
}

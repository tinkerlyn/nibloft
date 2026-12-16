import type { Readiness } from "../../downloads/model";
import type { LoadedDocument } from "./load";

export type ReaderState = "blocks" | "pending" | "loading" | "load" | "otherwise";

export function readerState(input: { queue: boolean; document: LoadedDocument | null | undefined; readiness: Readiness }): ReaderState {
  const { queue, document, readiness } = input;
  if (document) return "blocks";
  if (!queue) return "otherwise";
  if (document === undefined) return "pending";
  if (readiness.status === "downloading" || (readiness.status === "queued" && !readiness.paused)) return "loading";
  return readiness.status === "ready" ? "otherwise" : "load";
}

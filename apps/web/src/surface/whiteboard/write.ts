import { applyMergePatch, SURFACE_LIMITS, validateOperation, validatePayload, type KnownItemType } from "@nibloft/surface";
import type { SurfaceItem, SurfaceMutation } from "../types";

export const isBoardItemType = (type: string): type is KnownItemType => type === "stroke" || type === "text" || type === "sticky" || type === "shape";

const utf8 = new TextEncoder();

/** Check the whole gesture before staging any part of it in the store. */
export function boardWriteProblem(
  mutations: SurfaceMutation[],
  liveCount: number,
  getItem: (id: string) => SurfaceItem | undefined,
): "full" | "large" | "invalid" | null {
  const operation = { opId: "00000000-0000-4000-8000-000000000000", incarnation: "0".repeat(32), generation: 1, baseSeq: 0, mutations };
  const envelope = validateOperation(operation);
  if (!envelope.ok) return envelope.code === "too_large" ? "large" : "invalid";
  if (utf8.encode(JSON.stringify({ operations: [operation] })).length + 64 > SURFACE_LIMITS.requestBytes) return "large";
  let count = liveCount;
  for (const mutation of mutations) {
    if (mutation.op === "delete") count--;
    else if (mutation.op === "create") {
      count++;
      const { type, payload } = mutation.item;
      if (!isBoardItemType(type) || !validatePayload(type, payload).ok) return "invalid";
    } else if (mutation.op === "update" && mutation.payload) {
      const item = getItem(mutation.id);
      // The store handles stale revisions and retains the failed intent for recovery.
      if (item?.rev !== mutation.baseRev) continue;
      if (!isBoardItemType(item.type) || !validatePayload(item.type, applyMergePatch(item.payload, mutation.payload)).ok) return "invalid";
    }
  }
  return count > SURFACE_LIMITS.boardItems ? "full" : null;
}

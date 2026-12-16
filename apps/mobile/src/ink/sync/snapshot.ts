import type { SurfaceEpoch, SurfaceItem } from "../../reuse/surface";
import type { LocalItem } from "./surface";

export const sameEpoch = (a: SurfaceEpoch, b: SurfaceEpoch) => a.incarnation === b.incarnation && a.generation === b.generation;

/** Keep opaque items and payload extensions in the reader's confirmed projection. */
export function confirmedItem({ id, scopeId, type, order, rev, payload }: SurfaceItem): LocalItem {
  return { id, scopeId, type, order, rev, payload: payload as Record<string, unknown> };
}

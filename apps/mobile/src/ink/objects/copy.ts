import { inkReviewPermission } from "../../policy/pending";
import type { Replica } from "../../storage";
import type { SurfaceInkSync } from "../sync/surface";
import { newUuid } from "../sync/uuid";
import { canCopyRefusedText, discardRefusedText, type TextRefusal } from "./refusals";
import { objectKind, STICKY_DEFAULT_SIDE, transformObjectPatch, type ObjectKind } from "./kinds";
import { COPY_OFFSET, textMutations } from "./text";

/** `payload` of `type` moved by the copy offset from where `at` (the item as it is now, or as it was made) stands. */
function placedCopy(type: ObjectKind, payload: Record<string, unknown>, at: Record<string, unknown>): Record<string, unknown> {
  const m: [number, number, number, number, number, number] = [1, 0, 0, 1, COPY_OFFSET, COPY_OFFSET];
  if (type === "text") return { ...payload, x: typeof at.x === "number" ? at.x + COPY_OFFSET : 0, y: typeof at.y === "number" ? at.y + COPY_OFFSET : 0 };
  // A note keeps the words typed into it; a shape is copied as the person left it, where the current one stands.
  const geometry = objectKind({ type, payload: at }) ? transformObjectPatch(type, at, m) : transformObjectPatch(type, payload, m);
  return { ...payload, ...geometry };
}

/**
 * The copy's ID for one refusal: the same for every try (the page and the first refused sequence, hashed into a valid
 * UUID through `newUuid`), so a try that journalled the copy but was ended before the entry was discarded never makes a
 * second copy. The next try finds the copy there and only discards.
 */
export function refusalCopyId(refusal: Pick<TextRefusal, "pageId" | "sequences">): string {
  const key = `${refusal.pageId}:${Math.min(...refusal.sequences)}`;
  const bytes = new Uint8Array(16);
  // FNV-1a under four seeds: 128 stable bits from the key.
  for (let part = 0; part < 4; part++) {
    let h = (0x811c9dc5 ^ Math.imul(part + 1, 0x9e3779b9)) >>> 0;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0;
    for (let b = 0; b < 4; b++) bytes[part * 4 + b] = (h >>> (b * 8)) & 0xff;
  }
  const time = bytes.slice(0, 6).reduce((n, byte) => n * 256 + byte, 0);
  return newUuid(time, () => bytes);
}

/**
 * Put the person's work back as a new item beside where it was (or where they made it), under the refusal's copy ID
 * (`refusalCopyId`), then drop the refused operations: a text or a note with the words they typed, a shape as they made
 * or left it. Only while its sheet or board is still there. An item deleted meanwhile has no stored place any more: it
 * goes where and as this process last saw it (a note's words as a note in its colour and size), or, when nothing is
 * known (after a relaunch), as a text at the board's origin on a Whiteboard (one board). One with no known sheet stays
 * listed to copy by hand. Resolves false when nothing was added.
 */
export async function addRefusedTextAsCopy(replica: Replica, engine: SurfaceInkSync, refusal: TextRefusal): Promise<boolean> {
  const permitted = await replica.readSnapshot((tx) => inkReviewPermission(tx, replica, refusal.pageId));
  if (!permitted()) return false;
  if (!canCopyRefusedText(refusal)) return false;
  await engine.load();
  const last = engine.lastSeen(refusal.itemId);
  const boards = engine.scopes().filter((scope) => scope.kind === "board");
  const scopeId = refusal.scopeId ?? last?.scopeId ?? (boards.length === 1 ? boards[0]!.id : undefined);
  // An item gone here whose kind wasn't known when listed: what this process saw of it, else a text (words are kept).
  const type: ObjectKind = refusal.type === "unknown" ? (objectKind(last) ?? "text") : (refusal.type ?? "text");
  const origin =
    type === "sticky"
      ? { rect: [-COPY_OFFSET, -COPY_OFFSET, STICKY_DEFAULT_SIDE, STICKY_DEFAULT_SIDE], color: "yellow" }
      : { x: -COPY_OFFSET, y: -COPY_OFFSET, size: 24, color: "default" };
  const placed = last && last.type === type && objectKind(last) ? last.payload : boards.length === 1 && type !== "shape" ? origin : undefined;
  const payload = refusal.payload ?? (placed ? { ...placed, text: refusal.text } : undefined);
  if (!payload || !scopeId) return false;
  if (!engine.scopes().some((scope) => scope.id === scopeId)) return false;
  const copyId = refusalCopyId(refusal);
  await engine.commitObjects(scopeId, (view) => {
    // Already added by an earlier try that ended before its discard: only the discard is left.
    if (view.some((item) => item.id === copyId)) return { mutations: [] };
    const current = view.find((item) => item.id === refusal.itemId);
    const at = current && current.type === type && objectKind(current) ? current.payload : payload;
    return textMutations(view, scopeId, { type: "restore", id: copyId, scopeId, kind: type, payload: placedCopy(type, payload, at) });
  });
  // The discard publishes the page's change key, so the open engine counts its refused work again.
  await discardRefusedText(replica, refusal);
  return true;
}

import type { Replica } from "../../storage";
import type { SurfaceInkSync } from "../sync/surface";
import { newUuid } from "../sync/uuid";
import { canCopyRefusedText, discardRefusedText, type TextRefusal } from "./refusals";
import { COPY_OFFSET, isEditableText, textMutations } from "./text";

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
 * Put the person's text back as a new text beside where it was (or where they made it), under the refusal's copy ID
 * (`refusalCopyId`), then drop the refused operations. Only while its sheet or board is still there. A text deleted meanwhile has no stored place
 * any more: it goes where this process last saw it, or, on a Whiteboard (one board), at the board's origin. A
 * Notebook text with no known sheet stays listed to copy by hand. Resolves false when nothing was added.
 */
export async function addRefusedTextAsCopy(replica: Replica, engine: SurfaceInkSync, refusal: TextRefusal): Promise<boolean> {
  if (!canCopyRefusedText(refusal)) return false;
  await engine.load();
  const last = engine.lastSeen(refusal.itemId);
  const boards = engine.scopes().filter((scope) => scope.kind === "board");
  const scopeId = refusal.scopeId ?? last?.scopeId ?? (boards.length === 1 ? boards[0]!.id : undefined);
  const placed = isEditableText(last) ? last.payload : boards.length === 1 ? { x: -COPY_OFFSET, y: -COPY_OFFSET, size: 24, color: "default" } : undefined;
  const payload = refusal.payload ?? (placed ? { ...placed, text: refusal.text } : undefined);
  if (!payload || !scopeId) return false;
  if (!engine.scopes().some((scope) => scope.id === scopeId)) return false;
  const copyId = refusalCopyId(refusal);
  await engine.commitObjects(scopeId, (view) => {
    // Already added by an earlier try that ended before its discard: only the discard is left.
    if (view.some((item) => item.id === copyId)) return { mutations: [] };
    const current = view.find((item) => item.id === refusal.itemId);
    const at = isEditableText(current) ? current.payload : payload;
    const x = typeof at.x === "number" ? at.x + COPY_OFFSET : 0;
    const y = typeof at.y === "number" ? at.y + COPY_OFFSET : 0;
    return textMutations(view, scopeId, { type: "restore", id: copyId, scopeId, payload: { ...payload, x, y } });
  });
  // The discard publishes the page's change key, so the open engine counts its refused work again.
  await discardRefusedText(replica, refusal);
  return true;
}

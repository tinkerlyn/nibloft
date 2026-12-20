import type { Replica } from "../../storage";
import type { SurfaceInkSync } from "../sync/surface";
import { newUuid } from "../sync/uuid";
import { canCopyRefusedText, discardRefusedText, type TextRefusal } from "./refusals";
import { COPY_OFFSET, isEditableText, textMutations } from "./text";

/**
 * Put the person's text back as a new text beside where it was (or where they made it), under a fresh ID, then drop
 * the refused operations. Only while its sheet or board is still there. A text deleted meanwhile has no stored place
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
  await engine.commitObjects(scopeId, (view) => {
    const current = view.find((item) => item.id === refusal.itemId);
    const at = isEditableText(current) ? current.payload : payload;
    const x = typeof at.x === "number" ? at.x + COPY_OFFSET : 0;
    const y = typeof at.y === "number" ? at.y + COPY_OFFSET : 0;
    return textMutations(view, scopeId, { type: "restore", id: newUuid(), scopeId, payload: { ...payload, x, y } });
  });
  // The discard publishes the page's change key, so the open engine counts its refused work again.
  await discardRefusedText(replica, refusal);
  return true;
}

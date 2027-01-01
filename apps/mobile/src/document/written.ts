import { applyUpdate, Doc } from "yjs";
import type { ReadTransaction, Task } from "../storage";
import { draftParagraphs, draftText } from "./draftText";

/**
 * Whether something was written on a page made on this iPad, before the server has it: text in its draft as it is now, or
 * anything that can't be read as an empty page. Empty lines, and text that was deleted again, leave it empty.
 */
export function* textWritten(tx: ReadTransaction, pageId: string): Task<boolean> {
  const [kept] = yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_drafts WHERE page_id = ? AND trim(recovery_text, char(10)) <> '')
       OR EXISTS (SELECT 1 FROM sync_detached_updates WHERE page_id = ?)`,
    [pageId, pageId],
  );
  if (kept) return true;
  const updates = yield* tx.all<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? ORDER BY sequence", [pageId]);
  const doc = new Doc();
  try {
    for (const { bytes } of updates) applyUpdate(doc, bytes);
    const paragraphs = doc.store.pendingStructs || doc.store.pendingDs ? undefined : draftParagraphs(doc);
    return !paragraphs || /[^\n]/.test(draftText(paragraphs));
  } catch {
    return true;
  } finally {
    doc.destroy();
  }
}

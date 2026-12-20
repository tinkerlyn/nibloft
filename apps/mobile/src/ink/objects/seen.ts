import type { LocalItem } from "../sync/surface";

/**
 * Texts, notes and shapes as the open pages' engines last saw them confirmed in this process, kept after they are
 * deleted (../sync/surface.ts `rememberTypes`). Changes not sent reads it to name the kind of a refused change whose
 * item is gone here (a bare `{ text }` patch fits a text and a note alike), and Add as a copy to put the words back
 * where and as the item was. Memory only: after a relaunch nothing is known, and the entry is listed as an item.
 */
const pages = new Map<string, Map<string, LocalItem>>();

export function rememberSeen(pageId: string, item: LocalItem) {
  let page = pages.get(pageId);
  if (!page) pages.set(pageId, (page = new Map()));
  page.set(item.id, item);
}

/** The item as last seen in this process, also after it was deleted. */
export const seenObject = (pageId: string, id: string): LocalItem | undefined => pages.get(pageId)?.get(id);

/** For tests: forget everything, as a relaunch does. */
export function forgetSeen() {
  pages.clear();
}

import type { MobileCatalogEntry } from "../reuse/contracts";
import type { Entry } from "../sync/outbox";
import type { PageFrame } from "../sync/types";
import { isFavoriteCommand } from "./commands";

type PageActionEntry = Pick<Entry, "command" | "state" | "receipt" | "receipt_visible">;

const visible = (entry: PageActionEntry) =>
  entry.receipt?.outcome !== "refused" && (entry.state === "queued" || entry.state === "sent" || (entry.state === "applied" && entry.receipt_visible));

export function projectPageActions(frames: MobileCatalogEntry[], pages: Map<string, PageFrame>, entries: PageActionEntry[]) {
  const favoriteIds = new Set(
    frames
      .filter((entry) => entry.type === "favorite")
      .sort((a, b) => a.order - b.order)
      .map(({ pageId }) => pageId),
  );
  const sidebar = frames.find((entry) => entry.type === "sidebar");
  const trash = sidebar?.trash;
  const restoring = new Set<string>();
  const trashed = new Set<string>();
  for (const entry of entries) {
    if (!visible(entry)) continue;
    const { command } = entry;
    if (isFavoriteCommand(command)) {
      switch (command.type) {
        case "favorite.add":
          favoriteIds.add(command.payload.id);
          break;
        case "favorite.remove":
          favoriteIds.delete(command.payload.id);
          break;
        case "favorites.reorder": {
          const order = command.payload.pageIds.filter((id) => favoriteIds.has(id));
          for (const id of order) favoriteIds.delete(id);
          const remaining = [...favoriteIds];
          favoriteIds.clear();
          for (const id of [...order, ...remaining]) favoriteIds.add(id);
          break;
        }
      }
    } else if (command.type === "page.trash") {
      trashed.add(command.payload.id);
    } else if (command.type === "page.restore") {
      restoring.add(command.payload.id);
    }
  }

  const spaceIds = new Set(frames.filter((entry) => entry.type === "space").map(({ id }) => id));
  const pendingTrash = [...trashed].flatMap((id) => {
    const page = pages.get(id);
    return page && spaceIds.has(page.workspaceId) ? [{ id, title: page.title, workspaceId: page.workspaceId }] : [];
  });

  // Catalog descendants may also appear in favourites, recents and the Shared section.
  if (trashed.size) {
    const children = new Map<string, string[]>();
    for (const page of pages.values()) {
      if (!page.parentId) continue;
      const siblings = children.get(page.parentId) ?? [];
      siblings.push(page.id);
      children.set(page.parentId, siblings);
    }
    for (const id of trashed) {
      pages.delete(id);
      for (const child of children.get(id) ?? []) trashed.add(child);
    }
  }
  return {
    pendingTrash,
    trashed,
    favorites: [...favoriteIds].flatMap((id) => pages.get(id) ?? []),
    sidebar: sidebar && trash ? { ...sidebar, trash: { ...trash, pages: trash.pages.filter((page) => !restoring.has(page.id)) } } : sidebar,
  };
}

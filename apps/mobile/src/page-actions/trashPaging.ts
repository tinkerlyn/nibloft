import type { MobileCatalogTrashPage } from "../reuse/contracts";

export type LoadTrash = (cursor: MobileCatalogTrashPage["cursor"]) => Promise<MobileCatalogTrashPage | undefined>;

/** Restore the previously loaded extent after a catalog update invalidates its cursor. */
export async function readTrashExtent(load: LoadTrash, count: number) {
  const first = await load(null);
  if (!first) return;
  const pages = [...first.pages];
  const seen = new Set<string>();
  let cursor = first.cursor;
  while (cursor && pages.length < count) {
    if (seen.has(cursor.position)) throw new Error("Repeated Trash cursor");
    seen.add(cursor.position);
    const next = await load(cursor);
    if (!next) return;
    pages.push(...next.pages);
    cursor = next.cursor;
  }
  return { pages, cursor };
}

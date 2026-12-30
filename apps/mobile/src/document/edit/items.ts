import type { DatabaseModel, FoundItem, RowName } from "../../database/model";
import { rowsNamed, withItems } from "../../database/model/linkedItems";

/**
 * The database rows that "@" and a typed key offer in a Document. Only the copies of databases on this iPad are searched:
 * that needs no connection, and they hold no row the account can't read.
 */

/** The web's number of rows in the "@" list. */
export const ROW_LIMIT = 6;

export interface ItemSearch {
  /** For the text after an "@": what it names as a key first, or as the start of one, then the titles it matches. */
  named(text: string): Promise<FoundItem[]>;
  /** The rows a whole key names, more than one where databases share a prefix. */
  keyed(key: string): Promise<FoundItem[]>;
}

type Model = Pick<DatabaseModel, "readRowNames" | "findKeyedItems" | "readLinkedItems">;

/** A search for one "@": the titles are read once for it, and looked through for each letter after it. */
export function itemSearch(model: () => Promise<Model>): ItemSearch {
  let names: Promise<RowName[]> | undefined;
  return {
    async named(text) {
      if (!text.trim()) return [];
      const from = await model();
      names ??= from.readRowNames();
      const [keyed, titles] = await Promise.all([from.findKeyedItems(text, ROW_LIMIT), names]);
      const found = keyed.slice(0, ROW_LIMIT);
      const ids = rowsNamed(titles, text, ROW_LIMIT).filter((id) => !found.some((item) => item.id === id));
      return [...found, ...withItems(ids, (await from.readLinkedItems(ids)) ?? new Map())].slice(0, ROW_LIMIT);
    },
    keyed: async (key) => (await model()).findKeyedItems(key),
  };
}

/** Of the rows found for a shorter text, those that may still match, while the search for the longer one runs. */
export function stillNamed(items: readonly FoundItem[], text: string): FoundItem[] {
  const key = text.trim().toLowerCase();
  const titled = new Set(rowsNamed(items, text, items.length));
  return items.filter((item) => titled.has(item.id) || (key && item.item?.key.toLowerCase().startsWith(key)));
}

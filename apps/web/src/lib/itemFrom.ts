import type { QueryClient } from "@tanstack/react-query";
import { LINK_LOOKUP_MAX, type LinkedPages } from "@nibloft/shared";
import { pageLinkChanges } from "../database/pageLinks";
import { api } from "./api";
import { pageTitle } from "./tree";

/*
 * "Create item from this": what a passage of a page (editor/itemFromSelection.ts) and a comment (comments/itemFromComment.ts)
 * have in common. See docs/DATABASES.md, "New item from anywhere".
 */

/**
 * What a link to each of these pages is written as in what the new item starts with: the key of an item, else the title.
 * Nothing for a page that this person can't read. `path`: where the links of the text they stand in are asked for.
 */
export async function linkWords(path: string, ids: string[]): Promise<(id: string) => string | undefined> {
  const words = new Map<string, string>();
  for (let i = 0; i < ids.length; i += LINK_LOOKUP_MAX) {
    try {
      const { pages, items = {} } = await api<LinkedPages>(`${path}?ids=${ids.slice(i, i + LINK_LOOKUP_MAX).join()}`);
      for (const { id, title } of pages) words.set(id, items[id]?.key || pageTitle(title));
    } catch {
      // Not known: written like a page that isn't for this person. The window shows what it starts with.
    }
  }
  return (id) => words.get(id);
}

/**
 * Markdown that is a link to the page again once the item is saved, where the words are its key or title (`withPageLinks`
 * on the server): what is stored is the id alone.
 */
export const markdownLink = (id: string, words: string) => `[${words.replace(/[\\[\]*_~`]/g, "\\$&")}](/page/${id})`;

/**
 * The new item lists the page it came from under "Links". It needs no right on that page beyond reading it. The item doesn't
 * depend on it: what can't be linked (Home, a pair already linked the other way) is left without a word.
 */
export const linkBack = (qc: QueryClient, itemId: string, pageId: string) =>
  pageLinkChanges(qc, itemId)
    .add(pageId)
    .then(
      () => {},
      () => {},
    );

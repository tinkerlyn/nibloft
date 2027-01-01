import { z } from "zod";

/** An address on the web that somebody added to the section "Links" of an item. */
export interface WebLink {
  id: string;
  /** As it was added, http or https, without a name and password. */
  url: string;
  /** The name somebody gave it, else the title of the page it leads to. Null while neither is known: the address is shown. */
  title: string | null;
}

/** `GET /api/pages/:id/web-links` */
export interface WebLinks {
  links: WebLink[];
  canEdit: boolean;
}

/** The most web links of a page. */
export const WEB_LINKS_MAX = 100;
export const WEB_LINK_URL_MAX = 2000;
export const WEB_LINK_TITLE_MAX = 300;

export const addWebLinkInput = z.strictObject({ url: z.string().min(1).max(WEB_LINK_URL_MAX) });
/** An empty title takes the given name away: the title of the page shows again. */
export const renameWebLinkInput = z.strictObject({ title: z.string().trim().max(WEB_LINK_TITLE_MAX) });

/**
 * What an address is known by: two that differ only in this way are one link, and a provider finds a link by it. The same are
 * upper and lower case in the scheme and the host, the usual port written out or not, slashes at the end of the path, and an empty
 * query or fragment. A name and a password in it don't count. Everything else does: http and https, "www.", the case of
 * the path, the query, and the fragment, which can be a place of its own (a comment, a chapter).
 */
export function webLinkAddress(url: URL): string {
  let end = url.pathname.length;
  while (end && url.pathname[end - 1] === "/") end--;
  return `${url.protocol}//${url.host}${url.pathname.slice(0, end)}${url.search}${url.hash}`;
}

import type { Attrs, Slice } from "@tiptap/pm/model";
import { safeHref, statusGroupOf, t, type SelectOption } from "@nibloft/shared";
import { OPTION_CLASSES } from "../database/format";

const PAGE_PATH = /^\/(?:page|p\/[\w-]+)\/([\w-]+)\/?$/;

/** Only marked mentions from this instance. A foreign or conflicting href stays an ordinary link. */
export function pastedPageLink(el: HTMLElement) {
  const marker = el.getAttribute("data-page-link");
  const href = el.getAttribute("href");
  let pageId = marker || null;
  if (href) {
    const safe = safeHref(href);
    if (!safe) return false;
    let url: URL;
    try {
      url = new URL(safe, location.origin);
    } catch {
      return false;
    }
    const id = PAGE_PATH.exec(url.pathname)?.[1];
    if (url.origin !== location.origin || url.username || url.password || !id || (marker && marker !== id)) return false;
    pageId = id;
  } else if (pageId && !/^[\w-]+$/.test(pageId)) return false;
  // The title of a page is looked up for each reader, and never kept with the link.
  if (pageId) return { pageId, title: null };
  // Older copies only have the decorated text. Keep punctuation and emoji in explicitly saved titles.
  const icon = /^\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*\s+/u;
  const title = el.getAttribute("data-title") ?? (el.textContent ?? "").trim().replace(icon, "");
  return { pageId: null, title };
}

/** The status of an item in its link: the colour of the option, and a dot that fills as work advances. */
export const statusMark = (status: SelectOption) => `page-link-status page-link-${statusGroupOf(status)} ${OPTION_CLASSES[status.color]}`;

export type PageTitleLookup = (id: string) => string | null | undefined;

/** Copy the current label when known. A page that can't be read must not expose its target. */
export function copiedPageLink(attrs: Attrs, lookup?: PageTitleLookup) {
  const current = attrs.pageId ? lookup?.(attrs.pageId) : undefined;
  return current === null ? { pageId: null, title: t("page.notFound") } : { pageId: attrs.pageId, title: current ?? attrs.title ?? "" };
}

/** A URL may just be the label of a mention. Foreign mentions parse as ordinary links to their original instance. */
export function preservePastedLink(slice: Slice, text: string) {
  let found = false;
  slice.content.descendants((node) => {
    if (node.type.name === "pageLink" || node.marks.some((mark) => mark.type.name === "link" && mark.attrs.href !== text)) found = true;
    return !found;
  });
  return found;
}

import { drawingText } from "./drawing.js";
import { linkCards } from "./links.js";

export interface ProseMirrorNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: ProseMirrorNode[];
}

/**
 * The title of a page for whoever reads a text: undefined for a page this person may not see, or that is gone. A link to
 * a page stores the page's id only, so every text that shows links asks for their titles with the rights of its reader.
 */
export type PageTitleLookup = (id: string) => string | undefined;

/** The page a link or mention leads to. Undefined for any other node, and for a broken link, which has only its label. */
export function pageReferenceId(node: ProseMirrorNode): string | undefined {
  if (node.type !== "pageLink" && node.type !== "pageMention") return undefined;
  return typeof node.attrs?.pageId === "string" && node.attrs.pageId ? node.attrs.pageId : undefined;
}

/**
 * The document with the titles its links have for a reader, and none on the links whose page the lookup doesn't know.
 * Without a lookup: the document as it is stored, with ids only. Parts without links are kept as they are, not copied.
 */
export function withPageTitles(node: ProseMirrorNode, pageTitle?: PageTitleLookup): ProseMirrorNode {
  const id = pageReferenceId(node);
  if (id !== undefined) {
    const title = pageTitle?.(id);
    if (title === undefined ? !Object.hasOwn(node.attrs!, "title") : node.attrs!.title === title) return node;
    const { title: _stored, ...attrs } = node.attrs!;
    return { ...node, attrs: title === undefined ? attrs : { ...attrs, title } };
  }
  if (!node.content) return node;
  let changed = false;
  const content = node.content.map((child) => {
    const next = withPageTitles(child, pageTitle);
    changed ||= next !== child;
    return next;
  });
  return changed ? { ...node, content } : node;
}

const PAGE_HREF = /\/page\/([0-9a-f-]{36})/g;

/** The pages a page's content links to or mentions. */
export function documentLinkedIds(node: ProseMirrorNode, found = new Set<string>()): Set<string> {
  return collectLinkedIds(node, found, true);
}

/** References whose labels are projected from page atoms. Text links keep their authored text. */
export function documentPageReferenceIds(node: ProseMirrorNode, found = new Set<string>()): Set<string> {
  return collectLinkedIds(node, found, false);
}

function collectLinkedIds(node: ProseMirrorNode, found: Set<string>, textLinks: boolean): Set<string> {
  const id = pageReferenceId(node);
  if (id !== undefined) found.add(id);
  for (const m of (textLinks ? node.marks : undefined) ?? []) {
    if (m.type === "link" && typeof m.attrs?.href === "string") for (const [, id] of m.attrs.href.matchAll(PAGE_HREF)) found.add(id!);
  }
  for (const c of node.content ?? []) collectLinkedIds(c, found, textLinks);
  return found;
}

const EXCERPT = 160;

/** Whether a node is (or holds) a link to the page: a page link or mention, or a text link to /page/<id>. */
export function documentLinksTo(node: ProseMirrorNode, pageId: string): boolean {
  if ((node.type === "pageLink" || node.type === "pageMention") && node.attrs?.pageId === pageId) return true;
  if (node.marks?.some((m) => m.type === "link" && typeof m.attrs?.href === "string" && m.attrs.href.includes(`/page/${pageId}`))) return true;
  return (node.content ?? []).some((c) => documentLinksTo(c, pageId));
}

/** Text of the first block that holds the link. */
export function backlinkExcerpt(node: ProseMirrorNode, pageId: string, pageTitle?: PageTitleLookup): string | null {
  for (const child of node.content ?? []) {
    if (!documentLinksTo(child, pageId)) continue;
    const isTextBlock = (child.content ?? []).some((c) => c.type === "text" || c.type === "pageLink" || c.type === "pageMention");
    if (isTextBlock || !child.content?.length) {
      const text = prosemirrorToText(child, pageTitle).replace(/\s+/g, " ").trim();
      return text.length > EXCERPT ? `${text.slice(0, EXCERPT - 1)}…` : text;
    }
    return backlinkExcerpt(child, pageId, pageTitle);
  }
  return null;
}

const BLOCK_TYPES = new Set([
  "paragraph",
  "heading",
  "listItem",
  "taskItem",
  "blockquote",
  "codeBlock",
  "tableCell",
  "tableHeader",
  "callout",
  "detailsSummary",
]);

/**
 * Plain text of a document, one line per block. Used for search. A link to a page reads as the title the lookup gives it,
 * else as a space, so that the words around it stay apart.
 */
export function prosemirrorToText(node: ProseMirrorNode, pageTitle?: PageTitleLookup): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "pageLink" || node.type === "pageMention") {
    const id = pageReferenceId(node);
    return id === undefined ? String(node.attrs?.title ?? "") : (pageTitle?.(id) ?? " ");
  }
  if (node.type === "linkChip") return String(node.attrs?.title ?? "");
  if (node.type === "linkCards")
    return linkCards(node.attrs?.cards)
      .map((c) => [c.title, c.description].filter(Boolean).join(" "))
      .join("\n");
  if (node.type === "dateMention") return String(node.attrs?.date ?? "").replace("T", " ");
  if (node.type === "userMention") return `@${String(node.attrs?.name ?? "")}`;
  if (node.type === "drawing") return drawingText(node.attrs?.strokes);
  if (node.type === "mathInline" || node.type === "mathBlock") return String(node.attrs?.latex ?? "");
  // A passage quoted from a file: its text is the page's own, for search.
  if (node.type === "fileQuote") return String(node.attrs?.quote ?? "");
  if (node.type === "buttonBlock") return String((node.attrs?.config as { label?: string } | undefined)?.label ?? "");
  // A tab's title is found too, on its own line before the tab's content.
  const title = node.type === "tabsPanel" && typeof node.attrs?.title === "string" ? node.attrs.title.trim() : "";
  const lines = (node.content ?? []).map((child) => prosemirrorToText(child, pageTitle));
  const inner = (title ? [title, ...lines] : lines).join(BLOCK_TYPES.has(node.type) ? "" : "\n");
  return inner.replace(/\n{2,}/g, "\n");
}

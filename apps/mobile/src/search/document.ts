import * as Y from "yjs";
import { documentTargets } from "../library/document";
import { drawingText, linkCards } from "../reuse/content";
import { DOCUMENT_FIELD } from "../reuse/document";

type Part = string | { pageId: string };
export type DocumentPassage = { key: string; locator: { block: string }; parts: readonly Part[] };

const inlineContent = new Set([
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

function relativeRef(node: Y.XmlElement) {
  // The Document model uses the relative position at the end of the element.
  return btoa(String.fromCharCode(...Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(node, node.length))));
}

/** Project the downloaded Yjs body with the search text rules in the server's prosemirrorToText. */
export function documentEntries(bytes: Uint8Array): DocumentPassage[] {
  return indexableDocument(bytes).passages;
}

export function indexableDocument(bytes: Uint8Array): { passages: DocumentPassage[]; targets: string[] } {
  const doc = new Y.Doc();
  try {
    try {
      Y.applyUpdate(doc, bytes);
    } catch {
      return { passages: [], targets: [] };
    }
    const passages: DocumentPassage[] = [];
    const keys = new Set<string>();
    function passage(node: Y.XmlElement) {
      const explicit = node.getAttribute("blockId");
      const block = explicit || relativeRef(node);
      const key = keys.has(block) ? relativeRef(node) : block;
      keys.add(key);
      // Reserve the position before traversing any independently addressable children.
      const parts: Part[] = [];
      passages.push({ key, locator: { block }, parts });
      parts.push(...collect(node));
    }
    function collect(node: unknown): Part[] {
      if (node instanceof Y.XmlText) {
        return (node.toDelta() as { insert: unknown }[]).flatMap(({ insert }) => (typeof insert === "string" ? [insert] : []));
      }
      if (!(node instanceof Y.XmlElement)) return [];
      const attr = (name: string): unknown => node.getAttribute(name);
      const text = (name: string) => String(attr(name) ?? "");
      switch (node.nodeName) {
        case "syncedBlock":
          return [];
        case "pageLink":
        case "pageMention": {
          const pageId = attr("pageId");
          return typeof pageId === "string" && pageId ? [{ pageId }] : [];
        }
        case "linkChip":
          return [text("title")];
        case "linkCards":
          return [
            linkCards(attr("cards"))
              .map((card) => [card.title, card.description].filter(Boolean).join(" "))
              .join("\n"),
          ];
        case "dateMention":
          return [text("date").replace("T", " ")];
        case "userMention":
          return ["@" + text("name")];
        case "drawing":
          return [drawingText(attr("strokes"))];
        case "mathInline":
        case "mathBlock":
          return [text("latex")];
        case "fileQuote":
          return [text("quote")];
        case "buttonBlock":
          return [String((attr("config") as { label?: string } | undefined)?.label ?? "")];
      }
      const parts: Part[] = [];
      const title = node.nodeName === "tabsPanel" ? text("title").trim() : "";
      if (title) parts.push(title);
      for (const child of node.toArray()) {
        if (child instanceof Y.XmlElement && child.getAttribute("blockId")) {
          passage(child);
          continue;
        }
        const content = collect(child);
        if (!content.length) continue;
        if (parts.length && !inlineContent.has(node.nodeName)) parts.push("\n");
        parts.push(...content);
      }
      return parts;
    }
    for (const node of doc.getXmlFragment(DOCUMENT_FIELD).toArray()) {
      if (node instanceof Y.XmlElement) passage(node);
    }
    return { passages: passages.filter(({ parts }) => parts.length), targets: documentTargets(doc) };
  } finally {
    doc.destroy();
  }
}

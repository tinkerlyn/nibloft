import * as Y from "yjs";
import { drawingText, linkCards } from "../reuse/content";
import { DOCUMENT_FIELD } from "../reuse/document";
import { base64ToBytes } from "../reuse/surface";
import type { SearchLocator } from "../search/query";
import { fold } from "../search/text";
import type { PageTitles } from "./read/model";

/**
 * A place inside a page, as a search result, a task or a link names it: a block, by its `blockId` or by the Yjs ID of
 * its element (`src/search/document.ts`), a word to look for in it, or the rank of a to-do that has no ID of its own.
 */
export type Place = Pick<SearchLocator, "block" | "find" | "task"> & {
  /** The passage a comment is about, by the start of its anchor: a Yjs relative position, which follows the text. */
  passage?: string;
  /** Which opening of the page asked for it: the same place asked for again is shown again. */
  visit?: number;
};

/** The place a locator names; none for a page, a file or a note in a file. */
export function placeOf(locator: SearchLocator | undefined, visit?: number): Place | undefined {
  const { block, find, task } = locator ?? {};
  if (!block && !find && task === undefined) return;
  return { ...(block && { block }), ...(find && { find }), ...(task !== undefined && { task }), ...(visit !== undefined && { visit }) };
}

/** What opens a page, at a block of it if one is named. `databaseId`: the database a row opens in. */
export const pageAt = (id: string, block?: string, databaseId?: string) => ({
  type: "page" as const,
  id,
  ...(block && { locator: { pageId: id, block } }),
  ...(databaseId && { databaseId }),
});

/** An element's ref: its Yjs ID, as the Document model and the search index write it. */
export const elementRef = (element: Y.XmlElement) =>
  btoa(String.fromCharCode(...Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(element, element.length))));

/** The Yjs value a projected block's ref names, read without a transaction. */
export function valueForRef(doc: Y.Doc, ref: string): unknown {
  const bytes = base64ToBytes(ref);
  if (!bytes) return;
  let position: Y.AbsolutePosition | null;
  try {
    const relative = Y.decodeRelativePosition(bytes);
    // A block's ref names the element itself; other refs name an item inside its parent.
    if (!relative.type || relative.item) return;
    position = Y.createAbsolutePositionFromRelativePosition(relative, doc);
  } catch {
    return;
  }
  return position?.type;
}

const elements = (parent: Y.XmlFragment) => parent.toArray().filter((child): child is Y.XmlElement => child instanceof Y.XmlElement);

/** Blocks of text: nothing inside them is a block. */
const textBlocks = new Set(["paragraph", "heading", "codeBlock", "detailsSummary"]);

/** The first element, in the order of the page, that `match` accepts. */
function first(parent: Y.XmlFragment, match: (element: Y.XmlElement) => boolean): Y.XmlElement | undefined {
  for (const element of elements(parent)) {
    if (match(element)) return element;
    const inside = textBlocks.has(element.nodeName) ? undefined : first(element, match);
    if (inside) return inside;
  }
}

/** The words an element shows itself: a block of text, a tab's title or the text of a block without content. */
function ownText(element: Y.XmlElement, pageTitle?: PageTitles): string {
  const attrs = element.getAttributes() as Record<string, unknown>;
  const text = (name: string) => (typeof attrs[name] === "string" ? attrs[name] : "");
  switch (element.nodeName) {
    case "tabsPanel":
      return text("title");
    case "fileQuote":
      return text("quote");
    case "mathBlock":
      return text("latex");
    case "drawing":
      return drawingText(attrs.strokes);
    case "buttonBlock":
      return String((attrs.config as { label?: unknown } | undefined)?.label ?? "");
    case "linkCards":
      return linkCards(attrs.cards).map((card) => `${card.title} ${card.description}`).join("\n");
  }
  return textBlocks.has(element.nodeName) ? inlineText(element, pageTitle) : "";
}

function inlineText(block: Y.XmlElement, pageTitle?: PageTitles): string {
  return block
    .toArray()
    .map((child) => {
      if (child instanceof Y.XmlText) {
        return (child.toDelta() as { insert: unknown }[]).map(({ insert }) => (typeof insert === "string" ? insert : "")).join("");
      }
      if (!(child instanceof Y.XmlElement)) return "";
      const attrs = child.getAttributes() as Record<string, unknown>;
      if (typeof attrs.pageId === "string" && attrs.pageId) return pageTitle?.(attrs.pageId) || "";
      return ["title", "name", "date", "latex"].map((name) => (typeof attrs[name] === "string" ? attrs[name] : "")).join("");
    })
    .join("");
}

/** Whether an element is still in the page: a removed one keeps its ID while an undo step holds it. */
function inPage(element: Y.XmlElement, root: Y.XmlFragment): boolean {
  for (let node: Y.XmlElement | Y.XmlFragment = element; node !== root; node = node.parent as Y.XmlElement | Y.XmlFragment) {
    if (!(node instanceof Y.XmlElement) || node._item?.deleted || !node.parent) return false;
  }
  return true;
}

/**
 * The element at a place, or undefined when the page no longer holds it. A block can be a whole list, table or toggle
 * (search reads one with everything in it that has no ID): the block of text in it that holds the found word is the
 * place then, with the pages it links to under the titles of `pageTitle`, as on the web (`findText`, `findBlockById` and `findTaskByRank` in apps/web/src/editor/blockAttrs.ts).
 */
export function locate(doc: Y.Doc, { block, find, task, passage }: Place, pageTitle?: PageTitles): Y.XmlElement | undefined {
  const root = doc.getXmlFragment(DOCUMENT_FIELD);
  if (passage) {
    const element = passageElement(doc, passage);
    if (element && inPage(element, root)) return element;
  }
  const words = fold(find?.trim() ?? "");
  const holds = (element: Y.XmlElement) => fold(ownText(element, pageTitle)).includes(words);
  if (block) {
    let named = first(root, (element) => element.getAttribute("blockId") === block);
    if (!named) {
      const value = valueForRef(doc, block);
      if (!(value instanceof Y.XmlElement) || !inPage(value, root)) return;
      named = value;
    }
    return !words || holds(named) ? named : (first(named, holds) ?? named);
  }
  if (task !== undefined) {
    let rank = 0;
    return first(root, (element) => element.nodeName === "taskItem" && rank++ === task);
  }
  return words ? first(root, holds) : undefined;
}

/**
 * The refs under which the editor can show an element, the best first: its own, those of the blocks around it (it can
 * be part of a card), then of what it starts with (a list or a quote is no block of the display, its first line is).
 */
export function displayRefs(element: Y.XmlElement): string[] {
  const refs: string[] = [];
  for (let node: unknown = element; node instanceof Y.XmlElement; node = node.parent) refs.push(elementRef(node));
  let inside: Y.XmlElement | undefined = element;
  while (inside && !textBlocks.has(inside.nodeName)) {
    inside = elements(inside)[0];
    if (inside) refs.push(elementRef(inside));
  }
  return refs;
}

/** The block of text that a comment's anchor starts in. */
function passageElement(doc: Y.Doc, passage: string): Y.XmlElement | undefined {
  const bytes = base64ToBytes(passage);
  if (!bytes) return;
  try {
    let node: unknown = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(bytes), doc)?.type;
    while (node instanceof Y.XmlText || (node instanceof Y.XmlElement && !textBlocks.has(node.nodeName) && node.parent instanceof Y.XmlElement)) node = node.parent;
    return node instanceof Y.XmlElement ? node : undefined;
  } catch {
    return;
  }
}

/** How many nodes an element's child is in the read view's JSON: every run of a text's marks is one. */
const nodeCount = (child: unknown) =>
  child instanceof Y.XmlText ? (child.toDelta() as { insert: unknown }[]).filter(({ insert }) => typeof insert === "string" && insert).length : 1;

/**
 * The read view's path of an element: the start of its block's `key` (`keyOf` in read/model.ts), before the block's ID.
 * A toggle's own line has the path of the toggle and `.s`, the blocks in it `.c` and their index.
 */
export function readPath(element: Y.XmlElement): string | undefined {
  const parent = element.parent;
  if (!parent) return;
  if (parent instanceof Y.XmlElement && parent.nodeName === "details") {
    const toggle = readPath(parent);
    return toggle && `${toggle}.${element.nodeName === "detailsSummary" ? "s" : "c"}`;
  }
  const path = parent instanceof Y.XmlElement ? readPath(parent) : "b";
  const siblings = (parent as Y.XmlFragment).toArray();
  const at = siblings.indexOf(element);
  return path && `${path}.${siblings.slice(0, at).reduce((sum: number, child) => sum + nodeCount(child), 0)}`;
}

/** The headings of a page and its toggle headings, in order: what a contents block lists, before blank ones are left out. */
export function headingElements(doc: Y.Doc): Y.XmlElement[] {
  const found: Y.XmlElement[] = [];
  const walk = (parent: Y.XmlFragment) => {
    for (const element of elements(parent)) {
      if (element.nodeName === "heading" || (element.nodeName === "details" && element.getAttribute("level"))) found.push(element);
      if (!textBlocks.has(element.nodeName)) walk(element);
    }
  };
  walk(doc.getXmlFragment(DOCUMENT_FIELD));
  return found;
}

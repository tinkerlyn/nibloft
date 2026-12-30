import * as Y from "yjs";
import type { ProseMirrorNode } from "../../reuse/discovery";
import type { Block as ModelBlock } from "../../reuse/document";
import { displayHref } from "../../reuse/content";
import { statusGroupOf } from "../../reuse/database";
import { t as translate, type MessageKey } from "../../reuse/i18n";
import { formatMentionDate } from "../../reuse/tasks";
import { elementRef, headingElements, valueForRef } from "../places";
import { itemSpoken, pageLinkLabel, proseText, readBlocks, readHeading, type Heading, type PageItems, type PageTitles, type ReadBlock } from "../read/model";
import type { CardDescription, Describe } from "./adapter";

export { valueForRef } from "../places";

/** The most lines of text a card shows, and the most characters of each. */
const previewLines = 3;
const lineLength = 120;

export interface DescribeOptions {
  t?: (key: MessageKey) => string;
  locale?: Parameters<typeof formatMentionDate>[2];
  dateOrder?: Parameters<typeof formatMentionDate>[3];
  now?: () => Date;
  /** What this iPad calls a page: a Document names the pages it links to by their IDs alone. */
  pageTitle?: PageTitles;
  /** The key and status of an item a page link leads to. */
  pageItem?: PageItems;
  /** The installed plugin's name for a plugin block's wire name. */
  pluginName?: (name: string) => string | undefined;
  /** Changes whenever `pageTitle` or `pluginName` would answer differently, such as a catalog revision. */
  version?: () => unknown;
}

/** The local calendar day of a moment: relative date labels change with it. */
function dayKey(date: Date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/**
 * The read view's names for what the input cannot edit. Cards are located by their ref in the editing document and
 * read with the read view's own JSON reading and `readBlocks`, never through a converter that could write.
 */
export function documentDescriber(source: Y.Doc | (() => Y.Doc), options: DescribeOptions = {}): Describe {
  const t = options.t ?? translate;
  // The editing document can be replaced (see `EditingContext`); a getter reads the current one.
  const current = typeof source === "function" ? source : () => source;
  return {
    atom(inline) {
      const attrs = inline.attrs;
      const text = (value: unknown) => (typeof value === "string" ? value : "");
      switch (inline.name) {
        case "userMention":
          return "@" + text(attrs.name);
        case "dateMention": {
          const date = text(attrs.date);
          let label = date;
          try {
            if (date) label = formatMentionDate(date, options.now?.() ?? new Date(), options.locale, options.dateOrder);
          } catch {
            label = date;
          }
          return typeof attrs.reminder === "number" ? label : "@" + label;
        }
        case "pageLink": {
          return pageLinkLabel({ pageId: text(attrs.pageId) || null, title: text(attrs.title) }, options.pageTitle, t, options.pageItem);
        }
        case "linkChip": {
          const href = text(attrs.href);
          return text(attrs.title) || (href ? displayHref(href) : "");
        }
        case "mathInline":
          return text(attrs.latex);
      }
    },
    link({ name, attrs }) {
      if (name !== "pageLink" || typeof attrs.pageId !== "string" || !attrs.pageId) return;
      const href = `/page/${encodeURIComponent(attrs.pageId)}`;
      const title = options.pageTitle?.(attrs.pageId);
      const item = typeof title === "string" ? options.pageItem?.(attrs.pageId) : undefined;
      if (!item) return { href, page: true };
      const { key, status } = item;
      return {
        href,
        page: true,
        item: { key, ...(status && { status: { name: status.name, color: status.color, group: statusGroupOf(status) } }) },
        spoken: itemSpoken(item, (title as string).trim() || t("common.untitled")),
      };
    },
    // The read view shows an unknown inline node's text, else its plugin's name, else its wire name.
    opaque: (inline, block) => {
      const node = inlineNode(current(), block.ref, inline.from);
      const text = node ? nodeJSON(node).map(plainText).join("").trim() : "";
      return text || options.pluginName?.(inline.name) || inline.name;
    },
    card: (block: ModelBlock) => describeCard(current(), block, t, options),
    // Labels depend on the day (relative dates) and on what the app's own version covers (page titles, plugins).
    version: () => `${dayKey(options.now?.() ?? new Date())}|${String(options.version?.() ?? "")}`,
  };
}

/** The inline element at an offset of a text block: text counts its UTF-16 units, every element one. */
function inlineNode(doc: Y.Doc, ref: string, offset: number): Y.XmlElement | undefined {
  const block = valueForRef(doc, ref);
  if (!(block instanceof Y.XmlElement)) return;
  let at = 0;
  for (const child of block.toArray()) {
    if (child instanceof Y.XmlText) at += child.length;
    else if (at === offset) return child instanceof Y.XmlElement ? child : undefined;
    else if (at > offset) return;
    else at++;
  }
}

function plainText(node: ProseMirrorNode): string {
  if (node.type === "text") return node.text ?? "";
  return (node.content ?? []).map(plainText).join("");
}

/** TipTap JSON of a Yjs element: the read view's reading (`library/document.ts`), for one block. */
function nodeJSON(node: Y.XmlElement | Y.XmlText): ProseMirrorNode[] {
  if (node instanceof Y.XmlText) {
    return (node.toDelta() as { insert: unknown; attributes?: Record<string, Record<string, unknown> | null> }[]).flatMap(({ insert, attributes }) =>
      typeof insert === "string" && insert
        ? [
            {
              type: "text",
              text: insert,
              marks: Object.entries(attributes ?? {}).map(([name, attrs]) => ({ type: name.split("--")[0]!, attrs: attrs ?? undefined })),
            },
          ]
        : [],
    );
  }
  const content = node.toArray().flatMap((child) => (child instanceof Y.XmlElement || child instanceof Y.XmlText ? nodeJSON(child) : []));
  return [{ type: node.nodeName, attrs: node.getAttributes(), content }];
}

const icons: Record<string, string> = {
  paragraph: "text.alignleft",
  heading: "textformat.size",
  list: "list.bullet",
  quote: "text.quote",
  divider: "minus",
  callout: "lightbulb",
  code: "chevron.left.forwardslash.chevron.right",
  image: "photo",
  table: "tablecells",
  toggle: "chevron.right.square",
  columns: "rectangle.split.2x1",
  tabs: "rectangle.stack",
  fileQuote: "doc.text",
  math: "function",
  contents: "list.bullet.indent",
  linkCards: "link",
  database: "tablecells",
  linkedDatabase: "tablecells",
  calendar: "calendar",
  synced: "arrow.triangle.2.circlepath",
  button: "hand.tap",
  video: "play.rectangle",
  drawing: "scribble",
  widget: "square.grid.2x2",
  file: "doc",
  plugin: "puzzlepiece",
  unknown: "questionmark.square.dashed",
};

const holdsContents = (nodes: readonly ProseMirrorNode[]): boolean =>
  nodes.some((node) => node.type === "tableOfContents" || holdsContents(node.content ?? []));

/** What a contents block of the page lists, each heading under the ref of its element. */
function pageHeadings(doc: Y.Doc): Heading[] {
  return headingElements(doc).flatMap((element) => {
    // A toggle heading's own line, without the blocks in it.
    const own = element.toArray().filter((child) => child instanceof Y.XmlText || (child instanceof Y.XmlElement && child.nodeName !== "detailsContent"));
    const heading = readHeading({
      type: element.nodeName,
      attrs: element.getAttributes(),
      content: own.flatMap((child) => nodeJSON(child as Y.XmlElement | Y.XmlText)),
    });
    return heading ? [{ key: elementRef(element), ...heading }] : [];
  });
}

/**
 * The read view's reading of the block a card stands for, located by its ref in the editing document: what the card
 * summarizes and what its sheet draws. A list item the model protects is read inside a list of its own kind; a contents
 * block lists the headings of the whole page.
 */
export function readCard(doc: Y.Doc, ref: string, issuer?: string): ReadBlock | undefined {
  const value = valueForRef(doc, ref);
  if (!(value instanceof Y.XmlElement)) return;
  let content = nodeJSON(value);
  const parent = value.parent;
  if ((value.nodeName === "listItem" || value.nodeName === "taskItem") && parent instanceof Y.XmlElement) {
    content = [{ type: parent.nodeName, attrs: parent.getAttributes(), content }];
  }
  return readBlocks({ type: "doc", content }, issuer, holdsContents(content) ? pageHeadings(doc) : undefined)[0];
}

function describeCard(doc: Y.Doc, block: ModelBlock, t: (key: MessageKey) => string, { pluginName, pageTitle, pageItem }: DescribeOptions): CardDescription {
  const read = readCard(doc, block.ref);
  if (!read) return { label: t("mobileDocumentInput.unsupportedBlock"), icon: icons.unknown };
  const preview = lines(read, (link) => pageLinkLabel(link, pageTitle, t, pageItem))
    .slice(0, previewLines)
    .join("\n");
  return { ...cardName(read, t, pluginName), ...(preview ? { preview } : {}) };
}

/** The read view's name for a block a card stands for, and its SF Symbol: what the card and its sheet are titled. */
export function cardName(read: ReadBlock, t: (key: MessageKey) => string, pluginName?: (name: string) => string | undefined): { label: string; icon: string } {
  const card = (label: string, icon: string) => ({ label, icon });
  switch (read.kind) {
    case "paragraph":
      return card(t("mobileDocumentInput.paragraph"), icons.paragraph);
    case "heading":
      return card(t(`mobileDocumentInput.heading${read.level}`), icons.heading);
    case "list":
      return card(t(`mobileDocumentInput.${read.style}`), icons.list);
    case "quote":
      return card(t("mobileDocumentInput.quote"), icons.quote);
    case "divider":
      return card(t("mobileDocumentInput.divider"), icons.divider);
    case "callout":
      return card(t("command.callout"), icons.callout);
    case "code":
      return card(t("command.code"), icons.code);
    case "image":
      return card(t("image.quote"), icons.image);
    case "table":
      return card(t("view.table"), icons.table);
    case "toggle":
      return card(t("command.toggle"), icons.toggle);
    case "columns":
      return card(t("tour.art.columns"), icons.columns);
    case "tabs":
      return card(t("tabsBlock.label"), icons.tabs);
    case "fileQuote":
      return card(t("mobileDocumentInput.quote"), icons.fileQuote);
    case "math":
      return card(t("command.equation"), icons.math);
    case "contents":
      return card(t("toc.title"), icons.contents);
    case "linkCards":
      return card(t("command.linkCards"), icons.linkCards);
    case "fallback": {
      // The read view's names for the blocks it does not draw (`fallbackName` in read/blocks.tsx).
      const names: Record<typeof read.type, () => string> = {
        database: () => t("common.database"),
        linkedDatabase: () => t("documentReader.linkedDatabase"),
        calendar: () => t("view.calendar"),
        synced: () => t("synced.name"),
        button: () => t("command.button"),
        video: () => t("video.title"),
        drawing: () => t("drawing.title"),
        widget: () => t("documentReader.widget"),
        file: () => t("documentReader.file"),
        plugin: () => pluginName?.(read.name) ?? read.name,
        unknown: () => t("documentReader.unknownBlock"),
      };
      return card(names[read.type](), icons[read.type] ?? icons.unknown);
    }
  }
}

const clip = (line: string) => (line.length > lineLength ? line.slice(0, lineLength - 1) + "…" : line);

type PageLabel = Parameters<typeof proseText>[1];

/** The visible text of a read block, line by line, without empty lines. */
function lines(block: ReadBlock, pageLabel: PageLabel): string[] {
  const split = (text: string) =>
    text
      .split("\n")
      .map((line) => clip(line.trim()))
      .filter(Boolean);
  const all = (children: readonly ReadBlock[]) => children.flatMap((child) => lines(child, pageLabel));
  switch (block.kind) {
    case "paragraph":
    case "heading":
      return split(proseText(block.prose, pageLabel));
    case "list":
      return block.items.flatMap((item) => all(item.children));
    case "quote":
    case "callout":
      return all(block.children);
    case "toggle":
      return [...split(proseText(block.summary, pageLabel)), ...all(block.children)];
    case "code":
      return split(block.text);
    case "image":
      return split(block.alt || block.caption);
    case "table":
      return block.rows.flatMap((row) => {
        const line = row.cells
          .map((cell) => all(cell.children).join(" "))
          .filter(Boolean)
          .join(" · ");
        return line ? [clip(line)] : [];
      });
    case "columns":
      return block.columns.flatMap((column) => all(column.children));
    case "tabs":
      return block.tabs.flatMap((tab) => [...split(tab.title), ...all(tab.children)]);
    case "fileQuote":
      return split(block.quote);
    case "math":
      return split(block.latex);
    case "contents":
      return block.headings.flatMap((heading) => split(heading.text));
    case "linkCards":
      return block.cards.flatMap((card) => split(card.title || card.href));
    case "divider":
      return [];
    case "fallback":
      return split(block.title);
  }
}

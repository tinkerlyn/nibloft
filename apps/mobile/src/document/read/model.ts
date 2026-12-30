import { externalCardImage } from "../../connection/urls";
import { documentAttachmentId } from "../../downloads/attachment";
import type { ProseMirrorNode } from "../../reuse/discovery";
import { emojiIcon } from "../../icons/display";
import { linkCards, safeHref } from "../../reuse/content";
import { spokenKey } from "../../reuse/database";
import type { ItemMark } from "../../reuse/links";
import { itemKeyOf } from "../../search/itemLinks";

/**
 * The read-only view model of a Document body: what the reader draws, mapped from the web's TipTap JSON.
 *
 * The mapping is pure so it can be tested without React Native and reused by the editor: an editable block can
 * replace its read-only counterpart one kind at a time, keyed by the same `key`.
 */

export const blockColors = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
export type BlockColor = (typeof blockColors)[number];
export type Align = "left" | "center" | "right" | "justify";

/** Where a link leads: a page of this server, at a block of it if the link names one, an item by its key, or an address the system opens. */
export type LinkTarget = { kind: "page"; pageId: string; block?: string } | { kind: "item"; href: string } | { kind: "web"; href: string };

export type Span =
  | {
      kind: "text";
      text: string;
      bold?: true;
      italic?: true;
      underline?: true;
      strike?: true;
      code?: true;
      color?: BlockColor;
      highlight?: BlockColor;
      link?: LinkTarget;
      /** Marks the web knows and this view does not draw, such as a plugin's. Their text still shows. */
      unknownMarks?: readonly string[];
    }
  | { kind: "break" }
  | { kind: "page"; pageId: string | null; title: string }
  | { kind: "user"; name: string }
  | { kind: "date"; date: string; reminder: boolean }
  | { kind: "chip"; href: string; title: string }
  | { kind: "math"; latex: string }
  | { kind: "unknown"; name: string; text: string };

export type Prose = { spans: readonly Span[]; align?: Align; color?: BlockColor; background?: BlockColor };

export type ListStyle = "bullet" | "ordered" | "task";
export type ListItem = { key: string; checked?: boolean; color?: BlockColor; background?: BlockColor; children: readonly ReadBlock[] };
export type TableCell = {
  key: string;
  header: boolean;
  colspan: number;
  rowspan: number;
  width?: number;
  background?: BlockColor;
  children: readonly ReadBlock[];
};
export type ImageCrop = { x: number; y: number; w: number; h: number; r: number };
export type FallbackKind = "database" | "linkedDatabase" | "calendar" | "synced" | "button" | "video" | "drawing" | "widget" | "file" | "plugin" | "unknown";

export type CardPreview = { url: string; host: string };
export type LinkCardsBlock = {
  kind: "linkCards";
  key: string;
  cards: readonly { href: string; emoji?: string; title: string; description: string; attachmentId: string | null; preview?: CardPreview }[];
};

function imageSource(src: string | null, issuer?: string) {
  const attachmentId = documentAttachmentId(src, issuer) ?? null;
  const preview = !attachmentId && externalCardImage(src, issuer);
  return { attachmentId, ...(preview && { preview }) };
}

/**
 * A card's optional banner is separate from its icon, of which only an emoji shows. Never contact preview or favicon
 * hosts on page open.
 */
export function readLinkCards(value: unknown, key: string, issuer?: string): LinkCardsBlock {
  return {
    kind: "linkCards",
    key,
    cards: linkCards(value).flatMap(({ href: raw, title, description, image, icon }) => {
      const href = safeHref(raw);
      if (!href) return [];
      const emoji = emojiIcon(icon);
      return [{ href, ...(emoji && { emoji }), title, description, ...imageSource(image, issuer) }];
    }),
  };
}

/** An entry of a contents block: a heading of the page, or a toggle heading. `key` is its block's. */
export type Heading = { key: string; level: 1 | 2 | 3; text: string };

export type ReadBlock =
  | { kind: "paragraph"; key: string; prose: Prose }
  | { kind: "heading"; key: string; level: 1 | 2 | 3; prose: Prose }
  | { kind: "list"; key: string; style: ListStyle; start: number; numbering: NumberingType; items: readonly ListItem[] }
  | { kind: "quote"; key: string; color?: BlockColor; background?: BlockColor; children: readonly ReadBlock[] }
  | { kind: "callout"; key: string; emoji: string; color?: BlockColor; background?: BlockColor; children: readonly ReadBlock[] }
  | { kind: "code"; key: string; language: string | null; text: string; wrap: boolean }
  | { kind: "divider"; key: string }
  | {
      kind: "image";
      key: string;
      attachmentId: string | null;
      preview?: CardPreview;
      alt: string;
      caption: string;
      width: number | null;
      align: "left" | "center" | "right";
      crop: ImageCrop | null;
    }
  | { kind: "table"; key: string; rows: readonly { key: string; cells: readonly TableCell[] }[] }
  | { kind: "toggle"; key: string; level: 1 | 2 | 3 | null; color?: BlockColor; background?: BlockColor; summary: Prose; children: readonly ReadBlock[] }
  | { kind: "columns"; key: string; columns: readonly { key: string; width: number | null; children: readonly ReadBlock[] }[] }
  | { kind: "tabs"; key: string; tabs: readonly { key: string; title: string; children: readonly ReadBlock[] }[] }
  | { kind: "fileQuote"; key: string; quote: string; page: number; color: string }
  | { kind: "math"; key: string; latex: string }
  | { kind: "contents"; key: string; headings: readonly Heading[] }
  | LinkCardsBlock
  | { kind: "fallback"; key: string; type: FallbackKind; name: string; title: string; pageId: string | null; href: string | null };

export type NumberingType = "1" | "a" | "A" | "i" | "I";

const PAGE_HREF = /^(?:https?:\/\/[^/]+)?\/page\/([0-9a-f-]{36})(?:[/?#].*)?$/i;
/** The end of the web's "Copy link" to a block (apps/web/src/editor/PageEditor.tsx). */
const BLOCK_HASH = /#block-([\w-]+)$/;
const ATTACHMENT_SRC = /^(?:https?:\/\/[^/]+)?\/(?:api\/attachments|file)\/([A-Za-z0-9-]{1,64})(?:[?#].*)?$/;

const isColor = (value: unknown): value is BlockColor => typeof value === "string" && (blockColors as readonly string[]).includes(value);
const string = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);
const level = (value: unknown): 1 | 2 | 3 | null => (value === 1 || value === 2 || value === 3 ? value : null);
const positive = (value: unknown, fallback: number) => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback);

/** The block colour attribute: "red" colours the text, "red-bg" the background. */
export function blockColor(value: unknown): { color?: BlockColor; background?: BlockColor } {
  if (isColor(value)) return { color: value };
  if (typeof value === "string" && value.endsWith("-bg") && isColor(value.slice(0, -3))) return { background: value.slice(0, -3) as BlockColor };
  return {};
}

/** A link's target, or null when it could run code or goes nowhere. */
export function linkTarget(href: unknown): LinkTarget | null {
  const safe = safeHref(href);
  if (!safe) return null;
  const page = PAGE_HREF.exec(safe);
  if (page) {
    const block = BLOCK_HASH.exec(safe)?.[1];
    return { kind: "page", pageId: page[1]!.toLowerCase(), ...(block && { block }) };
  }
  if (itemKeyOf(safe) !== undefined) return { kind: "item", href: safe };
  return /^(?:https?:|mailto:|tel:)/i.test(safe) ? { kind: "web", href: safe } : null;
}

/** An image of this server's attachments: its ID, read from the downloads. */
export function attachmentIdOf(src: unknown): string | null {
  return typeof src === "string" ? (ATTACHMENT_SRC.exec(src.trim())?.[1] ?? null) : null;
}

function crop(value: unknown): ImageCrop | null {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object") return null;
  const { x, y, w, h, r } = v as Record<string, unknown>;
  const ok = [x, y, w, h, r].every((n) => typeof n === "number" && Number.isFinite(n));
  if (!ok) return null;
  const c = { x, y, w, h, r } as ImageCrop;
  if (c.w <= 0 || c.h <= 0 || c.r <= 0 || c.x < 0 || c.y < 0 || c.x + c.w > 1.001 || c.y + c.h > 1.001) return null;
  // The whole image needs no crop.
  return c.x < 0.001 && c.y < 0.001 && c.w > 0.999 && c.h > 0.999 ? null : c;
}

/** Code language names as the web's menu shows them: apps/web/src/editor/codeLanguages.ts `CODE_LANGUAGES`. */
const codeLanguages: Record<string, string> = {
  bash: "Bash / Shell",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  dart: "Dart",
  diff: "Diff",
  dockerfile: "Dockerfile",
  elixir: "Elixir",
  go: "Go",
  graphql: "GraphQL",
  haskell: "Haskell",
  xml: "HTML / XML",
  ini: "INI / TOML",
  java: "Java",
  javascript: "JavaScript",
  json: "JSON",
  kotlin: "Kotlin",
  latex: "LaTeX",
  lua: "Lua",
  makefile: "Makefile",
  markdown: "Markdown",
  objectivec: "Objective-C",
  perl: "Perl",
  php: "PHP",
  powershell: "PowerShell",
  python: "Python",
  r: "R",
  ruby: "Ruby",
  rust: "Rust",
  scala: "Scala",
  scss: "SCSS",
  sql: "SQL",
  swift: "Swift",
  typescript: "TypeScript",
  yaml: "YAML",
  mermaid: "Mermaid",
};

/** The label of a code block's language; null for plain text. A page can name any: `__proto__` is a word like another. */
export function codeLanguageLabel(language: string | null): string | null {
  if (!language || language === "plaintext") return null;
  return Object.hasOwn(codeLanguages, language) ? codeLanguages[language]! : language;
}

/**
 * What a page is called for this reader: null for one that is gone or not for them, undefined while that is being looked
 * up, and false where neither this iPad nor the server can say, as without a connection.
 */
export type PageTitles = (pageId: string) => string | null | undefined | false;
/** The key and status of an item a text links to. */
export type PageItems = (pageId: string) => ItemMark | undefined;

/**
 * What a link to a page is shown as: the title this iPad has for the page, after the key of an item, or that it has none. A
 * link that names no page keeps its words.
 */
export function pageLinkLabel(
  { pageId, title }: { pageId: string | null; title: string },
  pageTitle: PageTitles | undefined,
  t: (key: "common.untitled" | "page.notFound" | "mobileItem.notHere") => string,
  pageItem?: PageItems,
): string {
  if (!pageId && title.trim()) return title.trim();
  const current = pageId ? pageTitle?.(pageId) : null;
  if (current === undefined) return "…";
  if (current === false) return t("mobileItem.notHere");
  const key = current !== null && pageId ? pageItem?.(pageId)?.key : undefined;
  if (key) return `${key} ${current!.trim() || t("common.untitled")}`;
  return current === null ? `🔒 ${t("page.notFound")}` : current.trim() || t("common.untitled");
}

/** A link to an item as VoiceOver reads it: the key, the title and the status. */
export const itemSpoken = ({ key, status }: ItemMark, title: string) => [spokenKey(key), title, status?.name].filter(Boolean).join(", ");

/**
 * Plain text of inline content, for labels, summaries and the table of contents. `pageLabel`: what a link to a page is
 * shown as. The table of contents leaves it out, as on the web.
 */
export function proseText(prose: Prose, pageLabel?: (link: Extract<Span, { kind: "page" }>) => string): string {
  return prose.spans
    .map((span) => {
      switch (span.kind) {
        case "text":
          return span.text;
        case "break":
          return "\n";
        case "page":
          return pageLabel ? pageLabel(span) : span.title;
        case "user":
          return "@" + span.name;
        case "date":
          return span.date;
        case "chip":
          return span.title || span.href;
        case "math":
          return span.latex;
        case "unknown":
          return span.text;
      }
    })
    .join("");
}

function nodeText(node: ProseMirrorNode): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  return (node.content ?? []).map(nodeText).join("");
}

export function readSpans(nodes: readonly ProseMirrorNode[] | undefined): Span[] {
  const spans: Span[] = [];
  for (const node of nodes ?? []) {
    const attrs = node.attrs ?? {};
    switch (node.type) {
      case "text": {
        if (!node.text) break;
        const span: Extract<Span, { kind: "text" }> = { kind: "text", text: node.text };
        const unknown: string[] = [];
        for (const mark of node.marks ?? []) {
          const markAttrs = mark.attrs ?? {};
          switch (mark.type) {
            case "bold":
            case "italic":
            case "underline":
            case "strike":
            case "code":
              span[mark.type] = true;
              break;
            case "textColor":
              if (isColor(markAttrs.color)) span.color = markAttrs.color;
              break;
            case "highlight": {
              // The web stores "yellow" and draws "yellow-bg"; an older value may already carry the suffix.
              const color = string(markAttrs.color, "yellow").replace(/-bg$/, "");
              span.highlight = isColor(color) ? color : "yellow";
              break;
            }
            case "link": {
              const target = linkTarget(markAttrs.href);
              if (target) span.link = target;
              break;
            }
            default:
              unknown.push(mark.type);
          }
        }
        if (unknown.length) span.unknownMarks = unknown;
        spans.push(span);
        break;
      }
      case "hardBreak":
        spans.push({ kind: "break" });
        break;
      case "pageLink":
      case "pageMention":
        // The title of the page a link leads to is never taken from the text: this iPad looks it up.
        if (typeof attrs.pageId === "string" && attrs.pageId) spans.push({ kind: "page", pageId: attrs.pageId, title: "" });
        else spans.push({ kind: "page", pageId: null, title: string(attrs.title) });
        break;
      case "userMention":
        spans.push({ kind: "user", name: string(attrs.name) });
        break;
      case "dateMention":
        if (typeof attrs.date === "string" && attrs.date) spans.push({ kind: "date", date: attrs.date, reminder: typeof attrs.reminder === "number" });
        break;
      case "linkChip": {
        const href = safeHref(attrs.href);
        if (href) spans.push({ kind: "chip", href, title: string(attrs.title) });
        else if (attrs.title) spans.push({ kind: "text", text: string(attrs.title) });
        break;
      }
      case "mathInline":
        spans.push({ kind: "math", latex: string(attrs.latex) });
        break;
      default:
        spans.push({ kind: "unknown", name: node.type, text: nodeText(node) });
    }
  }
  return spans;
}

function prose(node: ProseMirrorNode): Prose {
  const attrs = node.attrs ?? {};
  const align = attrs.textAlign;
  return {
    spans: readSpans(node.content),
    ...(align === "center" || align === "right" || align === "justify" ? { align } : {}),
    ...blockColor(attrs.color),
  };
}

const numbering = (value: unknown): NumberingType => (value === "a" || value === "A" || value === "i" || value === "I" ? value : "1");

/** The marker of the item at `index` (zero-based) of an ordered list, as the web's `list-style-type` draws it. */
export function listMarker(type: NumberingType, value: number): string {
  if (type === "a" || type === "A") {
    let n = Math.max(1, value);
    let out = "";
    while (n > 0) {
      n--;
      out = String.fromCharCode(97 + (n % 26)) + out;
      n = Math.floor(n / 26);
    }
    return (type === "A" ? out.toUpperCase() : out) + ".";
  }
  if (type === "i" || type === "I") {
    if (value <= 0 || value >= 4000) return value + ".";
    const numerals: [number, string][] = [
      [1000, "m"],
      [900, "cm"],
      [500, "d"],
      [400, "cd"],
      [100, "c"],
      [90, "xc"],
      [50, "l"],
      [40, "xl"],
      [10, "x"],
      [9, "ix"],
      [5, "v"],
      [4, "iv"],
      [1, "i"],
    ];
    let n = value;
    let out = "";
    for (const [amount, numeral] of numerals) {
      while (n >= amount) {
        out += numeral;
        n -= amount;
      }
    }
    return (type === "I" ? out.toUpperCase() : out) + ".";
  }
  return value + ".";
}

const fallbackKinds: Record<string, FallbackKind> = {
  calendarBlock: "calendar",
  syncedBlock: "synced",
  buttonBlock: "button",
  video: "video",
  drawing: "drawing",
  fileAttachment: "file",
  tasksList: "widget",
  upcomingEvents: "widget",
  databaseRows: "widget",
  chart: "widget",
  progressBar: "widget",
  countdown: "widget",
  pomodoro: "widget",
  habitTracker: "widget",
  clock: "widget",
  weather: "widget",
  quoteOfDay: "widget",
  imageCarousel: "widget",
  recentPages: "widget",
  favoritesList: "widget",
};

function fallback(node: ProseMirrorNode, key: string): ReadBlock {
  const attrs = node.attrs ?? {};
  if (node.type === "databaseBlock") {
    const pageId = typeof attrs.pageId === "string" ? attrs.pageId : null;
    return { kind: "fallback", key, type: attrs.linked === true ? "linkedDatabase" : "database", name: node.type, title: "", pageId, href: null };
  }
  if (node.type === "syncedBlock") {
    const pageId = typeof attrs.sourceId === "string" ? attrs.sourceId : null;
    return { kind: "fallback", key, type: "synced", name: node.type, title: "", pageId, href: null };
  }
  if (node.type === "fileAttachment") {
    const url = string(attrs.url);
    const page = PAGE_HREF.exec(url);
    return {
      kind: "fallback",
      key,
      type: "file",
      name: node.type,
      title: string(attrs.name, "file"),
      pageId: page ? page[1]!.toLowerCase() : null,
      href: null,
    };
  }
  if (node.type === "buttonBlock") {
    const config = attrs.config && typeof attrs.config === "object" ? (attrs.config as Record<string, unknown>) : {};
    return { kind: "fallback", key, type: "button", name: node.type, title: string(config.label), pageId: null, href: null };
  }
  if (node.type === "video") {
    const href = safeHref(attrs.src);
    return { kind: "fallback", key, type: "video", name: node.type, title: "", pageId: null, href: href && /^https?:/i.test(href) ? href : null };
  }
  const type = Object.hasOwn(fallbackKinds, node.type) ? fallbackKinds[node.type]! : node.type.startsWith("plugin_") ? "plugin" : "unknown";
  return { kind: "fallback", key, type, name: node.type, title: type === "widget" ? string(attrs.label) || string(attrs.name) : "", pageId: null, href: null };
}

/** `headings` fills as the page is read, `contents` is what its contents blocks list: the same, unless they were given. */
type Context = { issuer?: string; headings: Heading[]; contents: readonly Heading[] };

/** A heading for the page's contents, which lists no blank one, as on the web. */
function list(context: Context, key: string, level: Heading["level"], prose: Prose) {
  const text = proseText(prose);
  if (text.trim()) context.headings.push({ key, level, text });
}

function keyOf(node: ProseMirrorNode, path: string) {
  const id = node.attrs?.blockId ?? node.attrs?.id;
  // Two blocks can share an ID after a copy; the path keeps the key unique.
  return typeof id === "string" && id ? `${path}:${id}` : path;
}

function children(nodes: readonly ProseMirrorNode[] | undefined, path: string, context: Context): ReadBlock[] {
  return (nodes ?? []).map((node, index) => block(node, `${path}.${index}`, context));
}

function block(node: ProseMirrorNode, path: string, context: Context): ReadBlock {
  const key = keyOf(node, path);
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case "paragraph":
      return { kind: "paragraph", key, prose: prose(node) };
    case "heading": {
      const value = { kind: "heading" as const, key, level: level(attrs.level) ?? 1, prose: prose(node) };
      list(context, key, value.level, value.prose);
      return value;
    }
    case "bulletList":
    case "orderedList":
    case "taskList": {
      const style: ListStyle = node.type === "bulletList" ? "bullet" : node.type === "orderedList" ? "ordered" : "task";
      return {
        kind: "list",
        key,
        style,
        start: typeof attrs.start === "number" && Number.isSafeInteger(attrs.start) ? attrs.start : 1,
        numbering: numbering(attrs.type),
        items: (node.content ?? []).map((item, index) => {
          const itemPath = `${path}.${index}`;
          return {
            key: keyOf(item, itemPath),
            ...(style === "task" ? { checked: item.attrs?.checked === true } : {}),
            ...blockColor(item.attrs?.color),
            children: children(item.content, itemPath, context),
          };
        }),
      };
    }
    case "blockquote":
      return { kind: "quote", key, ...blockColor(attrs.color), children: children(node.content, path, context) };
    case "callout":
      return { kind: "callout", key, emoji: string(attrs.emoji, "💡"), ...blockColor(attrs.color), children: children(node.content, path, context) };
    case "codeBlock":
      return {
        kind: "code",
        key,
        language: typeof attrs.language === "string" && attrs.language ? attrs.language : null,
        text: nodeText(node),
        wrap: attrs.wrap === true,
      };
    case "horizontalRule":
      return { kind: "divider", key };
    case "image": {
      const src = string(attrs.src).trim();
      const width = typeof attrs.width === "number" && Number.isFinite(attrs.width) && attrs.width >= 48 ? Math.round(attrs.width) : null;
      return {
        kind: "image",
        key,
        ...imageSource(src, context.issuer),
        alt: string(attrs.alt),
        caption: string(attrs.caption),
        width,
        align: attrs.align === "center" || attrs.align === "right" ? attrs.align : "left",
        crop: crop(attrs.crop),
      };
    }
    case "table":
      return {
        kind: "table",
        key,
        rows: (node.content ?? []).map((row, rowIndex) => {
          const rowPath = `${path}.${rowIndex}`;
          return {
            key: keyOf(row, rowPath),
            cells: (row.content ?? []).map((cell, cellIndex) => {
              const cellPath = `${rowPath}.${cellIndex}`;
              const widths = Array.isArray(cell.attrs?.colwidth) ? (cell.attrs.colwidth as unknown[]) : [];
              const width = widths.reduce<number>((sum, value) => sum + (typeof value === "number" && value > 0 ? value : 0), 0);
              const background = blockColor(cell.attrs?.color).background;
              return {
                key: keyOf(cell, cellPath),
                header: cell.type === "tableHeader",
                colspan: positive(cell.attrs?.colspan, 1),
                rowspan: positive(cell.attrs?.rowspan, 1),
                ...(width > 0 ? { width } : {}),
                ...(background ? { background } : {}),
                children: children(cell.content, cellPath, context),
              };
            }),
          };
        }),
      };
    case "details": {
      const summary = node.content?.find(({ type }) => type === "detailsSummary");
      const content = node.content?.find(({ type }) => type === "detailsContent");
      const title: Prose = summary ? prose(summary) : { spans: [] };
      const heading = level(attrs.level);
      if (heading) list(context, key, heading, title);
      return {
        kind: "toggle",
        key,
        level: heading,
        ...blockColor(attrs.color),
        summary: title,
        children: children(content?.content, `${path}.c`, context),
      };
    }
    case "columns":
      return {
        kind: "columns",
        key,
        columns: (node.content ?? []).map((column, index) => {
          const columnPath = `${path}.${index}`;
          const width = column.attrs?.width;
          return {
            key: keyOf(column, columnPath),
            width: typeof width === "number" && width > 0 && width <= 1 ? width : null,
            children: children(column.content, columnPath, context),
          };
        }),
      };
    case "tabsBlock":
      return {
        kind: "tabs",
        key,
        tabs: (node.content ?? []).map((panel, index) => {
          const panelPath = `${path}.${index}`;
          return { key: keyOf(panel, panelPath), title: string(panel.attrs?.title), children: children(panel.content, panelPath, context) };
        }),
      };
    case "fileQuote":
      return {
        kind: "fileQuote",
        key,
        quote: string(attrs.quote),
        page: typeof attrs.page === "number" ? attrs.page : 0,
        color: string(attrs.color, "yellow"),
      };
    case "mathBlock":
      return { kind: "math", key, latex: string(attrs.latex) };
    case "tableOfContents":
      return { kind: "contents", key, headings: context.contents };
    case "linkCards":
      return readLinkCards(attrs.cards, key, context.issuer);
    default:
      return fallback(node, key);
  }
}

/**
 * The blocks of a Document, from its TipTap JSON (`{ type: "doc", content }`). Its contents blocks list every heading
 * of the page, before and after them: those of `doc`, or `headings` when `doc` is only a part of the page.
 */
export function readBlocks(doc: ProseMirrorNode | undefined, issuer?: string, headings?: readonly Heading[]): ReadBlock[] {
  const found: Heading[] = [];
  return children(doc?.content, "b", { issuer, headings: found, contents: headings ?? found });
}

/** The heading a node is in the page's contents: a heading or a toggle heading, unless it is blank. */
export function readHeading(node: ProseMirrorNode): Omit<Heading, "key"> | undefined {
  const context: Context = { headings: [], contents: [] };
  block(node, "b", context);
  const [first] = context.headings;
  return first && { level: first.level, text: first.text };
}

/** The path of a block, a list item, a cell or a tab in the page: its key without the ID that can follow it. */
export const pathOf = (key: string) => key.split(":", 1)[0]!;

/** Every attachment an image of the Document shows, so a reader can ask for them all at once. */
export function imageAttachments(blocks: readonly ReadBlock[], found = new Set<string>()): Set<string> {
  for (const item of blocks) {
    switch (item.kind) {
      case "linkCards":
        for (const card of item.cards) if (card.attachmentId) found.add(card.attachmentId);
        break;
      case "image":
        if (item.attachmentId) found.add(item.attachmentId);
        break;
      case "list":
        item.items.forEach((entry) => imageAttachments(entry.children, found));
        break;
      case "quote":
      case "callout":
      case "toggle":
        imageAttachments(item.children, found);
        break;
      case "table":
        item.rows.forEach((row) => row.cells.forEach((cell) => imageAttachments(cell.children, found)));
        break;
      case "columns":
        item.columns.forEach((column) => imageAttachments(column.children, found));
        break;
      case "tabs":
        item.tabs.forEach((tab) => imageAttachments(tab.children, found));
        break;
    }
  }
  return found;
}

import { randomUUID } from "node:crypto";
import { HTMLElement, TextNode, type Node } from "node-html-parser";
import { MAX_TAB_TITLE, safeHref } from "@nibloft/shared";
import type { ProseMirrorNode } from "./collab.js";
import { readHtml } from "./html-tree.js";
import { fitContent, passageOf, type Simplified } from "./import-fit.js";
import type { ImportedFile, MarkdownLinks } from "./markdown-in.js";

type Mark = { type: string; attrs?: Record<string, unknown> };

const SAFE_URL = /^(https?:\/\/|mailto:|\/api\/attachments\/)/i;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/;
const VIDEO_TYPES = /^video\/(mp4|webm)$/;
const MEDIA_TYPES = new Set(["image", "video", "fileAttachment"]);
const INLINE_TYPES = new Set(["text", "hardBreak", "pageLink", "mathInline"]);

export interface HtmlInOptions {
  links?: MarkdownLinks;
  /** An image held in the page itself ("data:" address, as Word documents give them): copied as a file of the page. */
  dataFile?: (mimeType: string, data: Buffer) => ImportedFile | null;
  /** Titles of the pages linked to so far, for text taken out of the content: a link holds only the id of its page. */
  titles?: ReadonlyMap<string, string>;
  /** Something left out or changed, for the report: "embed", "form"… */
  note?: (what: string, info?: string) => void;
  /** A passage kept as plain text, for the report. */
  simplified?: Simplified;
  /** The page's title when it is known otherwise (a Word document's file name): a first heading is left out only when it repeats it. */
  title?: string;
}

export interface HtmlPage {
  doc: ProseMirrorNode;
  /** The page's title: the "page-title" heading other tools export, the <title>, or the first heading (then left out of the content). */
  title: string;
  /** An emoji shown as the page's icon in the export. */
  icon: string | null;
}

const MARK_TAGS: Record<string, string> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  cite: "italic",
  dfn: "italic",
  u: "underline",
  ins: "underline",
  s: "strike",
  del: "strike",
  strike: "strike",
};
const CODE_TAGS = new Set(["code", "kbd", "samp", "tt"]);
const DROPPED = new Set([
  "script",
  "style",
  "head",
  "title",
  "meta",
  "link",
  "noscript",
  "template",
  "svg",
  "object",
  "button",
  "select",
  "textarea",
  "input",
  "canvas",
  "map",
]);

const linkMark = (href: string): Mark => ({ type: "link", attrs: { href, target: "_blank", rel: "noopener noreferrer nofollow", class: null } });
const hasClass = (el: HTMLElement, name: string) => el.classList.contains(name);

/** An HTML page (another tool's export, a saved web page, a Word document once converted) as the editor's JSON. */
export function parseHtml(html: string, options: HtmlInOptions = {}): HtmlPage {
  const { links } = options;
  const titles = new Map<string, string>();
  const page = (target: string, wiki: boolean) => {
    const found = links!.page(target, wiki);
    if (found) titles.set(found.id, found.title);
    return found;
  };
  const o: HtmlInOptions = links ? { ...options, titles, links: { ...links, page } } : options;
  const root = readHtml(html, (text) => o.simplified?.(passageOf(text)));
  const body = root.querySelector("body") ?? root;

  // Other tools' exports put the title and the icon in a header above the content (with the row's properties).
  let title = root.querySelector(".page-title")?.text.trim() ?? "";
  const iconText = root.querySelector(".page-header-icon .icon")?.text.trim() ?? "";
  const icon = iconText && /^\p{Extended_Pictographic}/u.test(iconText) ? iconText.slice(0, 16) : null;
  const header = body.querySelector("header");
  if (header && (title || header.querySelector(".page-header-icon, .properties"))) {
    if (header.querySelector("table.properties")) o.note?.("properties");
    header.remove();
  }
  if (!title) title = root.querySelector("title")?.text.trim() ?? "";

  let content = toBlocks(convert(body.childNodes, [], o));
  // The first heading repeats the title: left out (or taken as the title when there is none).
  const first = content[0];
  if (o.title !== undefined) {
    if (first?.type === "heading" && plain(first, titles).trim() === o.title.trim()) content = content.slice(1);
    title = o.title;
  } else if (first?.type === "heading" && (first.attrs?.level === 1 || !title)) {
    const text = plain(first, titles);
    if (!title || text === title) {
      title ||= text;
      content = content.slice(1);
    }
  }
  return { doc: fitContent({ type: "doc", content }, o.simplified), title: title.slice(0, 500), icon };
}

/** The text of a heading, with the titles of the pages it links to. */
function plain(n: ProseMirrorNode, titles?: ReadonlyMap<string, string>): string {
  if (n.type === "text") return n.text ?? "";
  if (n.type === "pageLink") return titles?.get(String(n.attrs?.pageId)) ?? "";
  return (n.content ?? []).map((child) => plain(child, titles)).join("");
}

/** Text of an element as written (spaces and lines kept), for code. */
const rawText = (el: HTMLElement) => el.text.replace(/\r\n?/g, "\n").replace(/\n$/, "");

/** Marks set by inline styles, as in pages saved from online editors (bold or italic spans). */
function styleMarks(el: HTMLElement): Mark[] {
  const style = (el.getAttribute("style") ?? "").toLowerCase();
  if (!style) return [];
  const out: Mark[] = [];
  const weight = /font-weight\s*:\s*(\w+)/.exec(style)?.[1];
  if (weight && (weight === "bold" || weight === "bolder" || Number(weight) >= 600)) out.push({ type: "bold" });
  if (/font-style\s*:\s*italic/.test(style)) out.push({ type: "italic" });
  const decorations = style.split(";").flatMap((d) => (d.slice(0, d.indexOf(":") + 1).includes("text-decoration") ? [d.slice(d.indexOf(":"))] : []));
  if (decorations.some((d) => d.includes("underline"))) out.push({ type: "underline" });
  if (decorations.some((d) => d.includes("line-through"))) out.push({ type: "strike" });
  return out;
}

const withMarks = (marks: Mark[], more: Mark[]) => [...marks, ...more.filter((m) => !marks.some((x) => x.type === m.type))];

/** Nodes as a mix of inline nodes and blocks; toBlocks and toInline sort them out where they land. */
function convert(nodes: Node[], marks: Mark[], o: HtmlInOptions): ProseMirrorNode[] {
  const out: ProseMirrorNode[] = [];
  for (const node of nodes) {
    if (node instanceof TextNode) {
      const value = node.text.replace(/[\s ]+/g, (s) => (s.includes(" ") && !/[\t\n\r]/.test(s) ? s.replace(/[^ ]/g, " ") : " "));
      if (value) out.push(marks.length ? { type: "text", text: value, marks } : { type: "text", text: value });
      continue;
    }
    if (!(node instanceof HTMLElement)) continue;
    // Not as arguments of one call, which takes only so many.
    for (const n of element(node, marks, o)) out.push(n);
  }
  return out;
}

function element(el: HTMLElement, marks: Mark[], o: HtmlInOptions): ProseMirrorNode[] {
  const tag = el.rawTagName?.toLowerCase() ?? "";
  const children = (m = marks) => convert(el.childNodes, m, o);
  const blocks = () => toBlocks(children(marks.filter((m) => m.type === "link")));
  if (DROPPED.has(tag)) {
    if (tag === "input" || tag === "button" || tag === "select" || tag === "textarea") return [];
    return [];
  }
  // An equation drawn by KaTeX (other tools' HTML exports, pages saved from the web): its LaTeX is kept beside the drawing.
  if (hasClass(el, "katex") || hasClass(el, "katex-display") || (tag === "math" && el.querySelector("annotation"))) return equation(el);
  if (MARK_TAGS[tag]) return children(withMarks(marks, [{ type: MARK_TAGS[tag]! }]));
  if (CODE_TAGS.has(tag) && !(el.parentNode instanceof HTMLElement && el.parentNode.rawTagName?.toLowerCase() === "pre")) {
    const value = el.text.replace(/\s+/g, " ");
    return value ? [{ type: "text", text: value, marks: [...marks, { type: "code" }] }] : [];
  }
  switch (tag) {
    case "br":
      return [{ type: "hardBreak" }];
    case "span":
    case "font":
    case "mark":
    case "small":
    case "big":
    case "sub":
    case "sup":
    case "abbr":
    case "time":
    case "label":
    case "q":
    case "bdi":
    case "bdo":
    case "data":
    case "var":
      return children(withMarks(marks, styleMarks(el)));
    case "a":
      return anchor(el, marks, o);
    case "img":
      return image(el.getAttribute("src") ?? "", el.getAttribute("alt") ?? "", o);
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const inside = children();
      const content = toInline(inside);
      const media = mediaIn(inside);
      const heading = { type: "heading", attrs: { level: Math.min(3, Number(tag[1])) }, ...(content.length ? { content } : {}) };
      return content.length || !media.length ? [heading, ...media] : media;
    }
    case "ul":
    case "ol":
    case "menu":
      return list(el, tag === "ol", o);
    case "blockquote": {
      const content = blocks();
      return [{ type: "blockquote", content: content.length ? content : [{ type: "paragraph" }] }];
    }
    case "pre": {
      const code = el.querySelector("code");
      const cls = `${code?.getAttribute("class") ?? ""} ${el.getAttribute("class") ?? ""}`;
      const language = /(?:language|lang)-([\w+#-]+)/.exec(cls)?.[1] ?? null;
      const value = rawText(el);
      return [{ type: "codeBlock", attrs: { language }, ...(value ? { content: [{ type: "text", text: value }] } : {}) }];
    }
    case "hr":
      return [{ type: "horizontalRule" }];
    case "table":
      return table(el, o);
    case "details": {
      const summary = el.childNodes.find((c): c is HTMLElement => c instanceof HTMLElement && c.rawTagName?.toLowerCase() === "summary");
      const rest = el.childNodes.filter((c) => c !== summary);
      const shown = summary ? convert(summary.childNodes, [], o) : [];
      const title = toInline(shown);
      const content = [...mediaIn(shown), ...toBlocks(convert(rest, [], o))];
      return [
        {
          type: "details",
          content: [
            { type: "detailsSummary", ...(title.length ? { content: title } : {}) },
            { type: "detailsContent", content: content.length ? content : [{ type: "paragraph" }] },
          ],
        },
      ];
    }
    case "figure":
      return figure(el, o);
    case "dt":
      return toBlocks(children(withMarks(marks, [{ type: "bold" }])));
    case "video":
    case "audio":
    case "source": {
      const src = el.getAttribute("src") ?? el.querySelector("source")?.getAttribute("src") ?? "";
      return media(src, o);
    }
    case "iframe":
    case "embed": {
      const src = el.getAttribute("src") ?? "";
      o.note?.("embed", src);
      const href = safeHref(src);
      return href ? [{ type: "paragraph", content: [{ type: "text", text: href, marks: [linkMark(href)] }] }] : [];
    }
    case "form":
    case "nav":
      o.note?.(tag === "form" ? "form" : "navigation");
      return [];
    case "div":
      if (hasClass(el, "column-list")) return columns(el, o);
      if (el.hasAttribute("data-tabs-block")) return tabs(el, o);
      if (hasClass(el, "indented")) return blocks();
      return blocks();
    default:
      // div, section, article, p, header, footer, main, aside, center, address, dd…: their content as blocks.
      return blocks();
  }
}

/** An equation of KaTeX or MathML, from the LaTeX it keeps in an <annotation>: a block when it is shown on its own. */
function equation(el: HTMLElement): ProseMirrorNode[] {
  const annotation = el.querySelectorAll("annotation").find((a) => /tex/i.test(a.getAttribute("encoding") ?? ""));
  const latex = (annotation?.text ?? "").trim();
  if (!latex) return [{ type: "text", text: el.text.replace(/\s+/g, " ") }].filter((n) => n.text.trim());
  const display =
    hasClass(el, "katex-display") ||
    el.getAttribute("display") === "block" ||
    !!el.closest(".katex-display") ||
    !!el.closest("figure.equation") ||
    !!el.querySelector("math[display=block]");
  return [{ type: display ? "mathBlock" : "mathInline", attrs: { latex } }];
}

function anchor(el: HTMLElement, marks: Mark[], o: HtmlInOptions): ProseMirrorNode[] {
  const href = (el.getAttribute("href") ?? "").trim();
  if (!href || href.startsWith("#") || /^(javascript|data|vbscript):/i.test(href)) return convert(el.childNodes, marks, o);
  const safe = safeHref(href);
  const linkMarks = (url: string) => [...marks.filter((m) => m.type !== "link"), linkMark(url)];
  if (safe && SAFE_URL.test(safe)) return convert(el.childNodes, linkMarks(safe), o);
  // A link to another file of the import.
  const page = o.links?.page(href, false);
  if (page) {
    const images = convert(el.childNodes, [], o).filter((n) => n.type === "image");
    return [{ type: "pageLink", attrs: { pageId: page.id } }, ...images];
  }
  const file = o.links?.file(href, false);
  if (file) {
    const inner = convert(el.childNodes, linkMarks(file.url), o);
    return inner.length ? inner : [{ type: "text", text: file.name, marks: [linkMark(file.url)] }];
  }
  return convert(el.childNodes, safe ? linkMarks(safe) : marks, o);
}

/** A file of the import as a block: an image, a video, or the file. */
function fileBlock(file: ImportedFile, alt = ""): ProseMirrorNode {
  if (IMAGE_TYPES.test(file.mimeType)) return { type: "image", attrs: { src: file.url, alt: alt || null } };
  if (VIDEO_TYPES.test(file.mimeType)) return { type: "video", attrs: { src: file.url } };
  return { type: "fileAttachment", attrs: { url: file.url, name: file.name, size: file.size, mimeType: file.mimeType } };
}

function image(src: string, alt: string, o: HtmlInOptions): ProseMirrorNode[] {
  src = src.trim();
  if (!src) return [];
  if (/^https?:\/\//i.test(src)) return [{ type: "image", attrs: { src, alt: alt || null } }];
  const data = /^data:([\w./+-]+);base64,(.*)$/s.exec(src);
  if (data) {
    const file = o.dataFile?.(data[1]!.toLowerCase(), Buffer.from(data[2]!, "base64"));
    return file ? [fileBlock(file, alt)] : [];
  }
  if (SAFE_URL.test(src)) return [{ type: "image", attrs: { src, alt: alt || null } }];
  const file = o.links?.file(src, false);
  if (file) return [fileBlock(file, alt)];
  // A picture missing from the import: its description, as browsers show it.
  return alt.trim() ? [{ type: "text", text: alt.trim() }] : [];
}

function media(src: string, o: HtmlInOptions): ProseMirrorNode[] {
  src = src.trim();
  if (!src) return [];
  const href = safeHref(src);
  if (href && /^https?:\/\//i.test(href)) return [{ type: "paragraph", content: [{ type: "text", text: href, marks: [linkMark(href)] }] }];
  const file = SAFE_URL.test(src) ? null : o.links?.file(src, false);
  return file ? [fileBlock(file)] : [];
}

const isCheckbox = (n: Node) => n instanceof HTMLElement && n.rawTagName === "input" && n.getAttribute("type") === "checkbox";

/** The checkbox of a to-do: first in its item, or in a label or a paragraph there. */
function checkboxOf(li: HTMLElement): HTMLElement | undefined {
  for (const child of li.childNodes) {
    if (!(child instanceof HTMLElement)) continue;
    if (isCheckbox(child) || (child.rawTagName === "div" && hasClass(child, "checkbox"))) return child;
    const inside = child.rawTagName === "label" || child.rawTagName === "p" ? child.childNodes.find(isCheckbox) : undefined;
    if (inside) return inside as HTMLElement;
  }
}

function list(el: HTMLElement, ordered: boolean, o: HtmlInOptions): ProseMirrorNode[] {
  const isItem = (c: Node): c is HTMLElement => c instanceof HTMLElement && c.rawTagName?.toLowerCase() === "li";
  const items = el.childNodes.filter(isItem);
  // Toggle lists of other tools' exports hold a <details> per item.
  if (hasClass(el, "toggle")) return el.childNodes.flatMap((c) => toBlocks(convert(isItem(c) ? c.childNodes : [c], [], o)));
  if (!items.length) return toBlocks(convert(el.childNodes, [], o));
  // What stands between the items (a list placed right in the list, as older editors write them) belongs to the one before it.
  const first = el.childNodes.findIndex(isItem);
  const before = toBlocks(convert(el.childNodes.slice(0, first), [], o));
  const after = new Map<HTMLElement, Node[]>();
  let last = items[0]!;
  for (const child of el.childNodes.slice(first)) {
    if (isItem(child)) after.set((last = child), []);
    else after.get(last)!.push(child);
  }
  const task = hasClass(el, "to-do-list") || items.every((li) => checkboxOf(li));
  const out = items.map((li): ProseMirrorNode => {
    let checked = false;
    if (task) {
      const box = checkboxOf(li);
      checked = !!box && (box.hasAttribute("checked") || hasClass(box, "checkbox-on"));
      box?.remove();
    }
    let content = [...toBlocks(convert(li.childNodes, [], o)), ...toBlocks(convert(after.get(li)!, [], o))];
    if (content[0]?.type !== "paragraph") content = [{ type: "paragraph" }, ...content];
    return { type: task ? "taskItem" : "listItem", ...(task ? { attrs: { checked } } : {}), content };
  });
  const start = Number.parseInt(el.getAttribute("start") ?? "1", 10);
  return [
    ...before,
    {
      type: task ? "taskList" : ordered ? "orderedList" : "bulletList",
      ...(ordered && !task ? { attrs: { start: Number.isFinite(start) ? start : 1, type: null } } : {}),
      content: out,
    },
  ];
}

/** Cells added to the short rows of a table; past that, its cells are paragraphs (one wide row alone could ask for millions). */
const MAX_ADDED_CELLS = 100_000;

/** The rows in an element: not those of the tables in its cells, so that each is looked for once. */
function rowsIn(node: Node): HTMLElement[] {
  const tag = node instanceof HTMLElement ? node.rawTagName.toLowerCase() : "table";
  if (tag === "table") return [];
  const inside = node.childNodes.flatMap(rowsIn);
  return tag === "tr" ? [node as HTMLElement, ...inside] : inside;
}

function table(el: HTMLElement, o: HtmlInOptions): ProseMirrorNode[] {
  // What a table holds outside its rows, its caption first of all, goes before it.
  const outside: Node[] = [];
  const rows = el.childNodes.flatMap((child) => {
    const own = rowsIn(child);
    if (!own.length) outside.push(child);
    return own;
  });
  const before = toBlocks(convert(outside, [], o));
  if (!rows.length) return before;
  const cells = rows.map((tr) =>
    tr.childNodes.flatMap((child) => {
      const tag = child instanceof HTMLElement ? child.rawTagName.toLowerCase() : "";
      const isCell = tag === "td" || tag === "th";
      // Cells hold paragraphs: lists, tables and other blocks become their lines of text.
      const blocks = tag === "tr" ? [] : toBlocks(convert(isCell ? child.childNodes : [child], [], o)).flatMap(flattenToParagraphs);
      if (!isCell && !blocks.length) return [];
      return [{ header: tag === "th", content: blocks.length ? blocks : [{ type: "paragraph" }] }];
    }),
  );
  const width = cells.reduce((most, r) => Math.max(most, r.length), 1);
  if (cells.reduce((added, r) => added + width - r.length, 0) > MAX_ADDED_CELLS) {
    const content = cells.flatMap((r) => r.flatMap((c) => c.content));
    o.simplified?.(
      passageOf(
        content
          .slice(0, 20)
          .map((block) => plain(block, o.titles))
          .join(" "),
      ),
    );
    return [...before, ...content];
  }
  return [
    ...before,
    {
      type: "table",
      content: cells.map((r) => ({
        type: "tableRow",
        content: Array.from({ length: width }, (_, i) => {
          const c = r[i] ?? { header: false, content: [{ type: "paragraph" }] };
          return { type: c.header ? "tableHeader" : "tableCell", attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: c.content };
        }),
      })),
    },
  ];
}

function flattenToParagraphs(n: ProseMirrorNode): ProseMirrorNode[] {
  if (n.type === "paragraph") return [n];
  if (n.type === "heading") return [{ type: "paragraph", ...(n.content ? { content: n.content } : {}) }];
  if (n.type === "codeBlock") return n.content ? [{ type: "paragraph", content: n.content }] : [];
  if (n.type === "mathBlock") return [{ type: "paragraph", content: [{ type: "mathInline", attrs: n.attrs ?? {} }] }];
  if (MEDIA_TYPES.has(n.type)) return [n];
  return (n.content ?? []).flatMap(flattenToParagraphs);
}

function figure(el: HTMLElement, o: HtmlInOptions): ProseMirrorNode[] {
  if (hasClass(el, "callout")) {
    // An icon, then the text: a callout.
    const divs = el.childNodes.filter((c): c is HTMLElement => c instanceof HTMLElement);
    const iconEl = divs.length > 1 ? divs[0]! : null;
    const emoji = iconEl?.text.trim() ?? "";
    const rest = iconEl ? el.childNodes.filter((c) => c !== iconEl) : el.childNodes;
    const content = toBlocks(convert(rest, [], o));
    return [
      {
        type: "callout",
        attrs: { emoji: /^\p{Extended_Pictographic}/u.test(emoji) ? emoji.slice(0, 16) : iconEl ? "💡" : "" },
        content: content.length ? content : [{ type: "paragraph" }],
      },
    ];
  }
  const direct = (tag: string) => el.childNodes.find((c): c is HTMLElement => c instanceof HTMLElement && c.rawTagName.toLowerCase() === tag);
  const bookmark = direct("a");
  if (bookmark && hasClass(bookmark, "bookmark")) {
    const href = safeHref(bookmark.getAttribute("href"));
    const label = bookmark.querySelector(".bookmark-title")?.text.trim() || href;
    return href ? [{ type: "paragraph", content: [{ type: "text", text: label, marks: [linkMark(href)] }] }] : [];
  }
  const captionEl = direct("figcaption");
  const caption = captionEl?.text.trim() ?? "";
  const content = toBlocks(
    convert(
      el.childNodes.filter((c) => c !== captionEl),
      [],
      o,
    ),
  );
  // The caption describes the figure's image; around anything else, it is a line of text.
  if (content.length === 1 && content[0]!.type === "image") return [{ type: "image", attrs: { ...content[0]!.attrs, alt: caption || content[0]!.attrs?.alt } }];
  return captionEl ? [...content, ...toBlocks(convert(captionEl.childNodes, [], o))] : content;
}

function columns(el: HTMLElement, o: HtmlInOptions): ProseMirrorNode[] {
  const cols = el.childNodes
    .filter((c): c is HTMLElement => c instanceof HTMLElement)
    .map((c) => toBlocks(convert(c.childNodes, [], o)))
    .filter((c) => c.length);
  if (cols.length < 2) return cols.flat();
  return [{ type: "columns", content: cols.map((content) => ({ type: "column", content })) }];
}

/** Tabs as the editor writes them in HTML (tabsBlock.ts): each tab's title in an attribute, and its content. */
function tabs(el: HTMLElement, o: HtmlInOptions): ProseMirrorNode[] {
  const isEl = (c: Node, attr: string): c is HTMLElement => c instanceof HTMLElement && c.hasAttribute(attr);
  const panels = el.childNodes.filter((c): c is HTMLElement => isEl(c, "data-tabs-panel"));
  if (!panels.length) return toBlocks(convert(el.childNodes, [], o));
  return [
    {
      type: "tabsBlock",
      content: panels.map((panel) => {
        const heading = panel.childNodes.find((c) => isEl(c, "data-tabs-title"));
        const content = toBlocks(
          convert(
            panel.childNodes.filter((c) => c !== heading),
            [],
            o,
          ),
        );
        const title = (panel.getAttribute("data-title") ?? heading?.text ?? "").trim().slice(0, MAX_TAB_TITLE);
        return { type: "tabsPanel", attrs: { id: randomUUID(), title }, content: content.length ? content : [{ type: "paragraph" }] };
      }),
    },
  ];
}

/** The images and files among nodes, for where only text goes. */
const mediaIn = (nodes: ProseMirrorNode[]) => nodes.flatMap(flattenToParagraphs).filter((n) => MEDIA_TYPES.has(n.type));

/** Inline content only: blocks inside (an image in a heading) give their text. */
function toInline(nodes: ProseMirrorNode[]): ProseMirrorNode[] {
  const flat = nodes.flatMap((n): ProseMirrorNode[] => (INLINE_TYPES.has(n.type) ? [n] : n.type === "image" ? [] : toInline(n.content ?? [])));
  return trimInline(flat);
}

/** Runs of inline nodes become paragraphs; spaces at their ends go. */
export function toBlocks(nodes: ProseMirrorNode[]): ProseMirrorNode[] {
  const out: ProseMirrorNode[] = [];
  let run: ProseMirrorNode[] = [];
  const flush = () => {
    const content = trimInline(run);
    run = [];
    if (content.length) out.push({ type: "paragraph", content });
  };
  for (const n of nodes) {
    if (INLINE_TYPES.has(n.type)) run.push(n);
    else {
      flush();
      out.push(n);
    }
  }
  flush();
  return out;
}

function trimInline(nodes: ProseMirrorNode[]): ProseMirrorNode[] {
  const out = nodes.map((n) => ({ ...n }));
  // Spaces after a line break or another space go, as browsers show them.
  for (let i = 0; i < out.length; i++) {
    const n = out[i]!;
    if (n.type !== "text") continue;
    const prev = out[i - 1];
    if (!prev || prev.type === "hardBreak" || (prev.type === "text" && /\s$/.test(prev.text ?? ""))) n.text = n.text!.replace(/^ +/, "");
  }
  for (let i = out.length - 1; i >= 0; i--) {
    const n = out[i]!;
    if (n.type === "text") {
      n.text = n.text!.trimEnd();
      if (n.text) break;
    } else break;
  }
  return out.filter((n) => n.type !== "text" || n.text);
}

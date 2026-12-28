import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ProseMirrorNode } from "./collab.js";
import { fitContent, MAX_CONTENT_DEPTH, MAX_LATEX, passageOf, type Simplified } from "./import-fit.js";
import { seeker } from "./scan.js";
import { fileQuoteAttrs, linkCards, MAX_TAB_TITLE, OPTION_COLORS, pageReferenceId, safeHref } from "@nibloft/shared";

type Mark = { type: string; attrs?: Record<string, unknown> };

/** Web addresses and the server's own attachments keep their destination when resolving imports. */
const SAFE_URL = /^(https?:\/\/|mailto:|\/api\/attachments\/)/i;

const text = (value: string, marks: Mark[]): ProseMirrorNode => (marks.length ? { type: "text", text: value, marks } : { type: "text", text: value });

/** A file of an import, once copied to the server. */
export interface ImportedFile {
  url: string;
  name: string;
  size: number;
  mimeType: string;
}

/**
 * Links between the files of an import: relative paths ("Other page.md", "images/a.png") and wiki links ("[[Other page]]").
 * Each returns null for a target outside the import (the importer notes it).
 */
export interface MarkdownLinks {
  page(target: string, wiki: boolean): { id: string; title: string } | null;
  file(target: string, wiki: boolean): ImportedFile | null;
}

/**
 * Markdown written by other tools, read by the import from files: wiki links and embeds ("[[Page]]", "![[image.png]]"),
 * callouts ("> [!note]", or a quote starting with an emoji, as Nibloft exports them), "==highlight==", "<u>underline</u>",
 * "<details>" toggles, tabs ("<!-- tabs -->", as Nibloft exports them), "%%comments%%", and links between the imported
 * files. Left out, Markdown is read as before (API).
 */
export interface MarkdownInOptions {
  links?: MarkdownLinks;
  /** A passage kept as plain text, for the report of an import. */
  simplified?: Simplified;
}

/** `depth`: how many quotes, toggles, tabs or styles the text being read is inside of. */
type Opts = MarkdownInOptions & { extended: boolean; depth?: number };
const BASIC: Opts = { extended: false };
const opts = (o?: MarkdownInOptions): Opts => (o ? { ...o, extended: true } : BASIC);

/** Deeper than this, what is inside is kept as plain text: each level reads its text again. So many quotes pass checkContent. */
const MAX_DEPTH = 47;
const deeper = (o: Opts): Opts => ({ ...o, depth: (o.depth ?? 0) + 1 });

/** "$…$" (Pandoc's rule): no space just inside the dollars, and no digit just after the closing one. */
const INLINE_MATH = /^\$((?:[^\s$\\]|\\.)(?:(?:[^$\\\n]|\\.)*?(?:[^\s$\\]|\\.))?)\$(?![\d$])/;

const linkMark = (href: string): Mark => ({ type: "link", attrs: { href, target: "_blank", rel: "noopener noreferrer nofollow", class: null } });
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/;

/** A link's target as written: "<a b.md>" or "a%20b.md", with its title ("a.md \"Title\"") left out. */
const linkTarget = (raw: string) => raw.trim().replace(/^<(.*)>$/, "$1").replace(/(?<!\s)\s+"[^"]*"$/, "");

/** Inline Markdown: **bold**, *italic*, ~~strike~~, `code`, [links](https://…), and line breaks. */
export function parseInline(src: string, marks: Mark[] = [], options?: MarkdownInOptions): ProseMirrorNode[] {
  return inlineNodes(src, marks, opts(options));
}

/**
 * Where the constructs of a line of Markdown end. Each question is answered from the position of the last one (seeker), so
 * a text with many openings that nothing closes is still read once.
 */
function inlineEnds(src: string) {
  const code = seeker(src, /`/g);
  const comment = seeker(src, /%%/g);
  const underline = seeker(src, /<\/u>/gi);
  const lineBreak = seeker(src, /\n/g);
  const pipe = seeker(src, /\|/g);
  const bracket = seeker(src, /\]/g);
  // The "]" of a label, which may hold "\]"; a "\" at the end of a line stops it.
  const label = seeker(src, /\](?<=(?<!\\)(?:\\\\)*\])|[\n\r\u2028\u2029](?<=(?<!\\)(?:\\\\)*\\.)/gs);
  const angle = seeker(src, />/g);
  const targetEnd = seeker(src, /[)\s]/g);
  const text = seeker(src, /\S/g);
  const quote = seeker(src, /"/g);
  // The end of a style: its marker, right after a character that isn't a space.
  const styles: Record<string, (at: number) => number> = {
    "==": seeker(src, /(?<=\S)==/g),
    "**": seeker(src, /(?<=\S)\*\*/g),
    __: seeker(src, /(?<=\S)__/g),
    "~~": seeker(src, /(?<=\S)~~/g),
    "*": seeker(src, /(?<=\S)\*(?![*_])/g),
    _: seeker(src, /(?<=\S)_(?![*_])/g),
  };
  /** The end of "(address)" or "(address "title")", whose text starts at `at`: the position of its ")", or -1. */
  const target = (at: number, extended: boolean): number => {
    if (extended && src[at] === "<" && src[angle(at) + 1] === ")") return angle(at) + 1;
    const end = targetEnd(at);
    if (end === at || end === Infinity) return -1;
    if (src[end] === ")") return end;
    const opened = text(end);
    if (!extended || src[opened] !== '"') return -1;
    const closed = quote(opened + 1);
    return src[closed + 1] === ")" ? closed + 1 : -1;
  };
  return {
    code: (at: number) => code(at + 1),
    comment: (at: number) => comment(at + 2),
    underline: (at: number) => underline(at + 3),
    /** Whether "[[Page#Heading|shown text]]" starts at `at`, the position of its text. */
    wiki(at: number): boolean {
      const end = bracket(at);
      return src[end + 1] === "]" && end > at && !/[|#]/.test(src[at]!) && lineBreak(at) > end && pipe(at) !== end - 1;
    },
    /** The "]" and ")" of the link whose text starts at `at`, or null. */
    link(at: number, extended: boolean): { label: number; end: number } | null {
      const close = extended ? label(at) : bracket(at);
      if (src[close] !== "]" || src[close + 1] !== "(" || (!extended && close === at)) return null;
      const end = target(close + 2, extended);
      return end < 0 ? null : { label: close, end };
    },
    /** The closing marker of the style opened by `marker` at `at`, or Infinity. */
    style: (marker: string, at: number) => (/\S/.test(src[at + marker.length] ?? " ") ? styles[marker]!(at + marker.length + 1) : Infinity),
  };
}

const STYLES: Record<string, string> = { "**": "bold", __: "bold", "~~": "strike", "*": "italic", _: "italic" };

function inlineNodes(src: string, marks: Mark[], o: Opts): ProseMirrorNode[] {
  if ((o.depth ?? 0) > MAX_DEPTH || !/[\\`$![%=<*_~\n]/.test(src)) return src ? [text(src, marks)] : [];
  const parseInline = (s: string, m: Mark[]) => inlineNodes(s, m, deeper(o));
  const ends = inlineEnds(src);
  const out: ProseMirrorNode[] = [];
  let plain = "";
  const flush = () => {
    if (plain) out.push(text(plain, marks));
    plain = "";
  };
  let i = 0;
  while (i < src.length) {
    const char = src[i]!;
    const starts = (s: string) => src.startsWith(s, i);
    /** The style's marker when it starts here and is closed further on. */
    const styled = (...markers: string[]) => markers.find((s) => starts(s) && ends.style(s, i) !== Infinity);
    let end: number;
    let m: RegExpMatchArray | null;
    let marker: string | undefined;
    let link: { label: number; end: number } | null;
    if (char === "\\" && /[\\`*_~[\]()#>!|$-]/.test(src[i + 1] ?? "")) {
      plain += src[i + 1];
      i += 2;
    } else if (char === "`" && (end = ends.code(i)) > i + 1 && end !== Infinity) {
      flush();
      out.push(text(src.slice(i + 1, end), [...marks, { type: "code" }]));
      i = end + 1;
    } else if (char === "$" && (m = src.slice(i).match(INLINE_MATH))) {
      // $x^2$: an equation in the line. Not "$5 and $10" (no space just inside the "$", no digit just after).
      flush();
      out.push({ type: "mathInline", attrs: { latex: m[1]! } });
      i += m[0].length;
    } else if (o.extended && (starts("[[") || starts("![[")) && ends.wiki(src.indexOf("[[", i) + 2)) {
      // [[Page]], [[Page|shown text]], [[Page#Heading]], ![[file.png]] in a line.
      flush();
      m = src.slice(i).match(/^!?\[\[([^\]|#\n]+(?:#(?=[\]|]))?)(#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/)!;
      const target = m[1]!.trim();
      const label = (m[3] ?? target.split("/").pop()!.replace(/\.md$/i, "")).trim();
      // "[[F# notes]]" is a page of that name when there is one, before a heading of the page "F".
      const page = (m[2] && o.links?.page((m[1]! + m[2]).trim(), true)) || o.links?.page(target, true);
      const file = page ? null : o.links?.file(target, true);
      if (page) out.push({ type: "pageLink", attrs: { pageId: page.id } });
      else if (file) out.push(text(label, [...marks, linkMark(file.url)]));
      else if (label) out.push(text(label, marks));
      i += m[0].length;
    } else if (o.extended && starts("%%") && (end = ends.comment(i)) !== Infinity) {
      // Obsidian's comments are not shown.
      flush();
      i = end + 2;
    } else if (o.extended && styled("==")) {
      // Highlighted text: in yellow once the editor has the highlight mark; until then, the text alone.
      flush();
      end = ends.style("==", i);
      out.push(...parseInline(src.slice(i + 2, end), MARKS.has("highlight") ? [...marks, { type: "highlight", attrs: { color: "yellow" } }] : marks));
      i = end + 2;
    } else if (o.extended && /^<u>$/i.test(src.slice(i, i + 3)) && (end = ends.underline(i)) !== Infinity) {
      flush();
      out.push(...parseInline(src.slice(i + 3, end), [...marks, { type: "underline" }]));
      i = end + 4;
    } else if (o.extended && char === "<" && (m = src.slice(i).match(/^<br\s*\/?>/i))) {
      flush();
      out.push({ type: "hardBreak" });
      i += m[0].length;
    } else if ((char === "[" || (o.extended && starts("!["))) && (link = ends.link(src.indexOf("[", i) + 1, o.extended))) {
      flush();
      const target = src.slice(link.label + 2, link.end);
      const href = o.extended ? linkTarget(target) : target;
      const label = src.slice(src.indexOf("[", i) + 1, link.label);
      const safe = safeHref(href);
      // An image or a link without a text shows its address.
      if (safe && SAFE_URL.test(safe)) out.push(...(label ? parseInline(label, [...marks, linkMark(safe)]) : [text(safe, [...marks, linkMark(safe)])]));
      else {
        // A link to another file of the import.
        const page = o.links?.page(href, false);
        const file = page ? null : o.links?.file(href, false);
        if (page) out.push({ type: "pageLink", attrs: { pageId: page.id } });
        else if (file) out.push(...parseInline(label || file.name, [...marks, linkMark(file.url)]));
        else if (safe && label) out.push(...parseInline(label, [...marks, linkMark(safe)]));
        else if (label) out.push(...parseInline(label, marks));
        else if (href && !href.startsWith("#")) out.push(text(href, marks));
      }
      i = link.end + 1;
    } else if ((marker = styled("**", "__", "~~", "*") ?? (/\w/.test(src[i - 1] ?? "") ? undefined : styled("_")))) {
      flush();
      end = ends.style(marker, i);
      out.push(...parseInline(src.slice(i + marker.length, end), [...marks, { type: STYLES[marker]! }]));
      i = end + marker.length;
    } else if (char === "\n") {
      flush();
      out.push({ type: "hardBreak" });
      i += 1;
    } else {
      plain += char;
      i += 1;
    }
  }
  flush();
  return out;
}

const paragraph = (src: string, o: Opts = BASIC): ProseMirrorNode => {
  const content = inlineNodes(src.trim(), [], o);
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
};

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(\S.*|)$/;

/** "## Title ##": its level and its text, or null when the line isn't a heading. Closing signs follow a space: "# C#" is "C#". */
function headingOf(line: string): { level: number; text: string } | null {
  const mark = /^(#{1,6})\s+/.exec(line);
  if (!mark) return null;
  const rest = line.slice(mark[0].length).trimEnd();
  let end = rest.length;
  while (rest[end - 1] === "#") end--;
  const text = (end && !/\s/.test(rest[end - 1]!) ? rest : rest.slice(0, end)).trimEnd();
  return /^.*$/.test(text) ? { level: mark[1]!.length, text } : null;
}

/** The text of a "# Title" line of a file, which may be the title of its page; null when there is none. */
export function titleHeading(line: string): string | null {
  const heading = headingOf(line.trimStart());
  return heading?.level === 1 ? heading.text.replaceAll("\\#", "#") || null : null;
}

/** Two spaces or a backslash at the end of a line. */
const HARD_BREAK = /(?<! ) {2,}$|\\$/;

/** Cells added to the short rows of a table; past that, its next lines are read as text (a wide header alone could ask for millions). */
const MAX_ADDED_CELLS = 100_000;

/** An image's width, alignment, caption and crop, as the editor keeps them: invalid values are dropped. */
function imageLayout(attrs: Record<string, unknown>) {
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  const crop = attrs.crop as Record<string, unknown> | null | undefined;
  const cropOk =
    !!crop &&
    typeof crop === "object" &&
    ["x", "y", "w", "h", "r"].every((k) => num(crop[k])) &&
    (crop.r as number) > 0 &&
    ["x", "y", "w", "h"].every((k) => (crop[k] as number) >= 0 && (crop[k] as number) <= 1);
  const checked: Record<string, unknown> = {
    width: num(attrs.width) && (attrs.width as number) >= 48 ? Math.round(attrs.width as number) : null,
    align: attrs.align === "center" || attrs.align === "right" ? attrs.align : null,
    caption: typeof attrs.caption === "string" ? attrs.caption.slice(0, 2000) : null,
    crop: cropOk ? { x: crop.x, y: crop.y, w: crop.w, h: crop.h, r: crop.r } : null,
  };
  // Only the ones it was given: images without them stay as they are.
  return Object.fromEntries(Object.entries(checked).filter(([key]) => key in attrs));
}

/** Blocks of Markdown: headings, paragraphs, lists and to-do lists, quotes, code, tables, images, dividers. */
export function parseMarkdown(markdown: string, options?: MarkdownInOptions): ProseMirrorNode {
  const o = opts(options);
  const doc = { type: "doc", content: parseBlocks(markdown.replace(/\r\n?/g, "\n").split("\n"), o) };
  return o.extended ? fitContent(doc, o.simplified) : doc;
}

/** Emoji of Obsidian's (and GitHub's) callout types. */
const CALLOUTS: Record<string, string> = {
  note: "📝", abstract: "📄", summary: "📄", tldr: "📄", info: "ℹ️", todo: "☑️", tip: "💡", hint: "💡", important: "❗",
  success: "✅", check: "✅", done: "✅", question: "❓", help: "❓", faq: "❓", warning: "⚠️", caution: "⚠️", attention: "⚠️",
  failure: "❌", fail: "❌", missing: "❌", danger: "🚫", error: "🚫", bug: "🐛", example: "📋", quote: "💬", cite: "💬",
};
const LEADING_EMOJI = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s+/u;

/** The lines around tabs and before each tab, as Nibloft exports them (markdown.ts). */
const TABS_OPEN = /^\s*<!--\s*tabs\s*-->\s*$/i;
const TABS_CLOSE = /^\s*<!--\s*\/tabs\s*-->\s*$/i;
const TAB = /^\s*<!--\s*tab\s*-->\s*$/i;

/** A tab's attributes: an id of its own unless it has a usable one, and its title as plain text. */
function tabAttrs(attrs: Record<string, unknown> | undefined): { id: string; title: string } {
  const id = typeof attrs?.id === "string" && /^[\w-]{1,64}$/.test(attrs.id) ? attrs.id : randomUUID();
  return { id, title: typeof attrs?.title === "string" ? attrs.title.trim().slice(0, MAX_TAB_TITLE) : "" };
}

/**
 * The tabs between "<!-- tabs -->" and "<!-- /tabs -->" (`lines`, without them): each starts at a "<!-- tab -->" line,
 * and its first line, when it is a heading, is its title. Tabs inside a tab are left to that tab's own reading.
 */
function parseTabs(lines: string[], o: Opts): ProseMirrorNode | null {
  const parts: string[][] = [];
  let depth = 0;
  for (const line of lines) {
    if (TABS_OPEN.test(line)) depth++;
    else if (TABS_CLOSE.test(line)) depth--;
    else if (depth === 0 && TAB.test(line)) {
      parts.push([]);
      continue;
    }
    // Text before the first "<!-- tab -->": a tab of its own.
    if (!parts.length) {
      if (!line.trim()) continue;
      parts.push([]);
    }
    parts.at(-1)!.push(line);
  }
  if (!parts.length) return null;
  return {
    type: "tabsBlock",
    content: parts.map((part) => {
      const first = part.findIndex((l) => l.trim());
      const heading = first >= 0 ? headingOf(part[first]!) : null;
      const title = heading ? heading.text.replace(/\\([\\`*_[\]<>])/g, "$1") : "";
      // A title longer than a tab's stays in its text as well.
      const content = parseBlocks(heading && title.length <= MAX_TAB_TITLE ? part.slice(first + 1) : part, o);
      return { type: "tabsPanel", attrs: tabAttrs({ title }), content: content.length ? content : [{ type: "paragraph" }] };
    }),
  };
}

function parseBlocks(lines: string[], outer: Opts = BASIC): ProseMirrorNode[] {
  if ((outer.depth ?? 0) > MAX_DEPTH) {
    const content = lines.some((l) => l.trim()) ? lines.flatMap((l, i) => [...(i ? [{ type: "hardBreak" }] : []), ...(l ? [text(l, [])] : [])]) : [];
    return content.length ? [{ type: "paragraph", content }] : [];
  }
  const o = deeper(outer);
  const parseInline = (s: string) => inlineNodes(s, [], o);
  const paragraph_ = (s: string) => paragraph(s, o);
  /** An imported file shown as a block (an image, or the file), or a page linked on its own line; null when it is neither. */
  const embedded = (target: string, wiki: boolean, label: string, image: boolean): ProseMirrorNode | null => {
    const raw = wiki ? target : linkTarget(target);
    if (!o.links || SAFE_URL.test(raw)) return null;
    const file = o.links.file(raw, wiki);
    if (file) {
      if (IMAGE_TYPES.test(file.mimeType)) return { type: "image", attrs: { src: file.url, alt: (image ? label : "") || null } };
      return { type: "fileAttachment", attrs: { url: file.url, name: file.name, size: file.size, mimeType: file.mimeType } };
    }
    if (!image && !wiki) return null; // a link to a page alone on its line stays a paragraph with that link
    const page = o.links.page(raw, wiki);
    return page ? { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: page.id } }] } : null;
  };
  const out: ProseMirrorNode[] = [];
  const mathBlockEnd = mathBlockEnds(lines);
  const listLine = listLines(lines);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    let m: RegExpMatchArray | null;
    let mathEnd: number;
    let heading: ReturnType<typeof headingOf>;
    if (!line.trim()) {
      i++;
    } else if ((m = line.trim().match(/^(```|~~~)\s*([\w+#-]*)$/))) {
      const fence = m[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence)) body.push(lines[i++]!);
      i++;
      const code = body.join("\n");
      // ```math, as GitHub writes equations: an equation block.
      if (m[2]!.toLowerCase() === "math") {
        out.push({ type: "mathBlock", attrs: { latex: code.trim() } });
        continue;
      }
      out.push({ type: "codeBlock", attrs: { language: m[2] || null }, ...(code ? { content: [{ type: "text", text: code }] } : {}) });
    } else if (/^\s*\$\$/.test(line) && (mathEnd = mathBlockEnd(i)) >= 0) {
      // $$ … $$, on one line or several: an equation block.
      const body = lines.slice(i, mathEnd + 1).join("\n").trim();
      out.push({ type: "mathBlock", attrs: { latex: body.slice(2, -2).trim() } });
      i = mathEnd + 1;
    } else if ((heading = headingOf(line))) {
      const content = parseInline(heading.text);
      out.push({ type: "heading", attrs: { level: Math.min(3, heading.level) }, ...(content.length ? { content } : {}) });
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push({ type: "horizontalRule" });
      i++;
    } else if ((m = line.match(/^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/)) && SAFE_URL.test(m[2]!)) {
      out.push({ type: "image", attrs: { src: m[2], alt: m[1] || null } });
      i++;
    } else if (o.extended && (m = line.match(/^\s*(!?)\[((?:[^\]\\]|\\.)*)\]\((<[^>]*>|[^)\s]+(?:\s+"[^"]*")?)\)\s*$/)) && embedded(m[3]!, false, m[2]!, !!m[1])) {
      // An image, or a link alone on its line to a file of the import: the image, or the file as a block.
      out.push(embedded(m[3]!, false, m[2]!, !!m[1])!);
      i++;
    } else if (o.extended && (m = line.match(/^\s*!\[\[([^\]|#\n]+(?:#(?=[\]|]))?)(?:#[^\]|\n]*)?(?:\|([^\]\n]*))?\]\]\s*$/))) {
      // ![[image.png]], ![[document.pdf]], ![[Other note]] on its own line.
      const block = embedded(m[1]!.trim(), true, m[2]?.trim() ?? "", true);
      out.push(block ?? paragraph_(line));
      i++;
    } else if (o.extended && /^\s*<details>\s*$/i.test(line)) {
      // <details><summary>…</summary> … </details>: a toggle, as Nibloft exports them.
      let depth = 0;
      let end = i;
      for (; end < lines.length; end++) {
        if (/^\s*<details>\s*$/i.test(lines[end]!)) depth++;
        else if (/^\s*<\/details>\s*$/i.test(lines[end]!) && --depth === 0) break;
      }
      const inner = lines.slice(i + 1, end);
      const summaryAt = inner.findIndex((l) => l.trim());
      const summary = summaryAt >= 0 ? inner[summaryAt]!.match(/^\s*<summary>(.*)<\/summary>\s*$/i) : null;
      const content = parseBlocks(summary ? inner.slice(summaryAt + 1) : inner, o);
      const title = summary ? parseInline(summary[1]!) : [];
      out.push({
        type: "details",
        content: [
          { type: "detailsSummary", ...(title.length ? { content: title } : {}) },
          { type: "detailsContent", content: content.length ? content : [{ type: "paragraph" }] },
        ],
      });
      i = end + 1;
    } else if (o.extended && TABS_OPEN.test(line)) {
      // <!-- tabs --> … <!-- /tabs -->: tabs, as Nibloft exports them.
      let depth = 0;
      let end = i;
      for (; end < lines.length; end++) {
        if (TABS_OPEN.test(lines[end]!)) depth++;
        else if (TABS_CLOSE.test(lines[end]!) && --depth === 0) break;
      }
      const tabs = parseTabs(lines.slice(i + 1, end), o);
      if (tabs) out.push(tabs);
      i = end + 1;
    } else if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*> ?/, ""));
      const callout = o.extended ? body[0]!.match(/^\s*\[!(\w+)\][+-]?\s*(\S.*|)$/) : null;
      const emoji = o.extended && !callout ? body[0]!.match(LEADING_EMOJI) : null;
      if (callout) {
        // > [!warning] Title, then its text.
        const title = callout[2]!.trim();
        const content = parseBlocks(body.slice(1), o);
        const head = title ? [{ type: "paragraph", content: inlineNodes(title, [{ type: "bold" }], o) }] : [];
        const blocks = [...head, ...content];
        out.push({ type: "callout", attrs: { emoji: CALLOUTS[callout[1]!.toLowerCase()] ?? "💡" }, content: blocks.length ? blocks : [{ type: "paragraph" }] });
      } else if (emoji) {
        // > 💡 Text: a callout as Nibloft exports them.
        const content = parseBlocks([body[0]!.slice(emoji[0].length), ...body.slice(1)], o);
        out.push({ type: "callout", attrs: { emoji: emoji[1] }, content: content.length ? content : [{ type: "paragraph" }] });
      } else {
        const content = parseBlocks(body, o);
        out.push({ type: "blockquote", content: content.length ? content : [{ type: "paragraph" }] });
      }
    } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*(?:\|\s*)?:?-{3,}/.test(lines[i + 1] ?? "")) {
      const cells = (l: string) =>
        l
          .trim()
          .replace(/^\||\|$/g, "")
          .split(/(?<!\\)\|/)
          .map((c) => c.trim().replace(/\\\|/g, "|"));
      const header = cells(line);
      const rows = [header];
      i += 2;
      let added = 0;
      while (i < lines.length && added < MAX_ADDED_CELLS && /^\s*\|.*\|\s*$/.test(lines[i]!)) {
        const row = cells(lines[i++]!);
        // More cells than columns, as an unescaped "|" makes: the last column keeps them.
        if (row.length > header.length) {
          const last = row.splice(header.length - 1);
          while (last.length > 1 && !last.at(-1)) last.pop();
          row.push(last.join(" | "));
          if (last.length > 1) o.simplified?.(passageOf(row.at(-1)!));
        }
        rows.push(row);
        added += Math.max(0, header.length - row.length);
      }
      out.push({
        type: "table",
        content: rows.map((r, ri) => ({
          type: "tableRow",
          content: header.map((_, ci) => ({
            type: ri === 0 ? "tableHeader" : "tableCell",
            attrs: { colspan: 1, rowspan: 1, colwidth: null },
            content: [paragraph_(r[ci] ?? "")],
          })),
        })),
      });
    } else if ((m = line.match(LIST_ITEM))) {
      const { node, next } = parseList(lines, i, m[1]!.length, listLine, o);
      out.push(node);
      i = next;
    } else {
      // A line no other block took (an image with a refused address, a lone "|") is text.
      const body: string[] = [lines[i++]!.trimStart()];
      while (i < lines.length && lines[i]!.trim() && !/^(\s*(```|~~~|#{1,6}\s|>|\||\$\$)|\s*!\[)/.test(lines[i]!) && !LIST_ITEM.test(lines[i]!))
        body.push(lines[i++]!.trimStart());
      // Two spaces or a backslash at the end of a line: a line break; otherwise lines join with a space.
      out.push(
        paragraph_(body.map((l, k) => (k === body.length - 1 ? l : HARD_BREAK.test(l) ? l.replace(HARD_BREAK, "\n") : `${l.trimEnd()} `)).join("")),
      );
    }
  }
  return out;
}

/**
 * Finds the line closing a "$$" equation opened at line `start` (the same line when it ends with "$$"), or -1. Asked for
 * lines that go forward: the next line that could close one is looked for once, not by each line starting with "$$".
 */
function mathBlockEnds(lines: string[]) {
  let next = -1;
  let closes = false;
  return (start: number): number => {
    const first = lines[start]!.trim();
    if (first.length > 4 && first.endsWith("$$")) return start;
    if (next <= start) {
      let line: string;
      next = start;
      do line = lines[++next]?.trim() ?? "";
      while (line && !line.endsWith("$$"));
      // An empty line: not an equation.
      closes = !!line;
    }
    return closes && next < start + 200 ? next : -1;
  };
}

/**
 * The list item a line holds, and how far the line is indented (-1 when it is empty). The last line asked for is kept: the
 * line after many nested lists is asked for by each of them.
 */
function listLines(lines: string[]) {
  let at = -1;
  let line: { item: RegExpMatchArray | null; indent: number };
  return (i: number) => {
    if (i !== at) line = { item: lines[i]!.match(LIST_ITEM), indent: lines[i]!.search(/\S/) };
    at = i;
    return line;
  };
}

/** A list starting at line `start`, with its nested lists: bullets, numbers or to-dos ("- [ ]", "- [x]"). */
function parseList(lines: string[], start: number, indent: number, lineAt: ReturnType<typeof listLines>, o: Opts): { node: ProseMirrorNode; next: number } {
  const first = lineAt(start).item!;
  const ordered = /\d/.test(first[2]!);
  const task = /^\[[ xX]\]\s/.test(first[3]!);
  const items: ProseMirrorNode[] = [];
  let i = start;
  while (i < lines.length) {
    const m = lineAt(i).item;
    if (!m || m[1]!.length !== indent || /\d/.test(m[2]!) !== ordered) break;
    let body = m[3]!;
    const checked = task ? /^\[[xX]\]/.test(body) : false;
    if (task) {
      if (!/^\[[ xX]\]\s/.test(body)) break;
      body = body.slice(4);
    }
    const content: ProseMirrorNode[] = [paragraph(body, o)];
    i++;
    // Lines indented under the item: more text, or a nested list.
    while (i < lines.length) {
      const { item: nested, indent: left } = lineAt(i);
      if (nested && left > indent) {
        const sub = parseList(lines, i, left, lineAt, o);
        content.push(sub.node);
        i = sub.next;
      } else if (!nested && left > indent) {
        content.push(paragraph(lines[i]!, o));
        i++;
      } else break;
    }
    items.push({ type: task ? "taskItem" : "listItem", ...(task ? { attrs: { checked } } : {}), content });
  }
  return {
    node: {
      type: task ? "taskList" : ordered ? "orderedList" : "bulletList",
      ...(ordered ? { attrs: { start: Number.parseInt(first[2]!, 10) || 1, type: null } } : {}),
      content: items,
    },
    next: i,
  };
}

// Blocks and marks of the editor; content sent through the API may only use these.
const NODES = new Set([
  "doc", "paragraph", "text", "hardBreak", "heading", "bulletList", "orderedList", "listItem", "taskList", "taskItem", "blockquote",
  "codeBlock", "horizontalRule", "table", "tableRow", "tableHeader", "tableCell", "image", "callout", "details", "detailsSummary",
  "detailsContent", "columns", "column", "fileAttachment", "pageLink", "dateMention", "userMention", "databaseBlock", "calendarBlock", "tableOfContents",
  "recentPages", "favoritesList", "tasksList", "upcomingEvents", "databaseRows", "buttonBlock", "chart", "progressBar", "countdown", "pomodoro",
  "habitTracker", "clock", "weather", "quoteOfDay", "imageCarousel", "drawing", "video", "mathInline", "mathBlock", "syncedBlock", "tabsBlock",
  "tabsPanel", "fileQuote", "linkChip", "linkCards",
]);
const MARKS = new Set(["bold", "italic", "strike", "underline", "code", "link", "textColor", "highlight"]);
/** "plugin_<id>__<block>". */
const isPluginBlock = (type: string) => /^plugin_[\w-]+$/.test(type) && type.slice(8, -1).includes("__");
/** Marks whose only attribute is one of the blocks' colors, never a free CSS value. */
const COLOR_MARKS = new Set(["textColor", "highlight"]);
const isOptionColor = (c: unknown) => typeof c === "string" && (OPTION_COLORS as readonly string[]).includes(c);

/** Markdown written to a page by a request or a button: more is refused, as nobody would see that a part is missing. */
export const markdownBody = z.object({ markdown: z.string().max(2_000_000).optional() });

export class ContentError extends Error {}

/** The address of a link chip or card: the rule of ordinary links, but refused aloud, as the block is nothing without it. */
function linkAddress(href: unknown): string {
  // One without an address yet is kept, as in the editor.
  if (href === undefined || href === null || href === "") return "";
  const safe = safeHref(href);
  if (!safe) throw new ContentError("a link with an address that isn't allowed");
  return safe;
}

/**
 * Checks ProseMirror JSON sent through the API: known blocks and marks only, safe addresses, at most `maxNodes` nodes.
 * Dates keep a reminder only when it is the sender's own; others get new ids.
 */
export function checkContent(json: unknown, userId: string, maxNodes = 20_000): ProseMirrorNode {
  let count = 0;
  const walk = (value: unknown, depth: number): ProseMirrorNode => {
    if (++count > maxNodes || depth > MAX_CONTENT_DEPTH) throw new ContentError("too large");
    if (!value || typeof value !== "object") throw new ContentError("not a node");
    const n = value as ProseMirrorNode;
    if (typeof n.type !== "string" || !(NODES.has(n.type) || isPluginBlock(n.type)))
      throw new ContentError(`unknown block "${String(n.type)}"`);
    if (n.type === "text") {
      if (typeof n.text !== "string" || !n.text) throw new ContentError("empty text");
      const marks = (Array.isArray(n.marks) ? n.marks : []).filter(
        (m) =>
          MARKS.has(m?.type) &&
          (m.type !== "link" || safeHref(m.attrs?.href)) &&
          (!COLOR_MARKS.has(m.type) || isOptionColor(m.attrs?.color)),
      );
      const copy = (m: (typeof marks)[number]) =>
        COLOR_MARKS.has(m.type) ? { type: m.type, attrs: { color: m.attrs!.color } } : { type: m.type, ...(m.attrs ? { attrs: { ...m.attrs } } : {}) };
      return marks.length ? { type: "text", text: n.text, marks: marks.map(copy) } : { type: "text", text: n.text };
    }
    let attrs = n.attrs && typeof n.attrs === "object" ? { ...n.attrs } : undefined;
    if (attrs) {
      // A link to a page is its id: the title sent with it isn't kept.
      if (pageReferenceId(n) !== undefined) delete attrs.title;
      for (const key of ["src", "url"]) if (key in attrs && attrs[key] !== null && !SAFE_URL.test(String(attrs[key]))) attrs[key] = null;
      if ("href" in attrs) attrs.href = safeHref(attrs.href) ?? null;
      // A mention sent through the API is the sender's.
      if (n.type === "userMention") attrs = { ...attrs, id: typeof attrs.id === "string" && attrs.id ? attrs.id : randomUUID(), by: userId };
      // An equation is its LaTeX, as text: never longer than the editor draws.
      if (n.type === "mathInline" || n.type === "mathBlock") attrs = { latex: typeof attrs.latex === "string" ? attrs.latex.slice(0, MAX_LATEX) : "" };
      if (n.type === "image") attrs = { ...attrs, ...imageLayout(attrs) };
      if (n.type === "tabsPanel") attrs = tabAttrs(attrs);
      if (n.type === "dateMention") {
        attrs.id = randomUUID();
        if (attrs.remindUser !== userId) attrs = { ...attrs, reminder: null, remindAt: null, remindUser: null };
      }
    }
    // A tab always has an id and a title, even when sent without them.
    if (n.type === "tabsPanel" && !attrs) attrs = tabAttrs(undefined);
    // A quote of a file must name it; its other attrs are cleaned like the editor's.
    if (n.type === "fileQuote") {
      const quote = fileQuoteAttrs(attrs);
      if (!quote) throw new ContentError("fileQuote without attachmentId");
      attrs = { ...quote };
    }
    if (n.type === "linkChip") {
      const { href, title, icon } = n.attrs ?? {};
      attrs = { ...attrs, href: linkAddress(href), title: typeof title === "string" ? title : "", icon: typeof icon === "string" ? icon : null };
    }
    if (n.type === "linkCards") {
      const cards = linkCards(n.attrs?.cards).map((c) => ({ ...c, href: linkAddress(c.href), image: c.image && SAFE_URL.test(c.image) ? c.image : null }));
      attrs = { ...attrs, cards };
    }
    const content = Array.isArray(n.content) ? n.content.map((c) => walk(c, depth + 1)) : undefined;
    return { type: n.type, ...(attrs ? { attrs } : {}), ...(content?.length ? { content } : {}) };
  };
  const doc = walk(json, 0);
  if (doc.type !== "doc") throw new ContentError("the content must be a doc");
  return doc;
}

/**
 * Front matter of a Markdown file ("---" lines at the top, in YAML): simple values, quoted strings, [lists] and "- item"
 * lists, which is what other tools write there. Anything else is kept as text.
 */
export function splitFrontMatter(markdown: string): { data: Record<string, string | string[]>; body: string } {
  const src = markdown.replace(/^﻿/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(src);
  if (!m) return { data: {}, body: src };
  const data: Record<string, string | string[]> = {};
  const unquote = (v: string) => {
    const s = v.trim();
    if (/^"(?:[^"\\]|\\.)*"$/.test(s)) {
      try {
        return JSON.parse(s) as string;
      } catch {
        return s.slice(1, -1);
      }
    }
    if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
    return s;
  };
  let listKey: string | null = null;
  for (const line of m[1]!.split(/\r?\n/)) {
    const item = /^\s+-\s+(\S.*|)$/.exec(line) ?? (listKey ? /^-\s+(\S.*|)$/.exec(line) : null);
    if (item && listKey) {
      (data[listKey] as string[]).push(unquote(item[1]!));
      continue;
    }
    const kv = /^("(?:[^"\\]|\\.)*"\s*|[^:#\s][^:]*):(?:\s+(\S.*|))?$/.exec(line);
    if (!kv) continue;
    const key = unquote(kv[1]!);
    const raw = kv[2] ?? "";
    const quoted = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#[^]*|\s*)$/.exec(raw);
    const value = quoted?.[1] ?? raw.replace(/(?<!\s)\s+#[^]*$/, "").trim();
    listKey = null;
    if (!value) {
      listKey = key;
      data[key] = [];
    } else if (/^\[.*\]$/.test(value)) {
      data[key] = value
        .slice(1, -1)
        .split(",")
        .map(unquote)
        .filter(Boolean);
    } else data[key] = unquote(value);
  }
  return { data, body: src.slice(m[0].length) };
}

import { commentFileUrl, commentMentions, commentPlainText, MENTION_ID, type CommentFormat } from "./comments.js";
import { safeHref } from "./links.js";

/**
 * The formatting of comments: a small, fixed part of Markdown, stored as text in the comment's `body` when its `format` is
 * "markdown". Everything that reads or writes it does so here (server, web, later the iPad):
 *
 *   **bold**  *italic*  `code`  [words](address)  https://an.address  <@userId>  [@](/page/pageId)
 *   ![@](/api/comments/files/fileId)
 *   "- " or "* " and "1. " begin a list, "> " a quote, ``` a block of code; an empty line parts paragraphs.
 *
 * Within a list, what is indented as far as the words after its sign belongs to the entry. A new line is a new line. "\"
 * before a punctuation mark makes it an ordinary one. All the rest (headings, tables, pictures, HTML, entities, "_") is
 * text like any other and shown as it was written: there is nothing here that makes HTML of anything.
 *
 * The last sign is the place of one of the comment's own pictures or files (comment-files.ts on the server). It holds the
 * file's id alone and gives nobody access: a reader is shown the files that come with the comment, and an id that isn't among
 * them is nothing but a sign. A picture from any other address is text, so that none is ever loaded from elsewhere.
 *
 * A link to a page is its id alone. The words in it are never shown and never written, so that no title and no key gets
 * into a text that people read who may not see that page: what a reader is shown is looked up for them.
 */

interface Marks {
  bold?: true;
  italic?: true;
  /** Only on text and code, and only an address that `commentHref` takes. */
  href?: string;
}
export type CommentInline =
  | (Marks & { type: "text" | "code"; text: string })
  | (Omit<Marks, "href"> & { type: "mention"; userId: string })
  | (Omit<Marks, "href"> & { type: "page"; pageId: string })
  | (Omit<Marks, "href"> & { type: "file"; fileId: string })
  | { type: "break" };
export type CommentBlock =
  | { type: "paragraph"; content: CommentInline[] }
  | { type: "quote"; content: CommentBlock[] }
  | { type: "list"; start: number | null; items: CommentBlock[][] }
  | { type: "code"; language: string | null; text: string };

/** Lists and quotes inside one another. What is deeper is text. */
export const COMMENT_DEPTH = 8;
const HREF_MAX = 2000;
const START_MAX = 999_999;
const LANGUAGE = /^[A-Za-z0-9][A-Za-z0-9+#._-]{0,29}$/;
const PAGE_ID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const PAGE_PATH = new RegExp(`^/page/(${PAGE_ID})$`);
export const isCommentPageId = (id: string) => PAGE_PATH.test(`/page/${id}`);
const MENTION_AT = new RegExp(`<@(${MENTION_ID})>`, "y");

/** Characters that aren't seen, or turn the direction of what follows: an address with one isn't what it looks like. */
const DECEIVING = /[\s\\<>"\u0000-\u0020\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/;

/**
 * The address a link in a comment may lead to, or null. Which kinds are safe is decided for all of Nibloft in `safeHref`:
 * web, e-mail, telephone and addresses of this server, so nothing that runs code (`javascript:`, `data:`, `vbscript:`…).
 */
export function commentHref(href: unknown): string | null {
  return typeof href === "string" && href.length <= HREF_MAX && safeHref(href) === href && !DECEIVING.test(href) ? href : null;
}

/** The page of this server that an address leads to, if it leads to nothing but the page. */
export function commentPageId(href: string, origin?: string): string | null {
  const path = origin && href.startsWith(`${origin}/`) ? href.slice(origin.length) : href;
  return PAGE_PATH.exec(path)?.[1] ?? null;
}

const FILE_PATH = new RegExp(`^${commentFileUrl(`(${PAGE_ID})`)}$`);
/** "![words](address)". Nothing in it that would have to be read itself. */
const FILE_AT = /!\[[^[\]\\\n]*\]\(([^()\s\\]{1,2000})\)/y;
/** The file of a comment that an address of this server names. */
function commentFileId(href: string, origin?: string): string | null {
  return FILE_PATH.exec(origin && href.startsWith(`${origin}/`) ? href.slice(origin.length) : href)?.[1] ?? null;
}

// --- Reading ---

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);
const isWordEnd = (char: string | undefined) => char !== undefined && /[A-Za-z0-9]/.test(char);
const isBlank = (line: string) => /^[ \t]*$/.test(line);
const isGap = (char: string | undefined) => char === " " || char === "\t";
/** Loops, as `/[ \t]+$/` takes the square of the time for many spaces inside a line. */
const trimStart = (text: string) => {
  let from = 0;
  while (isGap(text[from])) from++;
  return text.slice(from);
};
const trimEnd = (text: string) => {
  let to = text.length;
  while (isGap(text[to - 1])) to--;
  return text.slice(0, to);
};

const FENCE = /^( {0,3})(`{3,})([^`]*)$/;
const QUOTE = /^ {0,3}> ?/;
const ENTRY = /^( {0,3})([-*]|(\d{1,9})\.)[ \t]+(?=[^ \t])/;

/** How far the characters of an indent reach. A tab counts as four. */
function withoutIndent(line: string, width: number): string | null {
  let at = 0;
  for (let reached = 0; reached < width; at++) {
    if (line[at] === " ") reached++;
    else if (line[at] === "\t") reached += 4;
    else return isBlank(line) ? "" : null;
  }
  return line.slice(at);
}

interface Reading {
  /** The address of this server. With it, web addresses of its pages are links to the pages, too. */
  origin?: string;
  /** Set when a link to a page isn't written as `writeComment` does. */
  otherwise?: boolean;
}

export function parseComment(body: string, reading: Reading = {}): CommentBlock[] {
  return tidyBlocks(readBlocks(body.replace(/\r\n?/g, "\n").split("\n"), 0, reading), 0);
}

function readBlocks(lines: string[], depth: number, reading: Reading): CommentBlock[] {
  const blocks: CommentBlock[] = [];
  const nested = depth < COMMENT_DEPTH;
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", content: readInline(paragraph.map((line) => trimStart(trimEnd(line))).join("\n"), reading) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (isBlank(line)) {
      endParagraph();
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      endParagraph();
      const [, indent, ticks, info] = fence;
      const text: string[] = [];
      // One that isn't closed goes on to the end.
      for (i++; i < lines.length; i++) {
        const closing = FENCE.exec(lines[i]!);
        if (closing && closing[2]!.length >= ticks!.length && isBlank(closing[3]!)) break;
        text.push(lines[i]!.replace(new RegExp(`^ {0,${indent!.length}}`), ""));
      }
      i++;
      const language = info!.trim().split(/\s/, 1)[0]!;
      blocks.push({ type: "code", language: LANGUAGE.test(language) ? language : null, text: text.join("\n") });
      continue;
    }
    if (nested && QUOTE.test(line)) {
      endParagraph();
      const inside: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]!); i++) inside.push(lines[i]!.replace(QUOTE, ""));
      blocks.push({ type: "quote", content: readBlocks(inside, depth + 1, reading) });
      continue;
    }
    const entry = nested ? ENTRY.exec(line) : null;
    // "2026. was a good year" in the middle of a paragraph is no list.
    if (entry && !(paragraph.length && entry[3] !== undefined && Number(entry[3]) !== 1)) {
      endParagraph();
      const start = entry[3] === undefined ? null : Number(entry[3]);
      const items: CommentBlock[][] = [];
      for (let next: RegExpExecArray | null = entry; next && (next[3] === undefined) === (start === null); next = ENTRY.exec(lines[i] ?? "")) {
        const width = next[1]!.length + next[2]!.length + 1;
        const inside = [lines[i]!.slice(width)];
        for (i++; i < lines.length; i++) {
          const more = withoutIndent(lines[i]!, width);
          if (more === null) break;
          inside.push(more);
        }
        // Empty lines at its end are between it and what follows, which the blank test above passes over.
        items.push(readBlocks(inside, depth + 1, reading));
      }
      blocks.push({ type: "list", start, items });
      continue;
    }
    paragraph.push(line);
    i++;
  }
  endParagraph();
  return blocks;
}

/** Where the address of a link ends, for every "(" at once: a pair of them may be in it. */
function closings(text: string): Map<number, number> {
  const found = new Map<number, number>();
  let open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\") i++;
    else if (char === "(") open.push(i);
    else if (char === ")") {
      const from = open.pop();
      if (from !== undefined) found.set(from, i);
    } else if (isSpace(char)) open = [];
  }
  return found;
}

const RUN = /https?:\/\/[^\s<>\\[\]]+/iy;
/** What looks like a web address and begins right here, with all that is joined to it. */
function addressRun(text: string, from: number): string {
  RUN.lastIndex = from;
  return RUN.exec(text)?.[0] ?? "";
}

/** How much of it is the address. */
function addressLength(run: string): number {
  let end = run.length;
  let open = 0;
  for (const char of run) open += char === "(" ? 1 : char === ")" ? -1 : 0;
  // The sentence around it goes on: its punctuation isn't part of the address. A ")" is, if it was opened in there.
  for (; end; end--) {
    const last = run[end - 1]!;
    if (last === ")" && open < 0) open++;
    else if (!/[.,;:!?'"*`}]/.test(last)) break;
  }
  const address = run.slice(0, end);
  return /^https?:\/\/[^/?#]/i.test(address) && commentHref(address) ? end : 0;
}

/** The web addresses in a text that has no signs in it, which are links as they stand. */
export function addressesIn(text: string): { from: number; to: number; href: string }[] {
  const found: { from: number; to: number; href: string }[] = [];
  for (const { index } of text.matchAll(/https?:\/\//gi)) {
    if (index < (found.at(-1)?.to ?? 0) || isWordEnd(text[index - 1])) continue;
    const length = addressLength(addressRun(text, index));
    if (length) found.push({ from: index, to: index + length, href: text.slice(index, index + length) });
  }
  return found;
}

type Token =
  | { type: "text" | "code"; text: string; href?: string }
  | { type: "mention"; userId: string }
  | { type: "page"; pageId: string }
  | { type: "file"; fileId: string }
  | { type: "break" };
/** From one place in the tokens to another. */
type Span = { from: number; to: number; href?: string };

function readInline(text: string, reading: Reading): CommentInline[] {
  const tokens: Token[] = [];
  const spans: Record<"bold" | "italic" | "link", Span[]> = { bold: [], italic: [], link: [] };
  const open: { bold: number | null; italic: number | null } = { bold: null, italic: null };
  /** The last "[" that no "]" has met yet. A link has no other "[" in it. */
  let bracket: { token: number; at: number } | null = null;
  let plain = "";
  const flush = () => {
    if (plain) tokens.push({ type: "text", text: plain });
    plain = "";
  };
  /** The next token begins here. */
  const here = () => (flush(), tokens.length);

  // Where runs of backticks of each length begin, and how far they are used up.
  const ticks = new Map<number, { starts: number[]; next: number }>();
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    const of = ticks.get(run.length) ?? { starts: [], next: 0 };
    of.starts.push(index);
    ticks.set(run.length, of);
  }
  let addressEnds: Map<number, number> | undefined;
  /** Up to here, what looks like an address is none. */
  let noAddress = 0;

  for (let i = 0; i < text.length; ) {
    const char = text[i]!;
    if (char === "\\" && PUNCTUATION.test(text[i + 1] ?? "")) {
      plain += text[i + 1];
      i += 2;
    } else if (char === "\n") {
      here();
      tokens.push({ type: "break" });
      bracket = null;
      i++;
    } else if (char === "`") {
      let length = 1;
      while (text[i + length] === "`") length++;
      const of = ticks.get(length);
      while (of && (of.starts[of.next] ?? Infinity) < i + length) of.next++;
      const end = of?.starts[of.next];
      if (end === undefined) {
        plain += "`".repeat(length);
        i += length;
      } else {
        here();
        tokens.push({ type: "code", text: withoutPadding(text.slice(i + length, end).replaceAll("\n", " ")) });
        i = end + length;
      }
    } else if (char === "*") {
      let length = 1;
      while (text[i + length] === "*") length++;
      const canOpen = !isSpace(text[i + length]);
      const canClose = !isSpace(text[i - 1]);
      const turn = (mark: "bold" | "italic", sign: string) => {
        const from = open[mark];
        if (from !== null && canClose) {
          // Its sign stood there as text until now.
          const token = tokens[from] as { text: string };
          token.text = "";
          spans[mark].push({ from, to: here() });
          open[mark] = null;
        } else if (from === null && canOpen) {
          open[mark] = here();
          tokens.push({ type: "text", text: sign });
        } else plain += sign;
      };
      if (length > 3) plain += "*".repeat(length);
      if (length === 2 || length === 3) turn("bold", "**");
      if (length === 1 || length === 3) turn("italic", "*");
      i += length;
    } else if (char === "!" && text[i + 1] === "[") {
      bracket = null;
      FILE_AT.lastIndex = i;
      const [sign, address] = FILE_AT.exec(text) ?? [];
      const href = commentHref(address);
      const fileId = href && commentFileId(href, reading.origin);
      if (fileId) {
        here();
        tokens.push({ type: "file", fileId });
        if (sign !== commentFileSign(fileId)) reading.otherwise = true;
        i += sign!.length;
      } else {
        // A picture from elsewhere. There are none in comments, so it stays what was written.
        plain += "![";
        i += 2;
      }
    } else if (char === "[") {
      bracket = { token: here(), at: i };
      tokens.push({ type: "text", text: "[" });
      i++;
    } else if (char === "]" && bracket) {
      const end = text[i + 1] === "(" ? (addressEnds ??= closings(text)).get(i + 1) : undefined;
      const written = end !== undefined && end - i <= 2 * HREF_MAX ? text.slice(i + 2, end).replace(/\\([!-/:-@[-`{-~])/g, "$1") : "";
      const href = commentHref(written);
      const pageId = href && commentPageId(href, reading.origin);
      if (pageId) {
        // The words in it go, and with them what began in them.
        plain = "";
        const from = bracket.token;
        tokens.length = from;
        for (const mark of ["bold", "italic"] as const) {
          if ((open[mark] ?? -1) >= from) open[mark] = null;
          spans[mark] = spans[mark].filter((span) => span.from < from);
          const last = spans[mark].at(-1);
          if (last && last.to > from) last.to = from;
        }
        tokens.push({ type: "page", pageId });
        if (text.slice(bracket.at, end! + 1) !== pageLink(pageId)) reading.otherwise = true;
        i = end! + 1;
      } else if (href && /\S/.test(text.slice(bracket.at + 1, i))) {
        (tokens[bracket.token] as { text: string }).text = "";
        spans.link.push({ from: bracket.token, to: here(), href });
        i = end! + 1;
      } else {
        plain += "]";
        i++;
      }
      bracket = null;
    } else if (char === "<" && text[i + 1] === "@") {
      MENTION_AT.lastIndex = i;
      const mention = MENTION_AT.exec(text);
      if (mention) {
        here();
        tokens.push({ type: "mention", userId: mention[1]! });
        i += mention[0].length;
      } else {
        plain += char;
        i++;
      }
    } else if ((char === "h" || char === "H") && i >= noAddress && !isWordEnd(text[i - 1])) {
      const run = addressRun(text, i);
      const length = addressLength(run);
      if (length) {
        const address = text.slice(i, i + length);
        const pageId = commentPageId(address, reading.origin);
        if (pageId) reading.otherwise = true;
        here();
        // In the words of a link, the address of that link counts.
        tokens.push(pageId ? { type: "page", pageId } : { type: "text", text: address, href: address });
        i += length;
      } else {
        noAddress = i + run.length;
        plain += char;
        i++;
      }
    } else {
      plain += char;
      i++;
    }
  }
  flush();

  const at = { bold: 0, italic: 0, link: 0 };
  const within = (mark: keyof typeof spans, token: number) => {
    const list = spans[mark];
    while (list[at[mark]] && list[at[mark]]!.to <= token) at[mark]++;
    const span = list[at[mark]];
    return span && span.from <= token ? span : undefined;
  };
  return tokens.map((token, index): CommentInline => {
    const [bold, italic, link] = [within("bold", index), within("italic", index), within("link", index)];
    if (token.type === "break") return token;
    const href = token.type === "text" || token.type === "code" ? (link?.href ?? (token as { href?: string }).href) : undefined;
    return { ...token, ...(bold && { bold: true }), ...(italic && { italic: true }), ...(href && { href }) } as CommentInline;
  });
}

/** One space at each end only keeps a backtick apart from those around the code. */
const withoutPadding = (code: string) => (code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code) ? code.slice(1, -1) : code);

// --- The one form of everything ---

type Item = Exclude<CommentInline, { type: "break" }>;
const sameMarks = (a: Item, b: Item) =>
  a.bold === b.bold && a.italic === b.italic && ("href" in a ? a.href : undefined) === ("href" in b ? b.href : undefined);

/** One line without what isn't seen: marks on spaces at the ends of what they mark, spaces at the ends of the line, empty texts. */
function tidyLine(line: Item[]): Item[] {
  // In pieces of either space or none, so that a mark can be taken off one.
  const pieces = line.flatMap((item): Item[] => {
    if (item.type !== "text") return item.type === "code" && !item.text ? [] : [{ ...item }];
    return (item.text.match(/\s+|\S+/g) ?? []).map((text) => ({ ...item, text }));
  });
  const space = (item: Item | undefined) => item?.type === "text" && isSpace(item.text[0]);
  for (const end of ["shift", "pop"] as const) {
    const edge = () => (end === "shift" ? pieces[0] : pieces.at(-1));
    for (let item = edge(); item?.type === "text"; item = edge()) {
      const text = end === "shift" ? trimStart(item.text) : trimEnd(item.text);
      if (text) {
        item.text = text;
        break;
      }
      pieces[end]();
    }
  }
  for (const mark of ["bold", "italic"] as const) {
    for (const list of [pieces, [...pieces].reverse()]) {
      let inside = false;
      for (const item of list) {
        if (!item[mark]) inside = false;
        else if (!inside && space(item)) delete item[mark];
        else inside = true;
      }
    }
  }
  // Words of nothing but spaces are no link.
  for (let from = 0; from < pieces.length; ) {
    const href = (pieces[from] as Marks).href;
    let to = from + 1;
    while (href && to < pieces.length && (pieces[to] as Marks).href === href) to++;
    if (href && pieces.slice(from, to).every(space)) for (const item of pieces.slice(from, to)) delete (item as Marks).href;
    from = to;
  }
  const joined: Item[] = [];
  for (const item of pieces) {
    const last = joined.at(-1);
    if (last && (last.type === "text" || last.type === "code") && last.type === item.type && sameMarks(last, item)) last.text += item.text;
    else joined.push(item);
  }
  return joined;
}

function cleanInline(item: Item): Item[] {
  const { bold, italic } = item;
  const marks = { ...(bold && { bold }), ...(italic && { italic }) };
  if (item.type === "mention") return new RegExp(`^${MENTION_ID}$`).test(item.userId) ? [{ type: "mention", userId: item.userId, ...marks }] : [];
  if (item.type === "page") return isCommentPageId(item.pageId) ? [{ type: "page", pageId: item.pageId, ...marks }] : [];
  if (item.type === "file") return FILE_PATH.test(commentFileUrl(item.fileId)) ? [{ type: "file", fileId: item.fileId, ...marks }] : [];
  const href = commentHref(item.href);
  const text = item.type === "code" ? item.text.replace(/[\r\n]+/g, " ") : item.text;
  return [{ type: item.type, text, ...marks, ...(href && { href }) }];
}

/** Paragraphs of these, one after each empty line. */
function tidyParagraph(content: CommentInline[]): CommentBlock[] {
  const lines: Item[][] = [[]];
  for (const item of content) {
    if (item.type === "break") lines.push([]);
    else if (item.type === "text" && /[\r\n]/.test(item.text)) {
      for (const [index, text] of item.text.split(/\r\n?|\n/).entries()) {
        if (index) lines.push([]);
        lines.at(-1)!.push(...cleanInline({ ...item, text }));
      }
    } else lines.at(-1)!.push(...cleanInline(item));
  }
  const paragraphs: CommentInline[][] = [];
  let current: CommentInline[] = [];
  for (const line of lines.map(tidyLine)) {
    if (!line.length) {
      if (current.length) paragraphs.push(current);
      current = [];
      continue;
    }
    if (current.length) current.push({ type: "break" });
    for (const item of line) current.push(item);
  }
  if (current.length) paragraphs.push(current);
  return paragraphs.map((content) => ({ type: "paragraph", content }));
}

/** Without empty blocks, in the form in which `parseComment` gives them, whatever they come from. */
function tidyBlocks(blocks: CommentBlock[], depth: number): CommentBlock[] {
  const tidy: CommentBlock[] = [];
  for (const block of blocks) {
    if (block.type === "paragraph") tidy.push(...tidyParagraph(block.content));
    else if (block.type === "code") {
      const text = block.text.replace(/\r\n?/g, "\n");
      if (text.trim()) tidy.push({ type: "code", language: block.language && LANGUAGE.test(block.language) ? block.language : null, text });
    } else if (block.type === "quote") {
      const content = tidyBlocks(block.content, depth + 1);
      if (depth >= COMMENT_DEPTH) tidy.push(...content);
      else if (content.length) tidy.push({ type: "quote", content });
    } else {
      const items = block.items.map((item) => tidyBlocks(item, depth + 1)).filter((item) => item.length);
      const last = tidy.at(-1);
      if (depth >= COMMENT_DEPTH) tidy.push(...items.flat());
      // Two lists of a kind with nothing between them are one.
      else if (last?.type === "list" && (last.start === null) === (block.start === null)) last.items.push(...items);
      else if (items.length) {
        const start = block.start === null ? null : Math.min(START_MAX, Math.max(0, Math.trunc(block.start) || 0));
        tidy.push({ type: "list", start, items });
      }
    }
  }
  return tidy;
}

/** These blocks as they come back when what `writeComment` makes of them is read again. */
export const tidyComment = (blocks: CommentBlock[]): CommentBlock[] => tidyBlocks(blocks, 0);

// --- Writing ---

const pageLink = (pageId: string) => `[@](/page/${pageId})`;
/** The place of a file in the text of its comment. */
export const commentFileSign = (fileId: string) => `![@](${commentFileUrl(fileId)})`;

/** The text of these blocks: `parseComment` makes the same ones of it again (`tidyComment`). */
export function writeComment(blocks: CommentBlock[]): string {
  return writeBlocks(tidyComment(blocks)).join("\n");
}

function writeBlocks(blocks: CommentBlock[]): string[] {
  const lines: string[] = [];
  blocks.forEach((block, index) => {
    const before = blocks[index - 1];
    const own = writeBlock(block);
    // A list may stand right under the line that announces it.
    const close = before?.type === "paragraph" && block.type === "list" && (block.start === null || block.start === 1);
    if (before && !close) lines.push("");
    lines.push(...own);
  });
  return lines;
}

function writeBlock(block: CommentBlock): string[] {
  switch (block.type) {
    case "paragraph":
      return writeParagraph(block.content);
    case "code": {
      const longest = Math.max(2, ...[...block.text.matchAll(/`+/g)].map(([run]) => run.length));
      const fence = "`".repeat(longest + 1);
      return [`${fence}${block.language ?? ""}`, ...block.text.split("\n"), fence];
    }
    case "quote":
      return writeBlocks(block.content).map((line) => (line ? `> ${line}` : ">"));
    case "list":
      return block.items.flatMap((item, index) => {
        const sign = block.start === null ? "- " : `${block.start + index}. `;
        const indent = " ".repeat(sign.length);
        return writeBlocks(item).map((line, at) => (at ? line && indent + line : sign + line));
      });
  }
}

function writeParagraph(content: CommentInline[]): string[] {
  const lines: Item[][] = [[]];
  for (const item of content) {
    if (item.type === "break") lines.push([]);
    else lines.at(-1)!.push(item);
  }
  // What would begin a quote or a list there is text.
  return lines.map((line) => writeLine(line).replace(/^(\d{1,9})(?=\.[ \t])|^(?=>|[-*][ \t])/, "$1\\"));
}

function writeLine(line: Item[]): string {
  let text = "";
  let bold = false;
  let italic = false;
  let href: string | undefined;
  const hrefOf = (item: Item | undefined) => (item && "href" in item ? item.href : undefined);
  const endLink = () => {
    // Pairs of brackets in an address can stay as they are.
    if (href) text += `](${closings(`(${href})`).get(0) === href.length + 1 ? href : href.replace(/[()]/g, "\\$&")})`;
    href = undefined;
  };
  const turn = (item: Item | undefined) => {
    if (bold !== !!item?.bold) text += "**";
    if (italic !== !!item?.italic) text += "*";
    [bold, italic] = [!!item?.bold, !!item?.italic];
  };
  line.forEach((item, index) => {
    const next = line[index + 1];
    const own = hrefOf(item);
    if (own !== href) endLink();
    turn(item);
    // An address that is its own words needs no more than itself.
    const alone = item.type === "text" && own === item.text && !href && !isWordEnd(text.at(-1)) && standsAlone(own, item, next, index + 2 === line.length);
    if (alone) {
      text += own;
      return;
    }
    if (own && !href) text += "[";
    href = own;
    if (item.type === "mention") text += `<@${item.userId}>`;
    else if (item.type === "page") text += pageLink(item.pageId);
    else if (item.type === "file") text += commentFileSign(item.fileId);
    else if (item.type === "code") text += writeCode(item.text);
    else text += escapeText(item.text, !!own, !next && !bold && !italic);
  });
  endLink();
  turn(undefined);
  return text;
}

/** Whether an address without brackets around it is read as that address, with what follows it. */
function standsAlone(address: string, item: Item, next: Item | undefined, nextIsLast: boolean): boolean {
  const signs = `${item.bold === next?.bold ? "" : "**"}${item.italic === next?.italic ? "" : "*"}`;
  let joined = "";
  if (next?.type === "text" && !next.href) {
    joined = /^\S*/.exec(next.text)![0];
    if (joined === next.text && !(nextIsLast && !next.bold && !next.italic)) return false;
    joined = escapeText(joined, false, true);
  } else if (next && (next.type === "text" || next.type === "code")) return false;
  const run = address + signs + joined;
  return addressRun(run, 0).length >= address.length && addressLength(addressRun(run, 0)) === address.length;
}

function writeCode(code: string): string {
  const runs = new Set([...code.matchAll(/`+/g)].map(([run]) => run.length));
  let length = 1;
  while (runs.has(length)) length++;
  const pad = /^`|`$/.test(code) || withoutPadding(code) !== code ? " " : "";
  return "`".repeat(length) + pad + code + pad + "`".repeat(length);
}

/** Only what would be read as something else gets a "\": the text should stay one that people can read. */
function escapeText(text: string, inLink: boolean, last: boolean): string {
  return text.replace(/[\\`*[\]!<:]/g, (char, at: number) => {
    const [before, after] = [text[at - 1], text[at + 1]];
    // At the end of this piece something else may follow, such as the sign of a mark.
    const ends = at === text.length - 1;
    const escaped = {
      "\\": ends ? !last || inLink : PUNCTUATION.test(after!),
      "`": true,
      "*": !(at > 0 && !ends && isSpace(before) && isSpace(after)),
      "[": inLink,
      "]": inLink || after === "(",
      "!": ends && !(last && !inLink),
      "<": after === "@" && new RegExp(`^<@${MENTION_ID}>`).test(text.slice(at, at + 80)),
      ":": /^:\/\//.test(text.slice(at, at + 3)) && /https?$/i.test(text.slice(Math.max(0, at - 5), at)),
    }[char];
    // The sign goes inside "<@", so that who looks for mentions without reading the rest finds none there either.
    return !escaped ? char : char === "<" ? "<\\" : `\\${char}`;
  });
}

// --- What others make of a comment ---

function* inlinesOf(blocks: CommentBlock[]): Generator<CommentInline> {
  for (const block of blocks) {
    if (block.type === "paragraph") yield* block.content;
    else if (block.type === "quote") yield* inlinesOf(block.content);
    else if (block.type === "list") for (const item of block.items) yield* inlinesOf(item);
  }
}

const LIKE_AN_ADDRESS = /^(?:https?:\/\/|www\.|(?:[\w-]+\.)+[a-z]{2,}(?:[/:]|$))/i;
const hostOf = (address: string) => {
  try {
    return new URL(address, "https://this.invalid").host.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/**
 * Said at the end of a link whose words look like the address of another place: where it really leads. A touch screen shows no
 * title. `at`: one of the pieces of a paragraph; only the last one of a link has something to say.
 */
export function leadsTo(content: CommentInline[], at: number): string | undefined {
  const hrefAt = (at: number) => {
    const item = content[at];
    return item && "href" in item ? item.href : undefined;
  };
  const href = hrefAt(at);
  if (!href || hrefAt(at + 1) === href) return;
  let from = at;
  while (hrefAt(from - 1) === href) from--;
  const words = content
    .slice(from, at + 1)
    .map((item) => ("text" in item ? item.text : ""))
    .join("")
    .trim();
  if (!LIKE_AN_ADDRESS.test(words)) return;
  // One of this server or a mail address is said whole.
  const host = /^https?:/i.test(href) ? hostOf(href) : "";
  return host && host === hostOf(/^https?:/i.test(words) ? words : `https://${words}`) ? undefined : host || href;
}

export interface CommentText {
  body: string;
  format: CommentFormat;
}

/** The people a comment mentions. What stands in code mentions nobody. */
export function mentionedIn({ body, format }: CommentText): string[] {
  if (format === "plain") return commentMentions(body);
  return [...new Set([...inlinesOf(parseComment(body))].flatMap((item) => (item.type === "mention" ? [item.userId] : [])))];
}

/** The pages a comment links to. None in a plain one: it has no links. */
export function pagesLinkedIn({ body, format }: CommentText): string[] {
  if (format === "plain") return [];
  return [...new Set([...inlinesOf(parseComment(body))].flatMap((item) => (item.type === "page" ? [item.pageId] : [])))];
}

/** The files that have a place in the text of a comment, in order. Which of them are the comment's isn't said here. */
export function filesPlacedIn({ body, format }: CommentText): string[] {
  if (format === "plain") return [];
  return [...new Set([...inlinesOf(parseComment(body))].flatMap((item) => (item.type === "file" ? [item.fileId] : [])))];
}

/** What stands for a link to a page that its reader may not see, or that isn't there. */
export const HIDDEN_PAGE = "🔒";
/** What stands for a picture or a file where nothing more is said of it. */
const SOME_FILE = "📎";

interface CommentNames {
  person: (id: string) => string | undefined;
  page: (id: string) => string | undefined;
  /** What a file is called in its place; "" when it is spoken of elsewhere. */
  file?: (id: string) => string;
}
/** A piece of a comment's text. `mention`: the name of a person in it. */
export type CommentTextPart = { text: string; mention: boolean };

/** The text of a formatted comment, as `commentAsText` has it, with the names of people apart. */
export function commentTextParts(body: string, names: CommentNames): CommentTextPart[] {
  const part = (item: CommentInline): CommentTextPart => {
    if (item.type === "mention") return { text: `@${names.person(item.userId) ?? "?"}`, mention: true };
    if (item.type === "file") return { text: names.file?.(item.fileId) ?? SOME_FILE, mention: false };
    return { text: item.type === "break" ? "\n" : item.type === "page" ? (names.page(item.pageId) ?? HIDDEN_PAGE) : item.text, mention: false };
  };
  const plain = (text: string): CommentTextPart => ({ text, mention: false });
  const lines = (blocks: CommentBlock[]): CommentTextPart[][] =>
    blocks.flatMap((block): CommentTextPart[][] => {
      if (block.type === "paragraph") {
        const found: CommentTextPart[][] = [[]];
        const withFile = new Set<CommentTextPart[]>();
        let unsaid = false;
        for (const item of block.content) {
          const { text: words, mention } = part(item);
          // One space is left between the words around a file of which nothing is said.
          const text = unsaid && /(^|\s)$/.test(found.at(-1)!.at(-1)?.text ?? "") ? words.replace(/^ /, "") : words;
          unsaid = item.type === "file" ? !words : unsaid && !words;
          text.split("\n").forEach((line, at) => {
            if (at) found.push([]);
            if (line) found.at(-1)!.push({ text: line, mention });
          });
          if (item.type === "file") withFile.add(found.at(-1)!);
        }
        // Where a file stood alone and nothing is said of it there, no empty line is left.
        return found.filter((line) => !withFile.has(line) || line.some(({ text }) => text.trim()));
      }
      if (block.type === "code") return block.text.split("\n").map((line) => [plain(line)]);
      if (block.type === "quote") return lines(block.content).map((line) => [plain("> "), ...line]);
      return block.items.flatMap((item, index) => {
        const sign = block.start === null ? "- " : `${block.start + index}. `;
        return lines(item).map((line, at) => [plain(at ? " ".repeat(sign.length) : sign), ...line]);
      });
    });
  const parts: CommentTextPart[] = [];
  for (const next of lines(parseComment(body)).flatMap((line, at) => (at ? [plain("\n"), ...line] : line))) {
    const last = parts.at(-1);
    if (last && !last.mention && !next.mention) last.text += next.text;
    else parts.push({ ...next });
  }
  return parts;
}

/**
 * A comment as plain text, for everything that shows it without its formatting: notices, e-mails, pushes, the activity
 * list, backlinks. The signs of bold, italic, code and links are left out, those of lists and quotes stay; of a link
 * there are its words. A plain comment is as it was written, but for its mentions.
 */
export function commentAsText({ body, format }: CommentText, names: CommentNames): string {
  if (format === "plain") return commentPlainText(body, names.person);
  return commentTextParts(body, names)
    .map(({ text }) => text)
    .join("");
}

/**
 * A comment as it is stored. Links to pages of this server lose their words, however they were written; all else stays
 * as it was sent. One with nothing in its marks (a block of code without code) is plain, so that it isn't an empty one.
 */
export function storedComment({ body, format }: CommentText, origin: string): CommentText {
  if (format === "plain") return { body, format };
  const reading: Reading = { origin };
  const blocks = parseComment(body, reading);
  if (!blocks.length) return { body, format: "plain" };
  return { body: reading.otherwise ? writeComment(blocks) : body, format };
}

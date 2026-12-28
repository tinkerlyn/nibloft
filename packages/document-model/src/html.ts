import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { FRAGMENT_DEPTH, FRAGMENT_VERSION, type CleanFragment } from "./fragment";
import type { Attributes, InlineAtomName } from "./schema";

/**
 * The HTML of the web's editor, written and read without a DOM: what its clipboard holds (ProseMirror's
 * `serializeForClipboard` with the web's schema), also after a browser has written it to the system's pasteboard.
 * Reading knows that HTML and no other, and vouches for nothing: `readFragment` reads what comes out of it.
 */

/** The longest HTML that is read, in UTF-16 units: a browser adds styles many times as long as the text. */
export const HTML_LIMIT = 1024 * 1024;
/** The deepest nesting of elements: a to-do has three for its two blocks, and marks nest in each other. */
const ELEMENT_DEPTH = 4 * FRAGMENT_DEPTH;
/** The most elements and pieces of text that are read: several times what the most that is pasted (`COPY_LIMIT`) needs. */
export const HTML_PARTS = 20_000;

// Writing

export interface HtmlLabels {
  /** The text an inline node is shown as, for other apps: this package and the web read its attributes. */
  label(name: InlineAtomName, attrs: Attributes): string;
  /** The address of a page of this server. */
  pageAddress(pageId: string): string;
  /** A page's title, where it is known: a Document holds only its ID. */
  pageTitle(pageId: string): string | undefined;
}

type Values = Record<string, unknown>;

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\u00a0": "&nbsp;" };
const escaped = (text: unknown) => String(text).replace(/[&<>"\u00a0]/g, (character) => escapes[character]!);

/** An element. Attributes without a value (null, undefined, false) are left out. */
function element(name: string, values: Values, content?: string): string {
  const attrs = Object.entries(values).map(([key, value]) => (value == null || value === false ? "" : ` ${key}="${escaped(value)}"`));
  return `<${name}${attrs.join("")}>${content === undefined ? "" : `${content}</${name}>`}`;
}

const outside = { target: "_blank", rel: "noopener noreferrer nofollow" };

function marked({ type, attrs }: Mark, content: string): string {
  switch (type.name) {
    case "bold":
      return element("strong", {}, content);
    case "italic":
      return element("em", {}, content);
    case "underline":
      return element("u", {}, content);
    case "strike":
      return element("s", {}, content);
    case "code":
      return element("code", {}, content);
    case "link":
      return element("a", { ...outside, href: attrs.href, title: attrs.title, "data-icon": attrs.icon }, content);
    case "textColor":
      return element("span", { "data-color": attrs.color, class: "nt-text-color" }, content);
    default:
      return element("mark", { "data-color": `${attrs.color ?? "yellow"}-bg`, class: "nt-highlight" }, content);
  }
}

function atom({ type, attrs }: ProseMirrorNode, labels: HtmlLabels): string {
  const label = escaped(labels.label(type.name as InlineAtomName, attrs));
  switch (type.name) {
    case "linkChip":
      return element(
        "a",
        { "data-link-chip": "", "data-title": attrs.title, "data-icon": attrs.icon, class: "link-chip", href: attrs.href, ...outside },
        label,
      );
    case "pageLink": {
      const [look, href] = attrs.pageId ? ["page-link", labels.pageAddress(attrs.pageId)] : ["page-link page-link-private", null];
      const title = attrs.pageId ? (labels.pageTitle(attrs.pageId) ?? null) : attrs.title;
      return element("a", { "data-page-link": attrs.pageId ?? "", "data-title": title, class: look, href }, label);
    }
    case "dateMention":
      return element("span", { "data-date-mention": "", "data-date": attrs.date ?? "", class: "date-mention" }, label);
    case "userMention":
      return element(
        "span",
        { "data-user-mention": "", "data-user-id": attrs.userId ?? "", "data-group-id": attrs.groupId, class: "user-mention" },
        `@${escaped(attrs.name)}`,
      );
    default:
      return element("span", { "data-latex": attrs.latex, "data-math-inline": "", class: "math-inline" }, `$${escaped(attrs.latex)}$`);
  }
}

/** The HTML of a fragment, as the web's editor puts it on the clipboard. */
export function writeHtml({ slice }: CleanFragment, labels: HtmlLabels): string {
  let { content, openStart, openEnd } = slice;
  // What only holds the rest is told beside it, as ProseMirror does.
  const context: unknown[] = [];
  while (openStart > 1 && openEnd > 1 && content.childCount === 1 && content.firstChild!.childCount === 1) {
    const { type, attrs, content: inner } = content.firstChild!;
    context.push(type.name, attrs);
    content = inner;
    openStart--;
    openEnd--;
  }
  const write = (node: ProseMirrorNode, header: Values = {}): string => {
    const { type, attrs } = node;
    const inside = () => node.content.content.map((child) => write(child)).join("");
    const color = { "data-color": attrs.color };
    const line = { ...header, ...color, style: attrs.textAlign && `text-align: ${attrs.textAlign};` };
    switch (type.name) {
      case "text":
        return node.marks.reduceRight((html, mark) => marked(mark, html), escaped(node.text));
      case "hardBreak":
        return element("br", {});
      case "paragraph":
        return element("p", line, inside());
      case "heading":
        return element(`h${attrs.level}`, line, inside());
      case "codeBlock": {
        const code = element("code", { class: attrs.language && `language-${attrs.language}` }, inside());
        return element("pre", { ...header, "data-wrap": attrs.wrap ? "" : null }, code);
      }
      case "horizontalRule":
        return element("hr", header);
      case "bulletList":
        return element("ul", header, inside());
      case "orderedList":
        return element("ol", { ...header, start: attrs.start === 1 ? null : attrs.start, type: attrs.type }, inside());
      case "taskList":
        return element("ul", { ...header, "data-type": "taskList" }, inside());
      case "listItem":
        return element("li", { ...header, ...color }, inside());
      case "taskItem": {
        const box = element("label", {}, element("input", { type: "checkbox", checked: attrs.checked && "checked" }) + element("span", {}, ""));
        const values = { "data-checked": attrs.checked ? "true" : "false", "data-repeat": attrs.repeat, "data-type": "taskItem" };
        return element("li", { ...header, ...color, ...values }, box + element("div", {}, inside()));
      }
      case "blockquote":
        return element("blockquote", { ...header, ...color }, inside());
      case "callout":
        return element("div", { ...header, ...color, "data-callout": "", "data-emoji": attrs.emoji ?? "", class: "callout" }, inside());
      case "details":
        return element("details", { ...header, ...color, "data-level": attrs.level }, inside());
      case "detailsSummary":
        return element("summary", header, inside());
      case "detailsContent":
        return element("div", { ...header, "data-type": "detailsContent" }, inside());
      default:
        return atom(node, labels);
    }
  };
  const header = { "data-pm-slice": `${openStart} ${openEnd} ${JSON.stringify(context)}` };
  return content.content.map((node, index) => write(node, index ? {} : header)).join("");
}

// Reading

interface Element {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly children: (Element | string)[];
}

/** Elements without an end tag, and those whose content is no text to show. */
const EMPTY = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const SILENT = new Set(["head", "iframe", "noscript", "object", "script", "style", "svg", "template", "textarea", "title"]);
/** Elements that stand in a line; any other one starts and ends one. */
const INLINE = new Set(
  "a abbr acronym b bdi bdo big cite code data del dfn em font i img ins kbd label mark output q ruby s samp small span strike strong sub sup time tt u var wbr".split(
    " ",
  ),
);

const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
const unescaped = (text: string) =>
  text.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-z]{2,4}));/g, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return Object.hasOwn(named, name) ? named[name]! : whole;
    const code = decimal ? Number(decimal) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });

/** The elements of some HTML; undefined if they nest too deep or are too many. Reads each character a fixed number of times. */
function parse(html: string): Element | undefined {
  const root: Element = { name: "", attrs: new Map(), children: [] };
  const open = [root];
  let parts = 0;
  const attribute = /[\s/]*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;
  const say = (text: string) => {
    if (!text) return;
    parts++;
    open.at(-1)!.children.push(unescaped(text));
  };
  let at = 0;
  while (at < html.length) {
    if (parts > HTML_PARTS) return undefined;
    const start = html.indexOf("<", at);
    if (start < 0) break;
    say(html.slice(at, start));
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const name = /[a-zA-Z][^\s/>]{0,40}/y;
    const closes = html[start + 1] === "/";
    name.lastIndex = start + (closes ? 2 : 1);
    const found = name.exec(html)?.[0].toLowerCase();
    if (!found) {
      // A declaration (`<!DOCTYPE html>`), or a "<" that starts nothing.
      const declares = closes || html[start + 1] === "!" || html[start + 1] === "?";
      if (!declares) say("<");
      const end = declares ? html.indexOf(">", start) : start;
      at = end < 0 ? html.length : end + 1;
      continue;
    }
    if (closes) {
      const end = html.indexOf(">", name.lastIndex);
      at = end < 0 ? html.length : end + 1;
      let depth = open.length - 1;
      while (depth > 0 && open[depth]!.name !== found) depth--;
      if (depth > 0) open.length = depth;
      continue;
    }
    const attrs = new Map<string, string>();
    attribute.lastIndex = at = name.lastIndex;
    for (let match = attribute.exec(html); match; match = attribute.exec(html)) {
      at = attribute.lastIndex;
      const key = match[1]!.toLowerCase();
      if (!attrs.has(key)) attrs.set(key, unescaped(match[2] ?? match[3] ?? match[4] ?? ""));
    }
    const end = html.indexOf(">", at);
    at = end < 0 ? html.length : end + 1;
    const element: Element = { name: found, attrs, children: [] };
    parts++;
    open.at(-1)!.children.push(element);
    if (EMPTY.has(found)) continue;
    if (SILENT.has(found) && found !== "head") {
      const finish = new RegExp(`</${found}`, "gi");
      finish.lastIndex = at;
      at = finish.exec(html)?.index ?? html.length;
    }
    if (open.length > ELEMENT_DEPTH) return undefined;
    open.push(element);
  }
  say(html.slice(at));
  return root;
}

const textOf = (element: Element): string => element.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");

type Raw = Record<string, unknown>;

/** The marks an element puts on its text, by the web's own rules for them. */
function markOf({ name, attrs }: Element): Raw | undefined {
  switch (name) {
    case "strong":
    case "b":
      return { type: "bold" };
    case "em":
    case "i":
      return { type: "italic" };
    case "u":
      return { type: "underline" };
    case "s":
    case "del":
    case "strike":
      return { type: "strike" };
    case "code":
      return { type: "code" };
    case "a":
      return attrs.has("href") ? { type: "link", attrs: { href: attrs.get("href"), title: attrs.get("title"), icon: attrs.get("data-icon") } } : undefined;
    case "span":
      return attrs.has("data-color") ? { type: "textColor", attrs: { color: attrs.get("data-color") } } : undefined;
    case "mark":
      return { type: "highlight", attrs: { color: attrs.get("data-color")?.replace(/-bg$/, "") } };
    default:
      return undefined;
  }
}

/** The inline node an element stands for, without the text it is shown as. */
function atomOf(element: Element): { type: string; attrs: Raw } | undefined {
  const { name, attrs } = element;
  if (name === "a" && attrs.has("data-link-chip")) {
    return { type: "linkChip", attrs: { href: attrs.get("href"), title: attrs.get("data-title") ?? textOf(element), icon: attrs.get("data-icon") } };
  }
  if (name === "a" && (attrs.has("data-page-link") || (attrs.has("href") && attrs.get("class")?.split(/\s+/).includes("page-link")))) {
    const title =
      attrs.get("data-title") ??
      textOf(element)
        .trim()
        .replace(/^📄\s+/u, "");
    return { type: "pageLink", attrs: { pageId: attrs.get("data-page-link"), title, href: attrs.get("href") } };
  }
  if (name !== "span") return undefined;
  if (attrs.has("data-date-mention")) return { type: "dateMention", attrs: { date: attrs.get("data-date") } };
  if (attrs.has("data-math-inline")) return { type: "mathInline", attrs: { latex: attrs.get("data-latex") } };
  if (!attrs.has("data-user-mention")) return undefined;
  const [userId, groupId] = [attrs.get("data-user-id"), attrs.get("data-group-id")];
  return { type: "userMention", attrs: { userId, groupId, name: textOf(element).replace(/^@/, "") } };
}

/** The block an element stands for: one the model does not know has a name it does not know. */
function blockOf({ name, attrs, children }: Element): { type: string; attrs?: Raw } {
  const color = attrs.get("data-color");
  // A browser adds its own declarations; the last one counts.
  const align = () => [...(attrs.get("style") ?? "").matchAll(/(?:^|;)\s*text-align\s*:\s*([a-z]+)/gi)].at(-1)?.[1]?.toLowerCase();
  switch (name) {
    case "p":
      return { type: "paragraph", attrs: { color, textAlign: align() } };
    case "h1":
    case "h2":
    case "h3":
      return { type: "heading", attrs: { level: Number(name[1]), color, textAlign: align() } };
    case "ul":
      return { type: attrs.get("data-type") === "taskList" ? "taskList" : "bulletList" };
    case "ol":
      return { type: "orderedList", attrs: { start: parseInt(attrs.get("start") ?? "1", 10), type: attrs.get("type") } };
    case "li":
      return attrs.get("data-type") === "taskItem"
        ? { type: "taskItem", attrs: { color, checked: attrs.get("data-checked") === "true", repeat: attrs.get("data-repeat") } }
        : { type: "listItem", attrs: { color } };
    case "blockquote":
      return { type: "blockquote", attrs: { color } };
    case "details":
      return { type: "details", attrs: { color, level: Number(attrs.get("data-level")) || null } };
    case "summary":
      return { type: "detailsSummary" };
    case "hr":
      return { type: "horizontalRule" };
    case "pre": {
      const [code] = children;
      const names = typeof code === "object" ? code.attrs.get("class")?.split(/\s+/) : undefined;
      return { type: "codeBlock", attrs: { language: names?.find((name) => /^language-./.test(name))?.slice(9), wrap: attrs.has("data-wrap") } };
    }
    default:
      if (name === "div" && attrs.get("data-type") === "detailsContent") return { type: "detailsContent" };
      return attrs.has("data-callout") ? { type: "callout", attrs: { color, emoji: attrs.get("data-emoji") } } : { type: "unknown block" };
  }
}

/** A space that a browser wrote as one that does not break, in an element of its own. */
const isSpace = ({ name, attrs, children }: Element) =>
  name === "span" &&
  children.length === 1 &&
  children[0] === "\u00a0" &&
  (attrs.get("class") === "Apple-converted-space" || (!attrs.has("class") && !attrs.has("style")));

/** The nodes of an element's children, put behind those of `nodes`. `line`: they stand in a line of text, not among blocks. */
function nodesOf(parent: Element, marks: readonly Raw[], line: boolean, nodes: Raw[] = []): Raw[] {
  parent.children.forEach((child, index) => {
    if (typeof child === "string") return void ((line || /\S/.test(child)) && nodes.push({ type: "text", text: child, marks }));
    if (SILENT.has(child.name)) return;
    // One that ends a block only keeps it from being empty, as ProseMirror reads it.
    if (child.name === "br") return void ((index < parent.children.length - 1 || INLINE.has(parent.name)) && nodes.push({ type: "hardBreak" }));
    // Such as the charset that browsers put before all of it: a block without content would be its first one.
    if (EMPTY.has(child.name) && child.name !== "hr") return;
    if (isSpace(child)) return void nodes.push({ type: "text", text: " ", marks });
    const atom = atomOf(child);
    if (atom) return void nodes.push({ ...atom, content: [{ type: "text", text: textOf(child), marks }] });
    if (child.name === "html" || child.name === "body") return void nodesOf(child, marks, line, nodes);
    const mark = markOf(child);
    if (INLINE.has(child.name)) return void nodesOf(child, mark ? [...marks, mark] : marks, line || !!mark, nodes);
    const block = blockOf(child);
    // A to-do's checkbox is no text, and its content has an element of its own, as that of a code block has.
    const wrapper = block.type === "taskItem" ? "div" : block.type === "codeBlock" ? "code" : undefined;
    const holder = wrapper ? { ...child, children: child.children.flatMap((inner) => unwrapped(inner, wrapper)) } : child;
    nodes.push({ ...block, content: nodesOf(holder, marks, ["paragraph", "heading", "codeBlock", "detailsSummary"].includes(block.type)) });
  });
  return nodes;
}

const unwrapped = (child: Element | string, wrapper: string) => {
  if (typeof child === "string" || (child.name !== "label" && child.name !== wrapper)) return [child];
  return child.name === "label" ? [] : child.children;
};

function sliceHeader(element: Element): string | undefined {
  for (const child of element.children) {
    const header = typeof child === "string" ? undefined : (child.attrs.get("data-pm-slice") ?? sliceHeader(child));
    if (header !== undefined) return header;
  }
}

/**
 * The fragment that HTML of the web's editor holds, for `readFragment`. Undefined for any other HTML: that of another app
 * is not read, nor is any over a limit.
 */
export function readHtml(html: string): unknown {
  if (html.length > HTML_LIMIT || !html.includes("data-pm-slice")) return undefined;
  const root = parse(html);
  const [, openStart, openEnd, around] = /^(\d{1,3}) (\d{1,3})(?: -\d+)? ([^]*)$/.exec((root && sliceHeader(root)) ?? "") ?? [];
  if (!root || !openStart || !openEnd) return undefined;
  let content = nodesOf(root, [], false);
  let depth = 0;
  for (const [type, attrs] of contextOf(around!).reverse()) {
    content = [{ type, attrs, content }];
    depth++;
  }
  return { version: FRAGMENT_VERSION, openStart: Number(openStart) + depth, openEnd: Number(openEnd) + depth, content };
}

/** The blocks around the content, the outermost first: names and attributes in turn. */
function contextOf(text: string): [type: unknown, attrs: unknown][] {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return Array.from({ length: Math.floor(list.length / 2) }, (_, index) => [list[2 * index], list[2 * index + 1]]);
}

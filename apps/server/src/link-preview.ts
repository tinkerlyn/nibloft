import { HttpError } from "./http.js";
import { outboundRequest } from "./net.js";
import { seeker } from "./scan.js";
import { t, type LinkPreview } from "@nibloft/shared";

/**
 * Preview of a link (title, description, image, the site's icon), read from the linked page's meta tags. Used by link
 * chips, link cards and plugins. Only pages on the internet are read (see net.ts), unless `allowPrivate` is set.
 */

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 6000;
const CACHE_MS = 60 * 60 * 1000;
const cache = new Map<string, { at: number; data: LinkPreview }>();

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (m, h: string) => safeCodePoint(parseInt(h, 16)) ?? m)
    .replace(/&#(\d+);/g, (m, d: string) => safeCodePoint(Number(d)) ?? m)
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

function safeCodePoint(n: number): string | null {
  try {
    return String.fromCodePoint(n);
  } catch {
    return null;
  }
}

type Attributes = Record<string, string>;

/**
 * The <meta> and <link> tags of a page and its first <title>, read in one pass. Comments, scripts and styles are skipped,
 * and a tag ends at the latest where the next one starts, so that each part of the page is read once, whatever it holds.
 */
function readTags(html: string) {
  const metas: Attributes[] = [];
  const links: Attributes[] = [];
  let title: string | null = null;
  const next = {
    tag: seeker(html, /<(?:meta|link)\s/gi),
    title: seeker(html, /<title[\s/>]/gi),
    bracket: seeker(html, />/g),
    '"': seeker(html, /"/g),
    "'": seeker(html, /'/g),
  };
  const closing = { "!--": seeker(html, /-->/g), title: seeker(html, /<\/title/gi), script: seeker(html, /<\/script/gi), style: seeker(html, /<\/style/gi) };

  /** The attributes of the tag whose name ends at `at`, and where the tag ends; null when the page ends first. */
  function readTag(at: number): { attrs: Attributes; end: number } | null {
    const limit = Math.min(next.tag(at), html.length);
    const attrs: Attributes = {};
    const until = (stop: RegExp) => {
      const start = at;
      while (at < limit && !stop.test(html[at]!)) at++;
      return html.slice(start, at);
    };
    while (at < limit) {
      until(/[^\s/"']/);
      if (html[at] === ">") return { attrs, end: at + 1 };
      // Its ">" is missing: another tag starts.
      if (html[at] === "<") break;
      const name = until(/[\s/"'=>]/).toLowerCase();
      until(/\S/);
      if (html[at] !== "=") continue;
      at++;
      until(/\S/);
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        at++;
        const close = next[quote](at);
        // Quotes left open would take in what follows the tag: it then ends at its first ">", without that attribute.
        if (close >= limit || (html.slice(at, close).includes(">") && !/[\s/>]/.test(html[close + 1] ?? ">"))) continue;
        attrs[name] = html.slice(at, close);
        at = close + 1;
      } else {
        const value = until(/[\s>]/);
        if (value) attrs[name] = value;
      }
    }
    return at < html.length ? { attrs, end: at } : null;
  }

  const opening = /<(?:!--|(meta|link)\s|(title|script|style)(?=[\s/>]))/gi;
  for (let m; (m = opening.exec(html));) {
    const after = opening.lastIndex;
    if (m[1]) {
      const tag = readTag(after);
      if (!tag) continue;
      (m[1].toLowerCase() === "meta" ? metas : links).push(tag.attrs);
      opening.lastIndex = tag.end;
      continue;
    }
    const kind = (m[2]?.toLowerCase() ?? "!--") as keyof typeof closing;
    // "<!-->" is a whole comment.
    const start = kind === "!--" ? m.index + 2 : next.bracket(after) + 1;
    const end = closing[kind](Math.min(start, html.length));
    // Never closed, or closed at once ("<script … />" in XHTML): what follows is read.
    if (end === Infinity || ((kind === "script" || kind === "style") && html[start - 2] === "/")) continue;
    if (kind === "title") {
      if (end > Math.min(next.tag(after), next.title(after))) continue;
      title ??= html.slice(start, end);
    }
    opening.lastIndex = end + 3;
  }
  return { metas, links, title };
}

/** A web address found in the page, made absolute; null when it isn't http(s). */
function absolute(value: string | undefined | null, base: URL): string | null {
  if (!value) return null;
  try {
    const url = new URL(decode(value), base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The preview of a link that couldn't be read: its own address. */
export function fallbackPreview(url: URL): LinkPreview {
  const site = url.hostname.replace(/^www\./, "");
  return { url: url.href, title: site, description: "", image: null, icon: `${url.origin}/favicon.ico`, site };
}

/** Title, description, image, icon and site name from a page's HTML (Open Graph first). */
export function extractLinkMeta(html: string, base: URL): LinkPreview {
  const meta: Record<string, string> = {};
  const tags = readTags(html.slice(0, MAX_BYTES));
  for (const attrs of tags.metas) {
    const key = (attrs.property ?? attrs.name ?? "").toLowerCase();
    if (key && attrs.content !== undefined && !(key in meta)) meta[key] = decode(attrs.content);
  }
  // The site's icon: a declared one ("icon", "shortcut icon"), else the touch icon, else /favicon.ico.
  let icon: string | null = null;
  let touchIcon: string | null = null;
  for (const attrs of tags.links) {
    const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
    if (!icon && rel.includes("icon")) icon = absolute(attrs.href, base);
    else if (!touchIcon && (rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed"))) touchIcon = absolute(attrs.href, base);
  }
  const fallback = fallbackPreview(base);
  const title = meta["og:title"] || meta["twitter:title"] || decode(tags.title ?? "");
  return {
    url: base.href,
    title: (title || fallback.title).slice(0, 300),
    description: (meta["og:description"] || meta["description"] || meta["twitter:description"] || "").slice(0, 500),
    image: absolute(meta["og:image"] || meta["og:image:url"] || meta["twitter:image"], base),
    icon: icon ?? touchIcon ?? fallback.icon,
    site: (meta["og:site_name"] || fallback.site).slice(0, 100),
  };
}

function charsetOf(contentType: string, body: Buffer): string {
  const declared = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^<>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  return declared?.toLowerCase() ?? "utf-8";
}

/** Pages that a person may have the server read in a minute: for link chips and web links together (`app.pageReadAllowed`), and as many for plugins. */
export const LINK_PREVIEWS_PER_MINUTE = 60;

/** The address of a page to preview, as someone typed it: http(s) only. */
export function previewAddress(raw: unknown): URL {
  const url = URL.parse(String(raw ?? ""));
  if (url?.protocol !== "http:" && url?.protocol !== "https:") throw new HttpError(400, "bad_url", t("link.invalid"));
  return url;
}

/** Reads the preview of a link; an unreachable page (or one on the local network) gives its address only. */
export async function fetchLinkPreview(url: URL, { allowPrivate = false, request = outboundRequest } = {}): Promise<LinkPreview> {
  // What was read with the local network allowed is never an answer for those who may not read it.
  const key = `${allowPrivate ? "local" : "internet"} ${url.href}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  let data = fallbackPreview(url);
  try {
    // Each address on the way (redirections included) is checked as the connection is made.
    const res = await request(url, {
      allowPrivate,
      maxRedirects: 4,
      maxBytes: MAX_BYTES,
      timeoutMs: TIMEOUT_MS,
      headers: { "user-agent": "Mozilla/5.0 (compatible; Nibloft link preview)", accept: "text/html,application/xhtml+xml" },
    });
    const type = String(res.headers["content-type"] ?? "");
    if (res.ok && type.includes("html")) {
      let html: string;
      try {
        html = new TextDecoder(charsetOf(type, res.body)).decode(res.body);
      } catch {
        html = new TextDecoder().decode(res.body);
      }
      data = { ...extractLinkMeta(html, res.url), url: url.href };
    }
  } catch {
    // Unreachable or refused: the link shows its own address.
  }
  if (cache.size > 500) cache.clear();
  cache.set(key, { at: Date.now(), data });
  return data;
}

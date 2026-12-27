import { HttpError } from "./http.js";
import { outboundRequest } from "./net.js";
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

function attributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) attrs[m[1]!.toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? "";
  return attrs;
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
  const head = html.slice(0, MAX_BYTES);
  const meta: Record<string, string> = {};
  for (const tag of head.match(/<meta\s[^>]*>/gi) ?? []) {
    const attrs = attributes(tag);
    const key = (attrs.property ?? attrs.name ?? "").toLowerCase();
    if (key && attrs.content !== undefined && !(key in meta)) meta[key] = decode(attrs.content);
  }
  // The site's icon: a declared one ("icon", "shortcut icon"), else the touch icon, else /favicon.ico.
  let icon: string | null = null;
  let touchIcon: string | null = null;
  for (const tag of head.match(/<link\s[^>]*>/gi) ?? []) {
    const attrs = attributes(tag);
    const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
    if (!icon && rel.includes("icon")) icon = absolute(attrs.href, base);
    else if (!touchIcon && (rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed"))) touchIcon = absolute(attrs.href, base);
  }
  const fallback = fallbackPreview(base);
  const title = meta["og:title"] || meta["twitter:title"] || decode(/<title[^>]*>([^<]*)<\/title>/i.exec(head)?.[1] ?? "");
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
  const declared = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  return declared?.toLowerCase() ?? "utf-8";
}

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

/**
 * Links in pages come in three styles:
 * - "link": text with a link mark, as written (it may start with an icon);
 * - "chip": a link drawn as a small box with an icon and a name, inside the text (node `linkChip`);
 * - "card": a card with an image, a title and a description, in a grid of cards (node `linkCards`).
 */
export type LinkStyle = "link" | "chip" | "card";

/** What the server finds in a linked page: see GET /api/link-preview. */
export interface LinkPreview {
  url: string;
  title: string;
  description: string;
  /** The page's image (Open Graph), or null. */
  image: string | null;
  /** The site's icon. */
  icon: string | null;
  site: string;
}

/** One card of a `linkCards` block. */
export interface LinkCard {
  href: string;
  title: string;
  description: string;
  /** Image at the top of the card: an uploaded file or a web address; null for none. */
  image: string | null;
  /**
   * Icon before the title: an emoji, an uploaded icon ("custom:…"), a web address (the site's icon, found by the
   * preview), or null for none.
   */
  icon: string | null;
}

// Browsers treat a backslash like a slash during HTTP(S) URL parsing and remove tabs and newlines.
const INTERNAL_HREF = /^(\/(?![/\\]|%2f|%5c)|#)/i;
const EXTERNAL_HREF = /^(https?:\/\/|mailto:|tel:)/i;
const URL_CONTROLS = /[\t\r\n]/;

/** The address to keep for what someone typed or pasted ("example.com" → "https://example.com"); null when unusable. */
export function normalizeHref(raw: string): string | null {
  const text = raw.trim();
  if (!text || URL_CONTROLS.test(text)) return null;
  if (INTERNAL_HREF.test(text)) return text;
  // An explicitly pasted network address becomes an absolute HTTPS link.
  if (/^\/\/[^/\\]/.test(text) && !/\s/.test(text)) return linkHref(`https:${text}`);
  // An e-mail address: one "@", then a domain with a dot inside it.
  if (/^[^\s@/:]+@[^\s@/]+$/.test(text) && text.slice(text.indexOf("@") + 2, -1).includes(".")) return `mailto:${text}`;
  const href = linkHref(text);
  return href && !/\s/.test(href) ? href : null;
}

/** The href to draw in a page, or undefined when it could run code. */
export function safeHref(href: unknown): string | undefined {
  if (typeof href !== "string") return undefined;
  const value = href.trim();
  return !URL_CONTROLS.test(value) && (INTERNAL_HREF.test(value) || EXTERNAL_HREF.test(value)) ? value : undefined;
}

/** Where a link cell leads. A hostname entered without a scheme becomes an HTTPS link. */
export function linkHref(value: string): string | null {
  const v = value.trim();
  if (!v || URL_CONTROLS.test(v)) return null;
  if (INTERNAL_HREF.test(v)) return v;
  if (/^[/\\]/.test(v)) return null;
  const external = EXTERNAL_HREF.test(v);
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(v.replace(/[\u0000-\u0020]/g, ""));
  // "example.com:8080/x" is a host and a port.
  if (!external && scheme && !/^[a-z0-9.-]+:\d+(\/|$)/i.test(v)) return null;
  const href = external ? v : `https://${v}`;
  try {
    new URL(href);
    return href;
  } catch {
    return null;
  }
}

/** A pasted text that is one web address, and nothing else. */
export function isBareUrl(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

/** A short form of an address to show: "example.com/path". */
export function displayHref(href: string): string {
  try {
    const url = new URL(href);
    if (url.protocol === "mailto:" || url.protocol === "tel:") return url.pathname;
    const path = url.pathname === "/" ? "" : url.pathname;
    return `${url.hostname.replace(/^www\./, "")}${path}${url.search}`;
  } catch {
    return href;
  }
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const optional = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 2000) : null);

/** The cards of a `linkCards` block, as stored (anything unreadable is left out). */
export function linkCards(value: unknown): LinkCard[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => ({
      href: str(c.href, 2000),
      title: str(c.title, 300),
      description: str(c.description, 1000),
      image: optional(c.image),
      icon: optional(c.icon),
    }));
}

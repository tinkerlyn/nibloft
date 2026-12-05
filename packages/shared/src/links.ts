import { linkHref } from "./databases.js";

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

/** Addresses a link may lead to: web pages, e-mail, phone numbers, and pages of this site. */
const SAFE_HREF = /^(https?:\/\/|mailto:|tel:|\/(?!\/)|#)/i;

/** The address to keep for what someone typed or pasted ("example.com" → "https://example.com"); null when unusable. */
export function normalizeHref(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  // A page of this site, or a place in this page.
  if (/^(\/(?!\/)|#)/.test(text)) return text;
  // An address without its scheme ("//example.com").
  if (text.startsWith("//")) return normalizeHref(`https:${text}`);
  if (/^[^\s@/:]+@[^\s@/]+\.[^\s@/]+$/.test(text)) return `mailto:${text}`;
  const href = linkHref(text);
  return href && !/\s/.test(href) ? href : null;
}

/** The href to draw in a page, or undefined when it could run code. */
export function safeHref(href: unknown): string | undefined {
  return typeof href === "string" && SAFE_HREF.test(href.trim()) ? href.trim() : undefined;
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

import { normalizeHref } from "../../reuse/content";
import type { CopyRules } from "../../reuse/document";
import { parseTaskRepeat } from "../../reuse/tasks";
import { linkTarget, type PageTitles } from "../read/model";
import type { Describe } from "./adapter";

/** A page of the web app, or of a public share of it (`PAGE_PATH` in apps/web/src/editor/pageLinks.ts). */
const PAGE_PATH = /^\/(?:page|p\/[\w-]+)\/([\w-]+)\/?(?:[?#].*)?$/;

/** An address as a typed link has it, or null for one that no link can have here (`setLink`). */
export function typedAddress(href: string): string | null {
  const address = normalizeHref(href);
  return address && linkTarget(address) ? address : null;
}

/**
 * What the document model asks of the account when content is copied, and when it reads what a pasteboard holds, which any
 * app can have written: addresses and repeats pass the checks of typed ones, and a page is one of this server or a link.
 */
export function copyRules(describe: Describe, { issuer, pageTitle }: { issuer?: string; pageTitle?: PageTitles } = {}): CopyRules {
  const origin = issuer ? new URL(issuer).origin : "";
  const label: CopyRules["label"] = (name, attrs) => describe.atom({ name, attrs });
  return {
    address: typedAddress,
    repeat: (rule) => (parseTaskRepeat(rule) ? rule : null),
    page: (href) => PAGE_PATH.exec(origin && href.startsWith(`${origin}/`) ? href.slice(origin.length) : href)?.[1] ?? null,
    pageAddress: (pageId) => `${origin}/page/${pageId}`,
    pageTitle: (pageId) => pageTitle?.(pageId) || undefined,
    // As the web's editor shows a page link where nothing but HTML is.
    label: (name, attrs) => (name === "pageLink" ? `📄 ${label(name, attrs)}` : label(name, attrs)),
    opaque: (inline, block) => describe.opaque(inline, block),
    // What the plain text of a copy has in its place (`plainText` in protocol.ts).
    card: (block) => {
      const { preview, label } = describe.card(block);
      return preview ?? label;
    },
  };
}

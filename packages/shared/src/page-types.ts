import { z } from "zod";
import type { ArrangedSection } from "./page-arrangement.js";
import type { PageKind } from "./pages.js";

export const OPTIONAL_PAGE_TYPES = ["file", "notebook", "whiteboard"] as const;
export const PAGE_TYPES = ["document", ...OPTIONAL_PAGE_TYPES] as const;
export type KnownPageType = (typeof PAGE_TYPES)[number];
export const jsonPageTypeSchema = z.enum(["document", "notebook", "whiteboard"]);
export const pageTypeDeclarationSchema = z.enum(PAGE_TYPES);
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** Unknown explicit types remain visible to older clients. Structural pages have no external body type. */
export function resolvePageType(kind: PageKind, stored: string | null): string | null {
  return kind === "page" || kind === "row" ? (stored ?? "document") : null;
}

/**
 * Whether a page or row opens the Document editor. A payload saved before page types existed (the web app's offline
 * copy) has no `pageType`: it is a Document, like a stored NULL.
 */
export function hasDocumentBody(page: { kind: string; pageType?: string | null }): boolean {
  return (page.kind === "page" || page.kind === "row") && (page.pageType ?? "document") === "document";
}

export const pageTypeSettings = z.object({
  file: z.boolean().default(false),
  notebook: z.boolean().default(false),
  whiteboard: z.boolean().default(false),
});

export interface PageTypeCapabilities {
  pageTypes: { supported: KnownPageType[]; creatable: KnownPageType[] };
}

export interface DocumentBody {
  pageType: "document";
  schemaVersion: 1;
  content: string;
}

export interface FileBody {
  pageType: "file";
  schemaVersion: 1;
  revision: 1;
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  pageCount?: number;
  actions: ("annotate" | "download")[];
}

export interface PublicFileBody {
  pageType: "file";
  filename: string;
  mimeType: string;
  size: number;
  pageCount?: number;
  url: string;
}

/** What stands on a public page of a row: its text, or properties (`ArrangedSection`), which are named by the columns sent with it. */
export type PublicSection = { kind: "text" } | ({ kind: "properties" } & ArrangedSection);
/** How that page is arranged, finished: only what visitors see, and nothing of what they don't. See apps/server/src/public-presentation.ts. */
export interface PublicLayout {
  header: { icon: "above" | "beside" | "none"; pinned: string[] };
  /** At least one. One alone has no name. */
  tabs: { name: string; main: PublicSection[]; side: PublicSection[] }[];
}

export interface UnsupportedBody {
  pageType: string | null;
  schemaVersion: 1;
  unsupported: true;
}

export type PageBody = DocumentBody | FileBody | UnsupportedBody;

/** A copy makes a new body for each typed page: rows of a type closed for creation can't be duplicated. */
export const canDuplicateTypes = (pages: { pageType?: string | null }[], creatable: readonly string[]) =>
  pages.every(({ pageType }) => pageType == null || pageType === "document" || creatable.includes(pageType));

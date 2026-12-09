import type { PageKind } from "@nibloft/shared";

export { hasDocumentBody } from "@nibloft/shared";

/** Older servers omit the type. Only pages and rows have a Document or typed body. */
export function hasTypedBody({ kind, pageType }: { kind: PageKind; pageType?: string | null }) {
  return (kind === "page" || kind === "row") && pageType != null && pageType !== "document";
}

/** A copy makes a new body for each typed page: rows of a type closed for creation can't be duplicated. */
export const canDuplicateTypes = (pages: { pageType?: string | null }[], creatable: readonly string[]) =>
  pages.every(({ pageType }) => pageType == null || pageType === "document" || creatable.includes(pageType));

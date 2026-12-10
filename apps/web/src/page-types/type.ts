import type { PageKind } from "@nibloft/shared";

export { canDuplicateTypes, hasDocumentBody } from "@nibloft/shared";

/** Older servers omit the type. Only pages and rows have a Document or typed body. */
export function hasTypedBody({ kind, pageType }: { kind: PageKind; pageType?: string | null }) {
  return (kind === "page" || kind === "row") && pageType != null && pageType !== "document";
}

import { PAGE_TYPES } from "../../reuse/sidebar";

const nativeTypes = new Set<string>(PAGE_TYPES);

export function fallbackPageType(page: { kind: string; pageType?: string | null }): string | undefined {
  return (page.kind === "page" || page.kind === "row") && page.pageType && !nativeTypes.has(page.pageType) ? page.pageType : undefined;
}

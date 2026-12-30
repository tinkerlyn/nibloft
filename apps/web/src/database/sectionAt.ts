import type { ViewSection } from "@nibloft/shared/presentation";
import type { ShownAt } from "./hooks";

/** Where a section shows its database, on the page of a row: for `useDatabase`. */
export const sectionAt = ({ id, viewId, within }: ViewSection, pageId: string): ShownAt => ({ pageId, blockId: id, section: `${viewId} ${within ?? ""}` });

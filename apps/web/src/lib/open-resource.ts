import { createContext, useLayoutEffect } from "react";
import { holdOpenResource } from "./offline-authorization";

/** The page a control is shown in, for what has to be put away when that page is lost. */
export const OpenPageContext = createContext<string | undefined>(undefined);

/**
 * Marks a page or a file as open in a pane, with the pages it is reached through, so that losing one of them locks it:
 * with the whole app, or, beside another place, on its own (its queries are reset, and it is drawn again from new ones).
 */
export function useOpenResource(id: string, above: readonly string[] = []) {
  const path = JSON.stringify(above);
  useLayoutEffect(() => (id ? holdOpenResource(id, JSON.parse(path) as string[]) : undefined), [id, path]);
}

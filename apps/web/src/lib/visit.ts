import { useEffect, useRef } from "react";
import { api, isOfflineError, useOnline } from "./api";

/**
 * Says that a page was opened, for "Recently visited": once per opening, by the page view only. Reading a page (a link's
 * title, a reload) is not opening it. A page opened offline is said once the server can be reached.
 */
export function useVisit(opened: string | undefined) {
  const online = useOnline();
  const said = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!opened) said.current = undefined;
    if (!opened || !online || said.current === opened) return;
    said.current = opened;
    api(`/pages/${opened}/visit`, { method: "POST" }).catch((error: unknown) => {
      if (isOfflineError(error) && said.current === opened) said.current = undefined;
    });
  }, [opened, online]);
}

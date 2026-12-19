import { useContext, useMemo, type ReactNode } from "react";
import { createPath, UNSAFE_NavigationContext } from "react-router-dom";
import { deflectMainNavigation } from "../lib/panes";

/**
 * Around the whole app, inside the router: while the main pane is pinned (lib/panes.ts), a link followed, the sidebar,
 * search, quick open… anything that moves the address bar to a new place moves the side pane instead, and the address
 * bar stays. Moves that replace the current entry (redirects, a query changed in place) and moves inside the place
 * shown go through.
 */
export function PaneNavigation({ children }: { children: ReactNode }) {
  const context = useContext(UNSAFE_NavigationContext);
  const value = useMemo(() => {
    const { navigator } = context;
    return {
      ...context,
      navigator: {
        ...navigator,
        push: (...args: Parameters<typeof navigator.push>) => {
          const [to, state] = args;
          if (!deflectMainNavigation(typeof to === "string" ? to : createPath(to), state)) navigator.push(...args);
        },
      },
    };
  }, [context]);
  return <UNSAFE_NavigationContext.Provider value={value}>{children}</UNSAFE_NavigationContext.Provider>;
}

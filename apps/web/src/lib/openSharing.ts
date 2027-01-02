import { useEffect, useEffectEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";

/** What a link carries to a page that is to open with its share dialog. */
export const OPEN_SHARING = { openSharing: true } as const;

/** Opens the share dialog of a page that such a link led to. Once: going back or loading again doesn't open it again. */
export function useOpensSharing(pageId: string, mayShare: boolean, open: () => void) {
  const navigate = useNavigate();
  const { pathname, search, hash, state } = useLocation();
  const asked = mayShare && pathname === `/page/${pageId}` && (state as Partial<typeof OPEN_SHARING> | null)?.openSharing === true;
  const arrive = useEffectEvent(() => {
    navigate({ search, hash }, { replace: true, state: null });
    open();
  });
  useEffect(() => {
    if (asked) arrive();
  }, [asked]);
}

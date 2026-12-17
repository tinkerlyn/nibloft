import { useSyncExternalStore } from "react";
import { setFullWidthSidebarShortcuts, usesFullWidthSidebarShortcuts } from "../../../modules/shell";

const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useShortcutLayout(account?: string) {
  const fullWidth = useSyncExternalStore(subscribe, () => !!account && usesFullWidthSidebarShortcuts(account));
  function setFullWidth(value: boolean) {
    if (!account) return;
    setFullWidthSidebarShortcuts(account, value);
    listeners.forEach((notify) => notify());
  }
  return [fullWidth, setFullWidth] as const;
}

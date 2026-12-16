import { useSyncExternalStore } from "react";
import { setShowsSidebarBrand, showsSidebarBrand } from "../../../modules/shell";

// One device preference per account, shared by its settings and workspace windows.
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useSidebarBranding(account: string) {
  const visible = useSyncExternalStore(subscribe, () => showsSidebarBrand(account));
  function setVisible(show: boolean) {
    setShowsSidebarBrand(account, show);
    listeners.forEach((notify) => notify());
  }
  return [visible, setVisible] as const;
}

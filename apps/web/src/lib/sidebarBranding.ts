import { browserPref } from "./browserPref";

// Like tabs, this belongs to one account in this browser. Absence means visible.
const pref = browserPref("nibloft-sidebar-branding:");

export function setSidebarBranding(userId: string, show: boolean) {
  pref.set(userId, show ? null : "0");
}

export function useSidebarBranding(userId: string) {
  return pref.use(userId) !== "0";
}

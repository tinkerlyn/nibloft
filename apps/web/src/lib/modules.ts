import { useSyncExternalStore } from "react";

/**
 * Features of Nibloft that administrators can switch off ("Administration › Plugins"; "Modules" in docs/PLUGINS.md). The
 * server writes what is off in the page (a meta tag), so that it is neither drawn nor downloaded at start; the list of
 * plugins then keeps it up to date. All are on until one of them says otherwise.
 */
let off = globalThis.document?.querySelector<HTMLMetaElement>('meta[name="nibloft-modules-off"]')?.content.split(" ") ?? [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** What is off now, as the server lists it: ids of modules and the places they take along ("/graph"). */
export function setModulesOff(list: string[]) {
  if (list.join(" ") === off.join(" ")) return;
  off = list;
  listeners.forEach((listener) => listener());
}

/** Whether a module is on, by its id or by a path of the app: false for the places it declares and those under them. */
export function moduleOn(name: string): boolean {
  // The router takes an address in any case ("/Graph").
  const path = name.split(/[?#]/)[0]!.toLowerCase();
  return !off.some((part) => path === part || path.startsWith(`${part}/`));
}

/** The same, for a component to be drawn again when it changes. */
export const useModuleOn = (name: string) =>
  useSyncExternalStore(
    subscribe,
    () => moduleOn(name),
    () => moduleOn(name),
  );

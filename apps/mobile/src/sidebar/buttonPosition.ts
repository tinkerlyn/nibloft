import { useSyncExternalStore } from "react";
import { Settings } from "react-native";

// Local iPad UI preference. Settings.watchKeys skips changes made in this JS runtime.
const key = "nibloft.sidebarButton";
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  const watch = Settings.watchKeys(key, listener);
  return () => {
    listeners.delete(listener);
    Settings.clearWatch(watch);
  };
}

function position() {
  return Settings.get(key) === "toolbar" ? "toolbar" : "edge";
}

export function useSidebarButton() {
  return useSyncExternalStore(subscribe, position);
}

export function setSidebarButton(value: "edge" | "toolbar") {
  Settings.set({ [key]: value });
  for (const listener of listeners) listener();
}

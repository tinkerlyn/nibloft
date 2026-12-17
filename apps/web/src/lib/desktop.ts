import { useEffect, useState } from "react";
import type { DesktopUpdateState, NibloftDesktopBridge } from "@nibloft/shared";
import { browserPref } from "./browserPref";

declare global {
  interface Window {
    /** Set by the desktop app on the pages of its server; absent in a browser. */
    nibloftDesktop?: NibloftDesktopBridge;
  }
}

/** Whether this page runs in the desktop app. */
export function isDesktopApp(): boolean {
  return typeof window !== "undefined" && window.nibloftDesktop !== undefined;
}

/**
 * Calls `onState` with the desktop app's update state now and at every change; returns the function that stops. Listening
 * is also how the app learns that this page shows its updates, so this subscribes before it asks.
 */
export function watchDesktopUpdate(onState: (state: DesktopUpdateState) => void): () => void {
  const bridge = typeof window === "undefined" ? undefined : window.nibloftDesktop;
  if (!bridge) return () => {};
  let active = true;
  let pushed = false;
  const stop = bridge.onUpdateState((state) => {
    pushed = true;
    if (active) onState(state);
  });
  // A state pushed meanwhile is newer than the answer.
  void bridge.getUpdateState().then(
    (state) => active && !pushed && onState(state),
    () => {},
  );
  return () => {
    active = false;
    stop();
  };
}

/** The desktop app's update state; undefined in a browser, and until the app has answered. */
export function useDesktopUpdate(): DesktopUpdateState | undefined {
  const [state, setState] = useState<DesktopUpdateState>();
  useEffect(() => watchDesktopUpdate(setState), []);
  return state;
}

/** Restarts the desktop app into the downloaded update. */
export function installDesktopUpdate(): Promise<void> {
  const bridge = window.nibloftDesktop;
  return bridge ? bridge.installUpdate() : Promise.reject(new Error("Not in the desktop app"));
}

// Per version, in this browser: a newer version shows its notice again.
const dismissedPref = browserPref("nibloft-desktop-update-dismissed:");

export function dismissDesktopUpdate(version: string) {
  dismissedPref.set(version, "1");
}

export function useDesktopUpdateDismissed(version: string | undefined): boolean {
  return dismissedPref.use(version ?? "") === "1";
}

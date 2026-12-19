import { useSyncExternalStore } from "react";
import type { SyncEngine } from "./engine";

const unsubscribed = () => () => {};

/** True while the server refuses a route that queued changes go to. They stay queued and are retried. */
export function useSendRefused(engine: SyncEngine | undefined) {
  return useSyncExternalStore(engine?.subscribe ?? unsubscribed, () => {
    const state = engine?.getSnapshot();
    return state?.phase === "retry" && state.reason === "commands_refused";
  });
}

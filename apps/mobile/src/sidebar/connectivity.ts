import type { ConnectionState } from "../connection/types";

/** A request probing an offline server is still offline until the connection succeeds. */
export function sidebarOffline(state: ConnectionState, available: boolean) {
  return !available || state === "offline" || state === "connecting";
}

import { useEffect } from "react";
import { holdLive } from "./model/live";

/**
 * Drawn beside an editor or a picker whose row could move away under it, in a table, a timeline or a calendar: what others
 * change waits until it is closed.
 */
export function HoldLive() {
  useEffect(() => holdLive(), []);
  return null;
}

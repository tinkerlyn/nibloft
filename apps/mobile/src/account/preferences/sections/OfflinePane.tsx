import { OfflineSettings } from "../../../downloads/OfflineSettings";

/** Offline downloads (iPad only). The list scrolls by itself, so the pane is not wrapped in a scroll view. */
export function OfflinePane() {
  return <OfflineSettings embedded goBack={() => undefined} />;
}

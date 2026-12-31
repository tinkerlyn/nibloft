import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { notifications } from "../../modules/notifications";
import { inboxBadge } from "../notices/model";
import type { SyncEngine } from "../sync";

/** What is unread, for the bell and, the same number, for the app's icon. A push carries none, so the icon has that of the last time the app ran. */
export function useReminderCount(engine: SyncEngine | undefined) {
  const [badge, setBadge] = useState<{ engine: SyncEngine; count: number }>();
  useEffect(() => {
    if (!engine) {
      setBadge(undefined);
      // Without the bell nothing would ever take the last number away.
      void notifications?.setBadge(0).catch(() => undefined);
      return;
    }
    let version = 0;
    let onIcon: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      const read = ++version;
      clearTimeout(timer);
      void engine.readInbox().then(
        (inbox) => {
          if (read !== version) return;
          const now = Date.now();
          const { count, next } = inboxBadge(inbox, now);
          if (count !== onIcon) void notifications?.setBadge(count).catch(() => undefined);
          onIcon = count;
          setBadge((previous) => (previous?.engine === engine && previous.count === count ? previous : { engine, count }));
          if (next !== undefined) timer = setTimeout(refresh, Math.min(next - now, 2_147_483_647));
        },
        () => {
          if (read === version) setBadge(undefined);
        },
      );
    };
    const unsubscribe = engine.subscribeDiscussion(refresh);
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    refresh();
    return () => {
      version++;
      clearTimeout(timer);
      unsubscribe();
      app.remove();
    };
  }, [engine]);
  return badge && badge.engine === engine ? badge.count : 0;
}

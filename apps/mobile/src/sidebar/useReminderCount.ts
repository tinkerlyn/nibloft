import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { reminderBadge } from "../reminders/model";
import type { SyncEngine } from "../sync";

export function useReminderCount(engine: SyncEngine | undefined) {
  const [badge, setBadge] = useState<{ engine: SyncEngine; count: number }>();
  useEffect(() => {
    if (!engine) {
      setBadge(undefined);
      return;
    }
    let version = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      const read = ++version;
      clearTimeout(timer);
      void engine.readReminderInbox().then(
        (inbox) => {
          if (read !== version) return;
          const now = Date.now();
          const { count, next } = reminderBadge(inbox, now);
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

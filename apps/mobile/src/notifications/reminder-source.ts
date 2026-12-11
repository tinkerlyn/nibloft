import { connection } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { openAccountSync } from "../sync/native";
import type { ReminderSource } from "./delivery";

export function reminderAccountAvailable(identity: AccountIdentity) {
  const account = connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity));
  return !!account && ["online", "offline", "connecting"].includes(account.state) && !account.recoveryPending && !account.deletionIntent;
}

export function reminderSource(account: AccountIdentity): ReminderSource {
  const available = () => reminderAccountAvailable(account);
  return {
    async read() {
      if (!available()) return [];
      const engine = await openAccountSync(account);
      const reminders = await engine.readDownloadedReminders();
      return available() ? reminders : [];
    },
    subscribe(listener) {
      let stopped = false;
      let generation = 0;
      let previous: boolean | undefined;
      let detach: (() => void) | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const refresh = () => {
        const current = available();
        if (previous === current) return;
        previous = current;
        const version = ++generation;
        clearTimeout(retry);
        detach?.();
        detach = undefined;
        listener();
        if (current)
          void openAccountSync(account)
            .then((engine) => {
              if (stopped || version !== generation) return;
              detach = engine.subscribeReminders(listener);
              listener();
            })
            .catch(() => {
              if (!stopped && version === generation) {
                retry = setTimeout(() => {
                  previous = undefined;
                  refresh();
                }, 3000);
              }
            });
      };
      const unsubscribe = connection.subscribe(refresh);
      refresh();
      return () => {
        stopped = true;
        clearTimeout(retry);
        detach?.();
        unsubscribe();
      };
    },
  };
}

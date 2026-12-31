import { AppState } from "react-native";
import { notifications } from "../../modules/notifications";
import { partitionId } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { scheduleReminders } from "../notifications/delivery";
import { reminderAccountAvailable, reminderSource } from "../notifications/reminder-source";
import { deliveryLedger, pushStore } from "../notifications/store";
import { t } from "../reuse/i18n";
import { replicaStorage } from "../storage/expo";

const seconds = () => Math.floor(Date.now() / 1000);

export function startLocalReminderAlerts(identity?: AccountIdentity) {
  if (!notifications) return;
  const center = notifications;
  if (!identity) {
    // Signed out: the icon of the app tells nobody of the account that was here.
    void center.setBadge(0).catch(() => undefined);
    void scheduleReminders(center, [], seconds(), true).catch(() => undefined);
    return;
  }
  const account = identity;
  const source = reminderSource(account);
  let live = true;
  let revision = 0;
  let running = false;
  let dirty = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  async function reconcile() {
    if (!live || running) return;
    running = true;
    try {
      while (live && dirty) {
        dirty = false;
        const pass = revision;
        const valid = () => live && pass === revision;
        if (!reminderAccountAvailable(account)) {
          await scheduleReminders(center, [], seconds(), true);
          continue;
        }
        const { issuer, instanceId, userId } = account;
        const [partition, auth, replica] = await Promise.all([
          partitionId(account),
          center.authorization(),
          replicaStorage.open({ canonicalOrigin: issuer, instanceId, accountId: userId }),
        ]);
        const state = await pushStore(replica).read();
        const allowed = () => valid() && reminderAccountAvailable(account);
        const permitted = (auth === "authorized" || auth === "provisional") && state.categories.includes("reminder_due");
        const [reminders, presented] =
          allowed() && permitted ? await Promise.all([source.read(), deliveryLedger(replica).presentedReminders(seconds())]) : [[], undefined];
        if (!valid()) continue;
        await scheduleReminders(
          center,
          [
            {
              partition,
              installationId: state.installationId,
              reminders,
              presented,
              copy: { title: t("mobilePush.reminderAlert"), body: t("mobilePush.openApp") },
              live: allowed,
            },
          ],
          seconds(),
          true,
        );
      }
    } catch {
      // Removing private alerts is safe even if reading the replica failed.
      if (live) await scheduleReminders(center, [], seconds(), true).catch(() => undefined);
    } finally {
      running = false;
      if (live && dirty) void reconcile();
    }
  }

  function refresh() {
    revision++;
    dirty = true;
    if (!reminderAccountAvailable(account)) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      void reconcile();
    } else {
      refreshTimer ??= setTimeout(() => {
        refreshTimer = undefined;
        void reconcile();
      }, 100);
    }
  }

  const detach = source.subscribe(refresh);
  const app = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  return () => {
    live = false;
    clearTimeout(refreshTimer);
    detach();
    app.remove();
    void scheduleReminders(center, [], seconds(), true).catch(() => undefined);
  };
}

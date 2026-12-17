import { NotificationSettings } from "../../../notifications/NotificationSettings";
import { useSignedInSettings } from "../SettingsModel";

/** Notifications (iPad only): push categories, and the way to the notification inbox. */
export function NotificationsPane() {
  const { identity } = useSignedInSettings();
  return <NotificationSettings identity={identity} />;
}

import { useLinkTo } from "@react-navigation/native";
import { Fragment } from "react";
import { WatchedViews } from "../../../notices/watching/views/WatchedViews";
import { queueNotificationTarget, setNotificationNotice } from "../../../notifications/navigation";
import { NotificationSettings } from "../../../notifications/NotificationSettings";
import { AUTOMATIC_WATCHING } from "../../../reuse/notices";
import { useAccountPresentation } from "../AccountProvider";
import { useFieldStatus, useSignedInSettings } from "../SettingsModel";
import { SettingsGroup, SettingsSwitch, SettingsText } from "../SettingsUI";

/** Notifications: what this iPad alerts to (iPad only), the way to the inbox, what one watches by itself, and the views one watches. */
export function NotificationsPane() {
  const { t } = useAccountPresentation();
  const go = useLinkTo();
  const { identity, preferences, session, canEdit, online, save } = useSignedInSettings();
  const fieldStatus = useFieldStatus();
  // An older server doesn't let devices change these.
  const reasons = AUTOMATIC_WATCHING.filter((reason) => preferences.served.includes(`watch.${reason}`));
  return (
    <>
      <NotificationSettings identity={identity} />
      {!!reasons.length && (
        <SettingsGroup title={t("watch.auto")} footer={t("watch.autoNote")}>
          <SettingsText kind="detail">{t("watch.autoHelp")}</SettingsText>
          {reasons.map((reason) => (
            <Fragment key={reason}>
              <SettingsSwitch
                label={t(`watch.auto.${reason}`)}
                value={preferences.values[`watch.${reason}`]}
                disabled={!canEdit}
                onChange={(value) => save(session?.edit({ field: `watch.${reason}`, value }))}
              />
              {fieldStatus(`watch.${reason}`)}
            </Fragment>
          ))}
        </SettingsGroup>
      )}
      <WatchedViews
        identity={identity}
        online={online}
        open={(pageId) => {
          setNotificationNotice();
          queueNotificationTarget({ account: identity, destination: { pageId } });
          go("/");
        }}
      />
    </>
  );
}

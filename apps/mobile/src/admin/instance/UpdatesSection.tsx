import { useMemo, useState } from "react";
import { Linking } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../../account/preferences/SettingsUI";
import { useSecurityDate } from "../../security/SecurityUI";
import { instanceAdminApi } from "./api";
import { useAdminSection } from "./controls";
import type { AdminSectionProps } from "../sections";
import { Actions, scopedSection, SectionStatus } from "./ui";

const updateHelp = "https://github.com/tinkerlyn/nibloft/blob/main/docs/DEPLOYMENT.md#updating";

function httpsLink(address: string | undefined) {
  if (!address) return;
  try {
    const url = new URL(address);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    // Older servers can omit the release URL.
  }
}

function UpdatesContent(props: AdminSectionProps) {
  const { t } = useAccountPresentation();
  const date = useSecurityDate(true);
  const api = useMemo(() => instanceAdminApi(props.session.request), [props.session.request]);
  const section = useAdminSection(props, "updates", api.updates);
  const status = section.snapshot?.value;
  const latest = status?.latest;
  const release = httpsLink(latest?.url);
  const [linkFailed, setLinkFailed] = useState(false);

  function open(address: string) {
    if (!props.online || !props.session.isOnline() || props.session.signal.aborted) return;
    setLinkFailed(false);
    void Linking.openURL(address).catch(() => {
      if (!props.session.signal.aborted) setLinkFailed(true);
    });
  }

  function dismiss(version: string | null) {
    section.write({
      run: (request, signal, send) => send(() => instanceAdminApi(request).dismissUpdate(version, signal)),
      observe: (latest) => (version === null ? !latest.dismissed : latest.latest?.version === version ? latest.dismissed : undefined),
      accept: (data) => data,
    });
  }

  return (
    <SettingsGroup title={t("mobileInstance.updates")}>
      <SectionStatus {...section} online={props.online} at={section.snapshot?.at} />
      {status && (
        <>
          <SettingsText>{t("update.current", { version: status.current })}</SettingsText>
          {!status.checking && <SettingsText kind="detail">{t("update.off")}</SettingsText>}
          {status.checking && !latest && <SettingsText kind="detail">{t("mobileInstance.noUpdateResult")}</SettingsText>}
          {status.checking && latest && (
            <SettingsText>{status.available ? t("update.available", { version: latest.version }) : t("update.upToDate")}</SettingsText>
          )}
          {status.checkedAt && <SettingsText kind="detail">{t("update.checkedAt", { date: date(status.checkedAt) })}</SettingsText>}
          <Actions>
            {status.checking && (
              <SettingsButton
                label={t("update.checkNow")}
                disabled={section.disabled}
                onPress={() =>
                  section.write({
                    run: (request, signal, send) => send(() => instanceAdminApi(request).checkUpdate(signal)),
                    observe: (latest) => !!latest.checkedAt && latest.checkedAt !== status.checkedAt,
                    accept: (data) => data,
                  })
                }
              />
            )}
            {status.available && latest && (
              <SettingsButton
                label={t(status.dismissed ? "update.showAgain" : "update.dismiss")}
                disabled={section.disabled}
                onPress={() => dismiss(status.dismissed ? null : latest.version)}
              />
            )}
            {status.available && release && <SettingsButton label={t("update.whatsNew")} disabled={!props.online} onPress={() => open(release)} />}
            {status.available && <SettingsButton label={t("update.how")} disabled={!props.online} onPress={() => open(updateHelp)} />}
          </Actions>
          {linkFailed && <SettingsText kind="detail">{t("credits.linkError")}</SettingsText>}
        </>
      )}
    </SettingsGroup>
  );
}

export const UpdatesSection = scopedSection(UpdatesContent);

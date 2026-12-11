import { useMemo } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../../account/preferences/SettingsUI";
import { intlLocale } from "../../reuse/i18n";
import { useDestructiveConfirmation, useSecurityDate } from "../../security/SecurityUI";
import { instanceAdminApi } from "./api";
import { useAdminSection } from "./controls";
import { BackupOperator } from "./BackupOperator";
import { supportsOperator } from "./OperatorUI";
import type { AdminSectionProps } from "../sections";
import { Actions, BrowserHandoff, Detail, scopedSection, SectionStatus } from "./ui";

function BackupsContent(props: AdminSectionProps) {
  const { t, locale } = useAccountPresentation();
  const date = useSecurityDate(true);
  const confirm = useDestructiveConfirmation();
  const api = useMemo(() => instanceAdminApi(props.session.request), [props.session.request]);
  const section = useAdminSection(props, "backups", api.backups);
  const schedule = section.snapshot?.value.schedule;
  const filesBucket = section.snapshot?.value.filesBucket;
  const destination = schedule?.destination;
  return (
    <SettingsGroup title={t("backup.title")}>
      <SectionStatus {...section} online={props.online} at={section.snapshot?.at} />
      {section.snapshot && (
        <>
          {!schedule && <SettingsText>{t("mobileInstance.noBackup")}</SettingsText>}
          {filesBucket && <SettingsText kind="detail">{t("admin.backupFilesInBucket", { bucket: filesBucket }).replace(/<\/?b>/g, "")}</SettingsText>}
          {schedule && destination && (
            <>
              <SettingsText>{schedule.nextRunAt ? t("backup.next", { when: date(schedule.nextRunAt) }) : t("backup.paused")}</SettingsText>
              {schedule.lastRunAt && <Detail label={t("mobileInstance.backupLast")}>{date(schedule.lastRunAt)}</Detail>}
              {schedule.lastName && <Detail label={t("mobileInstance.backupArchive")}>{schedule.lastName}</Detail>}
              {schedule.lastSize !== null && (
                <Detail label={t("mobileInstance.backupSize")}>
                  {t("mobileInstance.bytes", { size: schedule.lastSize.toLocaleString(intlLocale(locale)) })}
                </Detail>
              )}
              {schedule.failed && <SettingsText>{t("mobileInstance.backupFailed")}</SettingsText>}
              <Detail label={t("backup.frequency")}>{t(schedule.frequency === "daily" ? "backup.daily" : "backup.weekly")}</Detail>
              {schedule.frequency === "weekly" && (
                <Detail label={t("backup.weekday")}>
                  {new Date(2024, 0, 7 + schedule.weekday).toLocaleDateString(intlLocale(locale), { weekday: "long" })}
                </Detail>
              )}
              <Detail label={t("backup.time")}>
                {schedule.time} ({schedule.timeZone})
              </Detail>
              <Detail label={t("backup.keep")}>{schedule.keep}</Detail>
              <Detail label={t("backup.destination")}>{t(destination.type === "folder" ? "backup.folder" : "backup.webdav")}</Detail>
              {destination.type === "folder" ? (
                <Detail label={t("backup.path")}>{destination.path}</Detail>
              ) : (
                <>
                  <Detail label={t("backup.url")}>{destination.url}</Detail>
                  <Detail label={t("backup.username")}>{destination.username}</Detail>
                  <Detail label={t("backup.password")}>{t(destination.hasPassword ? "mobileInstance.secretSet" : "mobileInstance.secretUnset")}</Detail>
                </>
              )}
              <Actions>
                <SettingsButton
                  label={t("backup.stop")}
                  destructive
                  disabled={section.disabled}
                  onPress={() =>
                    confirm(t("backup.stop"), t("mobileInstance.confirmBackup"), () =>
                      section.write({
                        run: (request, signal, send) => send(() => instanceAdminApi(request).stopBackups(signal)),
                        observe: (latest) => latest.schedule === null,
                      }),
                    )
                  }
                />
              </Actions>
            </>
          )}
        </>
      )}
      {section.snapshot && (supportsOperator(props, "backupSchedule") || supportsOperator(props, "backupRun") || supportsOperator(props, "backupDownload")) && (
        <BackupOperator props={props} section={section} saved={schedule ?? null} />
      )}
      {(!supportsOperator(props, "backupSchedule") || !supportsOperator(props, "backupRun") || !supportsOperator(props, "backupDownload")) && (
        <BrowserHandoff props={props} title="mobileInstance.backupControls" reason="mobileInstance.backupBrowser" path="/admin/backups" />
      )}
      {supportsOperator(props, "backupSchedule") && supportsOperator(props, "backupRun") && supportsOperator(props, "backupDownload") && (
        <SettingsText kind="detail">{t("mobileOperator.restoreServer")}</SettingsText>
      )}
    </SettingsGroup>
  );
}

export const BackupsSection = scopedSection(BackupsContent);

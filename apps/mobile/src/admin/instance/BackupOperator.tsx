import { useState } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsSwitch, SettingsText } from "../../account/preferences/SettingsUI";
import { intlLocale } from "../../reuse/i18n";
import { backupScheduleInput } from "../../reuse/operator";
import type { AdminSectionProps } from "../sections";
import type { BackupView } from "./api";
import type { InstanceSection } from "./controls";
import { operatorRequest } from "./operator";
import { ApprovalButton, keptSecret, operatorError, safeOperatorUrl, SecretField, supportsOperator, useOperatorPanel, usePrivateValue } from "./OperatorUI";
import { Actions } from "./ui";

type Backups = { schedule: BackupView | null; filesBucket: string | null };
type Props = { props: AdminSectionProps; section: InstanceSection<Backups>; saved: BackupView | null };

function initial(saved: BackupView | null) {
  const destination = saved?.destination;
  return {
    enabled: saved?.enabled ?? true,
    frequency: saved?.frequency ?? ("daily" as const),
    weekday: saved?.weekday ?? 1,
    time: saved?.time ?? "03:00",
    timeZone: saved?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
    keep: String(saved?.keep ?? 7),
    type: destination?.type ?? ("folder" as const),
    path: destination?.type === "folder" ? destination.path : "",
    url: destination?.type === "webdav" ? destination.url : "",
    username: destination?.type === "webdav" ? destination.username : "",
  };
}

export function BackupOperator({ props, section, saved }: Props) {
  const { t, locale } = useAccountPresentation();
  const panel = useOperatorPanel(props);
  const [draft, setDraft] = useState<ReturnType<typeof initial>>();
  const [secret, setSecret] = usePrivateValue(props.session, keptSecret);
  const [invalid, setInvalid] = useState(false);
  const disabled = section.disabled;
  if (panel.review) return panel.review;

  function runNow(lastRunAt: string | null) {
    section.write({
      operate: (signal) => panel.execute(operatorRequest("POST /api/admin/backups/run"), signal),
      observe: observeRun(lastRunAt),
      onError: operatorError,
    });
  }

  function download() {
    section.write({
      operate: (signal) => panel.execute(operatorRequest("GET /api/admin/backup"), signal),
      observe: () => undefined,
      keepsSnapshot: true,
      done: (saved) => ({ key: saved === true ? "mobileOperator.fileSaved" : "mobileOperator.fileCancelled" }),
      onError: operatorError,
    });
  }

  if (!draft)
    return (
      <Actions>
        {supportsOperator(props, "backupSchedule") && (
          <SettingsButton label={t("mobileOperator.editSchedule")} disabled={disabled} onPress={() => setDraft(initial(saved))} />
        )}
        {saved && supportsOperator(props, "backupRun") && <ApprovalButton label="backup.runNow" disabled={disabled} onPress={() => runNow(saved.lastRunAt)} />}
        {supportsOperator(props, "backupDownload") && <ApprovalButton label="admin.downloadBackup" disabled={disabled} onPress={download} />}
      </Actions>
    );

  const form = draft;
  const webdav = form.type === "webdav";
  const keepsPassword = saved?.destination.type === "webdav" && saved.destination.hasPassword;
  const update = (patch: Partial<typeof form>) => {
    setDraft({ ...form, ...patch });
    setInvalid(false);
  };
  const discard = () => {
    setDraft(undefined);
    setSecret(keptSecret);
    setInvalid(false);
  };

  function save() {
    const replaces = webdav && secret.mode === "replaced";
    if (webdav && (!safeOperatorUrl(form.url.trim()) || (replaces ? !secret.value : !keepsPassword))) {
      setInvalid(true);
      return;
    }
    const input = backupScheduleInput.safeParse({
      enabled: form.enabled,
      frequency: form.frequency,
      weekday: form.weekday,
      time: form.time,
      timeZone: form.timeZone.trim(),
      keep: Number(form.keep),
      destination: webdav
        ? { type: "webdav", url: form.url, username: form.username, ...(replaces && { password: secret.value }) }
        : { type: "folder", path: form.path },
    });
    if (!input.success || !validTimeZone(input.data.timeZone)) {
      setInvalid(true);
      return;
    }
    const { destination, ...settings } = input.data;
    const target = destination.type === "folder" ? destination : { type: destination.type, url: new URL(destination.url).href, username: destination.username };
    section.write({
      operate: (signal) => panel.execute(operatorRequest("PUT /api/admin/backups/schedule", input.data), signal),
      observe: observeSchedule(settings, target, replaces),
      done: () => {
        discard();
        return { key: "backup.saved" };
      },
      onObserved: discard,
      onError: operatorError,
    });
  }

  return (
    <SettingsGroup title={t("mobileOperator.editSchedule")}>
      <SettingsSwitch label={t("backup.enabled")} value={form.enabled} disabled={disabled} onChange={(enabled) => update({ enabled })} />
      <Choices<typeof form.frequency>
        label={t("backup.frequency")}
        value={form.frequency}
        disabled={disabled}
        choices={[
          { value: "daily", label: t("backup.daily") },
          { value: "weekly", label: t("backup.weekly") },
        ]}
        onChange={(frequency) => update({ frequency })}
      />
      {form.frequency === "weekly" && (
        <Choices
          label={t("backup.weekday")}
          value={form.weekday}
          disabled={disabled}
          choices={Array.from({ length: 7 }, (_, value) => ({
            value,
            label: new Date(2024, 0, 7 + value).toLocaleDateString(intlLocale(locale), { weekday: "long" }),
          }))}
          onChange={(weekday) => update({ weekday })}
        />
      )}
      <SettingsInput
        label={t("backup.time")}
        placeholder="03:00"
        value={form.time}
        onChangeText={(time) => update({ time })}
        editable={!disabled}
        maxLength={5}
      />
      <SettingsInput
        label={t("mobileOperator.timeZone")}
        placeholder="Europe/Amsterdam"
        value={form.timeZone}
        onChangeText={(timeZone) => update({ timeZone })}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={64}
      />
      <SettingsInput
        label={t("backup.keep")}
        value={form.keep}
        onChangeText={(keep) => update({ keep })}
        editable={!disabled}
        keyboardType="number-pad"
        maxLength={3}
      />
      <Choices<typeof form.type>
        label={t("backup.destination")}
        value={form.type}
        disabled={disabled}
        choices={[
          { value: "folder", label: t("backup.folder") },
          { value: "webdav", label: t("backup.webdav") },
        ]}
        onChange={(type) => {
          setSecret(keptSecret);
          update({ type });
        }}
      />
      {webdav ? (
        <>
          <SettingsInput
            label={t("backup.url")}
            value={form.url}
            onChangeText={(url) => update({ url })}
            editable={!disabled}
            keyboardType="url"
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={2000}
          />
          <SettingsInput
            label={t("backup.username")}
            value={form.username}
            onChangeText={(username) => update({ username })}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={200}
          />
          <SecretField
            label={t("backup.password")}
            value={secret}
            change={setSecret}
            disabled={disabled}
            configured={!!keepsPassword}
            maxLength={500}
            allowRemove={false}
          />
        </>
      ) : (
        <>
          <SettingsInput
            label={t("backup.path")}
            value={form.path}
            onChangeText={(path) => update({ path })}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={1000}
          />
          {!!keepsPassword && <SettingsText>{t("mobileOperator.previousSecretRemoved")}</SettingsText>}
        </>
      )}
      {invalid && <SettingsText>{t("error.invalidInput")}</SettingsText>}
      <ApprovalButton disabled={disabled} onPress={save} />
      <SettingsButton label={t("common.cancel")} disabled={disabled} onPress={discard} />
    </SettingsGroup>
  );
}

function validTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function observeSchedule(
  settings: Pick<BackupView, "enabled" | "frequency" | "weekday" | "time" | "timeZone" | "keep">,
  destination: { type: "folder"; path: string } | { type: "webdav"; url: string; username: string },
  replaces: boolean,
) {
  return ({ schedule }: Backups) => {
    if (!schedule || !Object.entries(settings).every(([key, value]) => schedule[key as keyof typeof settings] === value)) return false;
    const current = schedule.destination;
    const matches =
      destination.type === "folder"
        ? current.type === "folder" && current.path === destination.path
        : current.type === "webdav" && current.url === destination.url && current.username === destination.username;
    return matches ? (replaces ? undefined : true) : false;
  };
}

function observeRun(lastRunAt: string | null) {
  return ({ schedule }: Backups) => {
    if (schedule?.lastRunAt === lastRunAt || !schedule?.lastRunAt) return false;
    return !schedule.failed;
  };
}

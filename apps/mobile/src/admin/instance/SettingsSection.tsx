import { useMemo, useState } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsSwitch, SettingsText } from "../../account/preferences/SettingsUI";
import { instanceSettingsInput, PAGE_TYPES, type InstanceSettings } from "../../reuse/contracts";
import { intlLocale, type MessageKey } from "../../reuse/i18n";
import { SecurityRow, useDestructiveConfirmation } from "../../security/SecurityUI";
import { instanceAdminApi, type SettingsPatch } from "./api";
import { useAdminSection } from "./controls";
import { DeviceRevocation } from "./DeviceOperators";
import { supportsOperator } from "./OperatorUI";
import type { AdminSectionProps } from "../sections";
import { Actions, BrowserHandoff, scopedSection, SectionStatus } from "./ui";
import { changedSettings, observesSettings, saveInstanceSettings, SettingsConflict, withoutConflictingSettings, type SettingsField } from "./writes";

const fields = instanceSettingsInput.shape;
const pageTypes = PAGE_TYPES.filter((type) => type !== "document");
const retentionChoices = [30, 90, 180, 365, 730, 0] as const;
const fieldLabels = {
  appName: "branding.name",
  weekStart: "branding.weekStart",
  allowGuests: "guest.allow",
  webhookPrivateNetworks: "admin.webhookPrivate",
  peertubeOrigins: "admin.peertubeOrigins",
  setupPending: "mobileInstance.setupPending",
  auditRetentionDays: "audit.retention",
  file: "pageType.file",
  notebook: "pageType.notebook",
  whiteboard: "pageType.whiteboard",
} satisfies Record<SettingsField, MessageKey>;

type Draft = Omit<SettingsPatch, "peertubeOrigins"> & { origins?: string };

function settingsWarnings(base: InstanceSettings, patch: SettingsPatch): MessageKey[] {
  const days = patch.auditRetentionDays;
  return [
    ...(patch.allowGuests === false ? ["mobileInstance.confirmGuests" as const] : []),
    ...(patch.webhookPrivateNetworks === true ? ["mobileInstance.confirmWebhooks" as const] : []),
    ...(days && (base.auditRetentionDays === 0 || days < base.auditRetentionDays) ? ["mobileInstance.confirmRetention" as const] : []),
  ];
}

function SettingsContent(props: AdminSectionProps) {
  const api = useMemo(() => instanceAdminApi(props.session.request), [props.session.request]);
  const section = useAdminSection(props, "settings", api.settings);
  const { t } = useAccountPresentation();
  const { snapshot } = section;
  return (
    <SettingsGroup title={t("mobileInstance.settings")}>
      <SectionStatus {...section} online={props.online} at={snapshot?.at} />
      {snapshot && <SettingsEditor current={snapshot.value} section={section} online={props.online} />}
      {supportsOperator(props, "deviceRevocation") && snapshot ? (
        <DeviceRevocation props={props} section={section} />
      ) : (
        <BrowserHandoff props={props} title="admin.revokeDeviceSessions" reason="mobileInstance.sessionsBrowser" path="/admin/security" />
      )}
    </SettingsGroup>
  );
}

function SettingsEditor({
  current,
  section,
  online,
}: {
  current: InstanceSettings;
  section: ReturnType<typeof useAdminSection<InstanceSettings>>;
  online: boolean;
}) {
  const { t, locale } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const [edits, setEdits] = useState<{ base: InstanceSettings; draft: Draft }>();
  const base = edits?.base ?? current;
  const { origins, ...draft } = edits?.draft ?? {};
  const values = { ...current, ...draft, pageTypes: { ...current.pageTypes, ...draft.pageTypes } };
  const originsText = origins ?? current.peertubeOrigins.join("\n");
  const parsed = instanceSettingsInput.safeParse({
    ...base,
    ...draft,
    pageTypes: { ...base.pageTypes, ...draft.pageTypes },
    peertubeOrigins: origins === undefined ? base.peertubeOrigins : origins.split(/\s+/).filter(Boolean),
  });
  const patch = parsed.success ? changedSettings(base, parsed.data) : undefined;
  const invalidOrigins = !fields.peertubeOrigins.safeParse(originsText.split(/\s+/).filter(Boolean)).success;
  const disabled = section.disabled;
  const displayed = online ? values : current;
  const retention = displayed.auditRetentionDays;

  function edit(changes: Draft) {
    if (disabled) return;
    setEdits((previous) => {
      if (!previous) return { base: current, draft: changes };
      const { origins, pageTypes, ...edited } = previous.draft;
      return {
        base: {
          ...current,
          ...Object.fromEntries(Object.keys(edited).map((field) => [field, previous.base[field as keyof typeof edited]])),
          peertubeOrigins: origins === undefined ? current.peertubeOrigins : previous.base.peertubeOrigins,
          pageTypes: {
            ...current.pageTypes,
            ...Object.fromEntries(Object.keys(pageTypes ?? {}).map((type) => [type, previous.base.pageTypes[type as keyof InstanceSettings["pageTypes"]]])),
          },
        },
        draft: { ...previous.draft, ...changes, ...(changes.pageTypes && { pageTypes: { ...pageTypes, ...changes.pageTypes } }) },
      };
    });
  }

  function discard() {
    setEdits(undefined);
  }

  function save() {
    if (disabled || !patch || !Object.keys(patch).length) return;
    const run = () =>
      section.write({
        run: saveInstanceSettings(base, patch),
        observe: (latest) => observesSettings(latest, patch),
        onObserved: discard,
        accept: (latest) => {
          discard();
          return latest;
        },
        onError: (error) => {
          if (!(error instanceof SettingsConflict)) return;
          section.receive(error.current);
          const { peertubeOrigins, ...remaining } = withoutConflictingSettings(patch, error.fields);
          const next = { ...remaining, ...(peertubeOrigins !== undefined && { origins: peertubeOrigins.join("\n") }) };
          setEdits(Object.keys(next).length ? { base: error.current, draft: next } : undefined);
          return { key: "mobileInstance.conflict", values: { fields: error.fields.map((field) => t(fieldLabels[field])).join(", ") } };
        },
      });
    const warnings = settingsWarnings(base, patch);
    if (warnings.length) confirm(t("common.save"), warnings.map((warning) => t(warning)).join("\n\n"), run);
    else run();
  }

  return (
    <>
      {edits && !Object.keys(patch ?? {}).length && !invalidOrigins && <SettingsText kind="detail">{t("mobileInstance.noChanges")}</SettingsText>}
      <SecurityRow>
        <SettingsInput
          label={t("branding.name")}
          placeholder="Nibloft"
          value={displayed.appName}
          autoComplete="off"
          maxLength={fields.appName.unwrap().maxLength ?? undefined}
          editable={!disabled}
          onChangeText={(appName) => edit({ appName })}
        />
        <SettingsText kind="detail">{t("branding.nameHelp")}</SettingsText>
        <Choices
          label={t("branding.weekStart")}
          value={displayed.weekStart}
          choices={fields.weekStart.unwrap().options.map((day) => ({
            value: day,
            label: new Date(2024, 0, day === "monday" ? 1 : 7).toLocaleDateString(intlLocale(locale), { weekday: "long" }),
          }))}
          onChange={(weekStart) => edit({ weekStart })}
          disabled={disabled}
        />
        <SettingsText kind="detail">{t("branding.weekStartHelp")}</SettingsText>
      </SecurityRow>
      <SecurityRow>
        <SettingsSwitch label={t("guest.allow")} value={displayed.allowGuests} disabled={disabled} onChange={(allowGuests) => edit({ allowGuests })} />
        <SettingsText kind="detail">{t("guest.allowHelp")}</SettingsText>
        <SettingsSwitch
          label={t("admin.webhookPrivate")}
          value={displayed.webhookPrivateNetworks}
          disabled={disabled}
          onChange={(webhookPrivateNetworks) => edit({ webhookPrivateNetworks })}
        />
        <SettingsText kind="detail">{t("admin.webhookPrivateHelp")}</SettingsText>
        <SettingsInput
          label={t("admin.peertubeOrigins")}
          value={online ? originsText : current.peertubeOrigins.join("\n")}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          multiline
          numberOfLines={3}
          editable={!disabled}
          onChangeText={(origins) => edit({ origins })}
        />
        <SettingsText kind="detail">{t(online && invalidOrigins ? "mobileInstance.invalidOrigins" : "admin.peertubeOriginsHelp")}</SettingsText>
      </SecurityRow>
      <SecurityRow>
        <Choices
          label={t("audit.retention")}
          value={retention}
          choices={[
            ...(!(retentionChoices as readonly number[]).includes(base.auditRetentionDays)
              ? [{ label: String(base.auditRetentionDays), value: base.auditRetentionDays }]
              : []),
            ...retentionChoices.map((days) => ({ label: t(`audit.retention.${days}`), value: days })),
          ]}
          onChange={(auditRetentionDays) => edit({ auditRetentionDays })}
          disabled={disabled}
        />
        {retention !== 0 && <SettingsText kind="detail">{t("audit.retentionHelp")}</SettingsText>}
        <SettingsSwitch
          label={t("mobileInstance.setupPending")}
          value={displayed.setupPending}
          disabled={disabled}
          onChange={(setupPending) => edit({ setupPending })}
        />
        <SettingsText kind="detail">{t("mobileInstance.setupHelp")}</SettingsText>
      </SecurityRow>
      <SecurityRow>
        <SettingsText kind="header">{t("pageType.adminTitle")}</SettingsText>
        {pageTypes.map((type) => (
          <SettingsSwitch
            key={type}
            label={t(fieldLabels[type])}
            value={displayed.pageTypes[type]}
            disabled={disabled}
            onChange={(enabled) => edit({ pageTypes: { [type]: enabled } })}
          />
        ))}
        <SettingsText kind="detail">{t("pageType.adminHelp")}</SettingsText>
      </SecurityRow>
      {edits && disabled && <SettingsText kind="detail">{t("mobileInstance.draft")}</SettingsText>}
      <Actions>
        <SettingsButton label={t("common.save")} disabled={disabled || !patch || Object.keys(patch).length === 0} onPress={save} />
        {edits && <SettingsButton label={t("mobileInstance.discard")} disabled={disabled} onPress={discard} />}
      </Actions>
    </>
  );
}

export const SettingsSection = scopedSection(SettingsContent);

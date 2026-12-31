import { DATE_ORDERS } from "../../../reuse/account";
import { LOCALES, LOCALE_NAMES } from "../../../reuse/i18n";
import { useAccountPresentation } from "../AccountProvider";
import { useFieldStatus, useSignedInSettings } from "../SettingsModel";
import { Choices, SettingsGroup } from "../SettingsUI";

const orderLabels = { dmy: "account.dateOrderDmy", mdy: "account.dateOrderMdy" } as const;

/** Language and the order of day and month in dates written as `@03/04`. */
export function LanguagePane() {
  const { t } = useAccountPresentation();
  const { preferences, session, canEdit, save } = useSignedInSettings();
  const fieldStatus = useFieldStatus();
  const { values, unknown } = preferences;
  return (
    <SettingsGroup footer={t("account.dateOrderHelp")}>
      <Choices
        label={t("account.language")}
        choices={LOCALES.map((value) => ({ value, label: LOCALE_NAMES[value] }))}
        value={unknown.includes("locale") ? undefined : values.locale}
        onChange={(value) => save(session?.edit({ field: "locale", value }))}
        disabled={!canEdit}
      />
      {fieldStatus("locale")}
      <Choices
        label={t("account.dateOrder")}
        choices={[{ value: null, label: t("account.dateOrderAuto") }, ...DATE_ORDERS.map((value) => ({ value, label: t(orderLabels[value]) }))]}
        value={unknown.includes("dateOrder") ? undefined : values.dateOrder}
        onChange={(value) => save(session?.edit({ field: "dateOrder", value }))}
        disabled={!canEdit}
      />
      {fieldStatus("dateOrder")}
    </SettingsGroup>
  );
}

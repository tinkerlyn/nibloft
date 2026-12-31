import { Fragment } from "react";
import { ACCOUNT_EMAIL_KINDS, EMAIL_KINDS } from "../../../reuse/account";
import { useAccountPresentation } from "../AccountProvider";
import { useFieldStatus, useSignedInSettings } from "../SettingsModel";
import { SettingsGroup, SettingsSwitch, SettingsText } from "../SettingsUI";

/** E-mails: which e-mails the server may send. */
export function EmailsPane() {
  const { t } = useAccountPresentation();
  const { preferences, session, canEdit, emailEnabled, save } = useSignedInSettings();
  const fieldStatus = useFieldStatus();
  const { values, served } = preferences;
  // Of a server that doesn't say these, only those that every server has.
  const kinds = ACCOUNT_EMAIL_KINDS.filter((kind) => EMAIL_KINDS.some((old) => old === kind) || served.includes(`email.${kind}`));
  return (
    <>
      <SettingsGroup title={t("account.emails")}>
        <SettingsText kind="detail">{t(emailEnabled === false ? "account.emailsOff" : "account.emailsHelp")}</SettingsText>
        {kinds.map((kind) => (
          <Fragment key={kind}>
            {emailEnabled !== false && (
              <SettingsSwitch
                label={t(`account.email_${kind}`)}
                value={values[`email.${kind}`]}
                disabled={!canEdit}
                onChange={(value) => save(session?.edit({ field: `email.${kind}`, value }))}
              />
            )}
            {fieldStatus(`email.${kind}`)}
          </Fragment>
        ))}
      </SettingsGroup>
    </>
  );
}

import { Fragment } from "react";
import { EMAIL_KINDS } from "../../../reuse/account";
import { useAccountPresentation } from "../AccountProvider";
import { FieldStatus, useSignedInSettings } from "../SettingsModel";
import { SettingsGroup, SettingsSwitch, SettingsText } from "../SettingsUI";

/** E-mails: which e-mails the server may send. */
export function EmailsPane() {
  const { t } = useAccountPresentation();
  const { preferences, session, canEdit, emailEnabled, save } = useSignedInSettings();
  const { values } = preferences;
  return (
    <>
      <SettingsGroup title={t("account.emails")}>
        <SettingsText kind="detail">{t(emailEnabled === false ? "account.emailsOff" : "account.emailsHelp")}</SettingsText>
        {EMAIL_KINDS.map((kind) => (
          <Fragment key={kind}>
            {emailEnabled !== false && (
              <SettingsSwitch
                label={t(`account.email_${kind}`)}
                value={values[`email.${kind}`]}
                disabled={!canEdit}
                onChange={(value) => save(session?.edit({ field: `email.${kind}`, value }))}
              />
            )}
            <FieldStatus field={`email.${kind}`} />
          </Fragment>
        ))}
      </SettingsGroup>
    </>
  );
}

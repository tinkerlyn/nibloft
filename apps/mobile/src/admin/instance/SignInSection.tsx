import { useMemo } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsGroup, SettingsText } from "../../account/preferences/SettingsUI";
import { instanceAdminApi } from "./api";
import { useAdminSection } from "./controls";
import { ScimOperator, SsoOperator } from "./SsoOperator";
import { supportsOperator } from "./OperatorUI";
import type { AdminSectionProps } from "../sections";
import { BrowserHandoff, Detail, scopedSection, SectionStatus } from "./ui";

const signupLabels = {
  invited: "sso.signupInvited",
  domains: "sso.signupDomains",
  anyone: "sso.signupAnyone",
} as const;

function SignInContent(props: AdminSectionProps) {
  const { t } = useAccountPresentation();
  const api = useMemo(() => instanceAdminApi(props.session.request), [props.session.request]);
  const section = useAdminSection(props, "sso", api.sso);
  const sso = section.snapshot?.value;
  const yesNo = (value: boolean) => t(value ? "common.yes" : "common.no");
  return (
    <SettingsGroup title={t("sso.title")}>
      <SectionStatus {...section} online={props.online} at={section.snapshot?.at} />
      {section.snapshot && <SettingsText>{sso ? t("sso.on", { label: sso.label }) : t("sso.offStatus")}</SettingsText>}
      {sso && (
        <>
          <Detail label={t("sso.redirectUri")}>{sso.redirectUri}</Detail>
          <Detail label={t("sso.issuer")}>{sso.issuer}</Detail>
          <Detail label={t("sso.clientId")}>{sso.clientId}</Detail>
          <Detail label={t("sso.clientSecret")}>{t(sso.hasSecret ? "mobileInstance.secretSet" : "mobileInstance.secretUnset")}</Detail>
          <Detail label={t("sso.signup")}>{t(signupLabels[sso.signup])}</Detail>
          {sso.signup === "domains" && <Detail label={t("sso.domains")}>{sso.domains.join(", ")}</Detail>}
          {sso.signup !== "invited" && <Detail label={t("sso.signupRole")}>{t(sso.signupRole === "member" ? "admin.member" : "guest.badge")}</Detail>}
          <Detail label={t("sso.passwordLogin")}>{yesNo(sso.passwordLogin)}</Detail>
          {!sso.passwordLogin && <SettingsText kind="detail">{t("sso.passwordLoginHelp")}</SettingsText>}
          <Detail label={t("sso.linkByEmail")}>{yesNo(sso.linkByEmail)}</Detail>
          <Detail label={t("sso.trustProviderEmail")}>{yesNo(sso.trustProviderEmail)}</Detail>
          <Detail label={t("sso.sessionHours")}>{sso.sessionHours}</Detail>
          <Detail label={t("sso.deviceSessionHours")}>{sso.deviceSessionHours ?? t("mobileInstance.inheritSession")}</Detail>
        </>
      )}
      {supportsOperator(props, "sso") && section.snapshot ? (
        <SsoOperator props={props} section={section} saved={section.snapshot.value} />
      ) : (
        <BrowserHandoff props={props} title="mobileInstance.ssoProvider" reason="mobileInstance.ssoBrowser" path="/admin/sso" />
      )}
      {sso && (
        <>
          <Detail label={t("sso.scimTitle")}>{t(sso.scim.enabled ? "sso.scimOn" : "mobileInstance.scimOff")}</Detail>
          <Detail label={t("sso.scimUrl")}>{sso.scim.url}</Detail>
        </>
      )}
      {supportsOperator(props, "scimToken") && section.snapshot ? (
        <ScimOperator props={props} section={section} saved={section.snapshot.value} />
      ) : (
        <BrowserHandoff props={props} title="sso.scimTitle" reason="mobileInstance.scimBrowser" path="/admin/sso" />
      )}
    </SettingsGroup>
  );
}

export const SignInSection = scopedSection(SignInContent);

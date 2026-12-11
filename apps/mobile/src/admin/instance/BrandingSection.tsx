import { useCallback, useRef, useState } from "react";
import { Image } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../../account/preferences/SettingsUI";
import { ConnectionError } from "../../connection/errors";
import { radius } from "../../design/tokens";
import { useDestructiveConfirmation } from "../../security/SecurityUI";
import { instanceAdminApi } from "./api";
import { pickLogo } from "./logoPicker";
import { checkOnline, useAdminSection, type Notice } from "./controls";
import type { AdminSectionProps } from "../sections";
import { Actions, BrowserHandoff, scopedSection, SectionStatus } from "./ui";

function logoError(error: unknown): Notice {
  if (error instanceof ConnectionError) {
    if (error.code === "request_too_large" || error.details.status === 413) return { key: "error.logoTooLarge" };
    if (error.details.serverCode === "bad_image") return { key: "error.logoFormat" };
    if (error.code === "offline") return { key: "mobileAdmin.offline" };
  }
  return { key: "mobileInstance.failed" };
}

function BrandingContent(props: AdminSectionProps) {
  const { t } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const { session } = props;
  const read = useCallback((signal: AbortSignal) => instanceAdminApi(session.request).branding(session, signal), [session]);
  const section = useAdminSection(props, "branding", read);
  const [picking, setPicking] = useState(false);
  const picker = useRef(false);
  const [pickerError, setPickerError] = useState<Notice>();
  const [failedImage, setFailedImage] = useState<string>();
  const brand = section.snapshot?.value;
  const disabled = section.disabled || picking;

  async function replace() {
    if (disabled || picker.current || !brand) return;
    try {
      checkOnline(props, session.signal);
      picker.current = true;
      setPicking(true);
      setPickerError(undefined);
      const file = await pickLogo();
      if (!file || session.signal.aborted) return;
      checkOnline(props, session.signal);
      section.write({
        run: (request, signal, send) => send(() => instanceAdminApi(request).replaceLogo(session, file, signal)),
        observe: (latest) => (latest.logoUrl === brand.logoUrl ? false : latest.image === `data:${file.contentType};base64,${file.base64}` ? true : undefined),
        onError: (error) => {
          if (error instanceof ConnectionError && (error.details.status === 413 || error.details.serverCode === "bad_image")) return logoError(error);
        },
      });
    } catch (error) {
      if (!session.signal.aborted) setPickerError(logoError(error));
    } finally {
      picker.current = false;
      if (!session.signal.aborted) setPicking(false);
    }
  }

  return (
    <SettingsGroup title={t("branding.title")}>
      <SectionStatus {...section} online={props.online} at={section.snapshot?.at} />
      {brand && (
        <>
          <SettingsText kind="detail">{t("branding.intro")}</SettingsText>
          <SettingsText>{brand.name}</SettingsText>
          {brand.image && failedImage !== brand.logoUrl && (
            <Image
              accessible
              accessibilityLabel={t("branding.logo")}
              source={{ uri: brand.image }}
              resizeMode="contain"
              onError={() => setFailedImage(brand.logoUrl ?? undefined)}
              style={{ width: 72, height: 72, borderRadius: radius.control }}
            />
          )}
          {!brand.logoUrl && (
            <>
              <Image
                accessible
                accessibilityLabel={t("branding.logo")}
                // Metro needs a static asset reference to bundle the existing application icon.
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                source={require("../../../assets/instance-logo.png")}
                resizeMode="contain"
                style={{ width: 72, height: 72, borderRadius: radius.control }}
              />
              <SettingsText kind="detail">{t("mobileInstance.defaultLogo")}</SettingsText>
            </>
          )}
          {brand.logoUrl && (brand.svg || brand.previewFailed || failedImage === brand.logoUrl) && (
            <BrowserHandoff props={props} title="branding.preview" reason="mobileInstance.logoPreview" path="/admin/branding" />
          )}
          <SettingsText kind="detail">{t("branding.logoHelp")}</SettingsText>
          {pickerError && <SettingsText>{t(pickerError.key ?? "mobileInstance.failed")}</SettingsText>}
          <Actions>
            <SettingsButton label={t(picking ? "common.loading" : "branding.upload")} disabled={disabled} onPress={() => void replace()} />
            {brand.logoUrl && (
              <SettingsButton
                label={t("branding.removeLogo")}
                destructive
                disabled={disabled}
                onPress={() =>
                  confirm(t("branding.removeLogo"), t("mobileInstance.confirmLogo"), () => {
                    setPickerError(undefined);
                    section.write({
                      run: (request, signal, send) => send(() => instanceAdminApi(request).removeLogo(signal)),
                      observe: (latest) => latest.logoUrl === null,
                    });
                  })
                }
              />
            )}
          </Actions>
        </>
      )}
    </SettingsGroup>
  );
}

export const BrandingSection = scopedSection(BrandingContent);

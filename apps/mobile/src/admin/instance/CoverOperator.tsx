import { useCallback, useState } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsGroup, SettingsSwitch, SettingsText } from "../../account/preferences/SettingsUI";
import { record } from "../../connection/errors";
import { coverSearchSettingsInput, type CoverSearchSettings } from "../../reuse/operator";
import type { AdminSectionProps } from "../sections";
import { useAdminSection } from "./controls";
import { operatorRequest } from "./operator";
import { ApprovalButton, keptSecret, operatorError, SecretField, secretChange, supportsOperator, useOperatorPanel, usePrivateValue } from "./OperatorUI";
import { BrowserHandoff, SectionStatus, scopedSection } from "./ui";
import { UncertainWrite } from "./writes";

function CoverContent(props: AdminSectionProps) {
  const { t } = useAccountPresentation();
  const { request } = props.session;
  const supported = supportsOperator(props, "coverSearch");
  const verifyAccess = useCallback(
    async (signal: AbortSignal): Promise<CoverSearchSettings | null> => {
      // Reading the cover settings themselves requires a separate approval.
      if (supported) await request("/api/admin/settings", { signal });
      return null;
    },
    [request, supported],
  );
  const section = useAdminSection(props, "covers", verifyAccess);
  const panel = useOperatorPanel(props);
  const [draft, setDraft] = useState<Pick<CoverSearchSettings, "openverse" | "allowNonCommercial">>();
  const [unsplash, setUnsplash] = usePrivateValue(props.session, keptSecret);
  const [pexels, setPexels] = usePrivateValue(props.session, keptSecret);
  const [invalid, setInvalid] = useState(false);
  const saved = section.snapshot?.value;
  const disabled = section.disabled;
  if (!supported)
    return (
      <SettingsGroup title={t("admin.nav.covers")}>
        <BrowserHandoff props={props} title="admin.nav.covers" reason="mobileOperator.coverBrowser" path="/admin/covers" />
      </SettingsGroup>
    );

  function read() {
    section.write({
      operate: async (signal) => coverSettings(await panel.execute(operatorRequest("GET /api/admin/cover-search"), signal)),
      observe: () => undefined,
      accept: (settings) => settings,
      onError: operatorError,
    });
  }
  function save() {
    const flags = draft ?? saved;
    if (!flags) return;
    const input = coverSearchSettingsInput.safeParse({
      openverse: flags.openverse,
      allowNonCommercial: flags.allowNonCommercial,
      unsplashKey: secretChange(unsplash),
      pexelsKey: secretChange(pexels),
    });
    if (!input.success) {
      setInvalid(true);
      return;
    }
    section.write({
      operate: async (signal) => coverSettings(await panel.execute(operatorRequest("PUT /api/admin/cover-search", input.data), signal)),
      observe: () => undefined,
      accept: (settings) => {
        setDraft(undefined);
        setUnsplash(keptSecret);
        setPexels(keptSecret);
        setInvalid(false);
        return settings;
      },
      onError: operatorError,
    });
  }
  const flags = draft ?? saved;

  return (
    <SettingsGroup title={t("admin.nav.covers")}>
      <SectionStatus {...section} online={props.online} at={saved ? section.snapshot?.at : undefined} />
      {panel.review ?? (
        <>
          <ApprovalButton label="mobileOperator.readCover" disabled={disabled} onPress={read} />
          {!saved && <SettingsText kind="detail">{t("mobileOperator.coverRecheck")}</SettingsText>}
          {flags && (
            <>
              <SettingsSwitch
                label={t("mobileOperator.openverse")}
                value={flags.openverse}
                disabled={disabled}
                onChange={(openverse) => setDraft({ openverse, allowNonCommercial: flags.allowNonCommercial })}
              />
              <SettingsSwitch
                label={t("mobileOperator.nonCommercial")}
                value={flags.allowNonCommercial}
                disabled={disabled}
                onChange={(allowNonCommercial) => setDraft({ openverse: flags.openverse, allowNonCommercial })}
              />
              <SecretField
                label={t("mobileOperator.unsplashKey")}
                value={unsplash}
                change={setUnsplash}
                disabled={disabled}
                configured={saved?.unsplash === true}
                maxLength={200}
              />
              <SecretField
                label={t("mobileOperator.pexelsKey")}
                value={pexels}
                change={setPexels}
                disabled={disabled}
                configured={saved?.pexels === true}
                maxLength={200}
              />
              {invalid && <SettingsText>{t("error.invalidInput")}</SettingsText>}
              <ApprovalButton onPress={save} disabled={disabled} />
            </>
          )}
        </>
      )}
    </SettingsGroup>
  );
}

export function coverSettings(response: unknown): CoverSearchSettings {
  const { openverse, allowNonCommercial, unsplash, pexels } = record(record(response).settings);
  if (typeof openverse !== "boolean" || typeof allowNonCommercial !== "boolean" || typeof unsplash !== "boolean" || typeof pexels !== "boolean") {
    throw new UncertainWrite();
  }
  return { openverse, allowNonCommercial, unsplash, pexels };
}

export const CoverOperator = scopedSection(CoverContent);

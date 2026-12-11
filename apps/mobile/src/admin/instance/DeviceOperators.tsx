import { useCallback, useState } from "react";
import { Alert } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsGroup, SettingsInput, SettingsText } from "../../account/preferences/SettingsUI";
import { readSecurityJson, type AccountRequest } from "../../security/request";
import type { AdminSectionProps } from "../sections";
import type { InstanceSettings } from "../../reuse/contracts";
import { useAdminSection, type InstanceSection } from "./controls";
import { operatorRequest } from "./operator";
import { ApprovalButton, operatorError, supportsOperator, useOperatorPanel } from "./OperatorUI";
import { BrowserHandoff, SectionStatus, scopedSection } from "./ui";

export function DeviceRevocation({ props, section }: { props: AdminSectionProps; section: InstanceSection<InstanceSettings> }) {
  const { t } = useAccountPresentation();
  const panel = useOperatorPanel(props);
  if (panel.review) return panel.review;
  return (
    <ApprovalButton
      label="admin.revokeDeviceSessions"
      disabled={section.disabled}
      destructive
      onPress={() =>
        section.write({
          operate: async (signal) => {
            await panel.execute(operatorRequest("POST /api/admin/settings/revoke-device-sessions"), signal);
            Alert.alert(
              t("admin.deviceSessionsRevoked"),
              undefined,
              [
                {
                  text: t("mobileSecurity.done"),
                  onPress: () => void props.finishDeviceRevocation?.(signal).catch(() => undefined),
                },
              ],
              { cancelable: false },
            );
          },
          observe: () => undefined,
          keepsSnapshot: true,
          done: () => ({ key: "admin.deviceSessionsRevoked" }),
          onError: operatorError,
        })
      }
    />
  );
}

type Target = { id: string; name: string; email: string };
const noTargets: Target[] = [];

async function resetTargets(request: AccountRequest, owner: string, signal: AbortSignal) {
  const { users } = await readSecurityJson<{ users: Target[] }>(request, "/api/admin/users", { signal });
  return users.filter(({ id }) => id !== owner).map(({ id, name, email }) => ({ id, name, email }));
}

function TwoFactorContent(props: AdminSectionProps) {
  const { t, locale } = useAccountPresentation();
  const available = supportsOperator(props, "userTwoFactor");
  const { identity, request } = props.session;
  const read = useCallback(
    (signal: AbortSignal) => (available ? resetTargets(request, identity.userId, signal) : Promise.resolve(noTargets)),
    [available, identity.userId, request],
  );
  const section = useAdminSection(props, "reset-two-factor", read);
  const panel = useOperatorPanel(props);
  const [query, setQuery] = useState("");
  const q = query.trim().toLocaleLowerCase(locale);
  const targets = section.snapshot?.value.filter(({ name, email }) => `${name} ${email}`.toLocaleLowerCase(locale).includes(q));
  return (
    <SettingsGroup title={t("mobileOperator.resetTwoFactor")}>
      {!available ? (
        <BrowserHandoff props={props} title="mobileOperator.resetTwoFactor" reason="mobileOperator.twoFactorBrowser" path="/admin/users" />
      ) : (
        <>
          <SectionStatus {...section} online={props.online} at={section.snapshot?.at} />
          {panel.review ?? (
            <>
              <SettingsText kind="detail">{t("mobileOperator.twoFactorBrowser")}</SettingsText>
              <SettingsInput label={t("search.title")} value={query} onChangeText={setQuery} autoCorrect={false} autoComplete="off" />
              {targets?.map((target) => (
                <SettingsGroup key={target.id} title={target.name}>
                  <SettingsText kind="detail">{target.email}</SettingsText>
                  <ApprovalButton
                    label="mobileOperator.resetTwoFactor"
                    accessibilityLabel={`${t("mobileOperator.resetTwoFactor")} · ${target.name}`}
                    disabled={section.disabled}
                    destructive
                    onPress={() =>
                      section.write({
                        operate: (signal) => panel.execute(operatorRequest("DELETE /api/admin/users/:id/2fa", undefined, target.id), signal),
                        observe: () => undefined,
                        onError: operatorError,
                      })
                    }
                  />
                </SettingsGroup>
              ))}
            </>
          )}
        </>
      )}
    </SettingsGroup>
  );
}
export const ResetTwoFactor = scopedSection(TwoFactorContent);

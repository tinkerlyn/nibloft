import { useLayoutEffect, useState } from "react";
import { OperatorTokenShield } from "../../../modules/connection-keychain/operator-token-shield";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsSwitch, SettingsText } from "../../account/preferences/SettingsUI";
import { ssoSettingsInput } from "../../reuse/operator";
import { CopySecret, SecretText } from "../../security/SecurityUI";
import { record } from "../../connection/errors";
import type { AdminSectionProps } from "../sections";
import { observeSso, type SsoView } from "./api";
import type { InstanceSection } from "./controls";
import { UncertainWrite } from "./writes";
import { operatorRequest } from "./operator";
import { useShowOnceToken } from "./operator-secrets";
import { Actions } from "./ui";
import { ApprovalButton, keptSecret, operatorError, safeOperatorUrl, SecretField, supportsOperator, useOperatorPanel, usePrivateValue } from "./OperatorUI";

type Props = { props: AdminSectionProps; section: InstanceSection<SsoView | null>; saved: SsoView | null };

function initial(saved: SsoView | null) {
  return {
    label: saved?.label ?? "",
    issuer: saved?.issuer ?? "",
    clientId: saved?.clientId ?? "",
    signup: saved?.signup ?? ("invited" as const),
    signupRole: saved?.signupRole ?? ("member" as const),
    domains: saved?.domains.join("\n") ?? "",
    linkByEmail: saved?.linkByEmail ?? true,
    trustProviderEmail: saved?.trustProviderEmail ?? false,
    passwordLogin: saved?.passwordLogin ?? true,
    sessionHours: String(saved?.sessionHours ?? 12),
    deviceSessionHours: saved?.deviceSessionHours?.toString() ?? "",
  };
}

export function SsoOperator({ props, section, saved }: Props) {
  const { t } = useAccountPresentation();
  const panel = useOperatorPanel(props);
  const [draft, setDraft] = useState<ReturnType<typeof initial>>();
  const [secret, setSecret] = usePrivateValue(props.session, keptSecret);
  const [invalid, setInvalid] = useState(false);
  const disabled = section.disabled;
  if (panel.review) return panel.review;

  function disconnect() {
    section.write({
      operate: (signal) => panel.execute(operatorRequest("DELETE /api/admin/sso"), signal),
      observe: (latest) => latest === null,
      onError: operatorError,
    });
  }

  if (!draft)
    return (
      <Actions>
        <SettingsButton label={t("mobileInstance.ssoProvider")} disabled={disabled} onPress={() => setDraft(initial(saved))} />
        {saved && <ApprovalButton label="sso.stop" disabled={disabled} destructive onPress={disconnect} />}
      </Actions>
    );

  const form = draft;
  const sameApp = saved?.issuer.replace(/\/+$/, "") === form.issuer.trim().replace(/\/+$/, "") && saved?.clientId === form.clientId.trim();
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
    const replaces = secret.mode === "replaced";
    const input = ssoSettingsInput.safeParse({
      ...form,
      domains: form.domains.split(/[\s,;]+/).filter(Boolean),
      sessionHours: Number(form.sessionHours),
      deviceSessionHours: form.deviceSessionHours.trim() ? Number(form.deviceSessionHours) : null,
      clientSecret: replaces ? secret.value : undefined,
    });
    if (
      !input.success ||
      !safeOperatorUrl(form.issuer.trim()) ||
      (replaces && !secret.value) ||
      ((!sameApp || !saved?.hasSecret) && !replaces) ||
      (input.data.signup === "domains" && !input.data.domains.length)
    ) {
      setInvalid(true);
      return;
    }
    const { clientSecret: _secret, ...expected } = input.data;
    section.write({
      operate: (signal) => panel.execute(operatorRequest("PUT /api/admin/sso", input.data), signal),
      observe: observeSso(expected, replaces),
      done: () => {
        discard();
        return { key: "sso.saved" };
      },
      onObserved: discard,
      onError: operatorError,
    });
  }

  return (
    <SettingsGroup title={t("mobileInstance.ssoProvider")}>
      <SettingsInput label={t("sso.label")} value={form.label} onChangeText={(label) => update({ label })} editable={!disabled} maxLength={60} />
      <SettingsInput
        label={t("sso.issuer")}
        value={form.issuer}
        onChangeText={(issuer) => update({ issuer, trustProviderEmail: false })}
        editable={!disabled}
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={300}
      />
      <SettingsInput
        label={t("sso.clientId")}
        value={form.clientId}
        onChangeText={(clientId) => update({ clientId })}
        editable={!disabled}
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={300}
      />
      <SecretField
        label={t("sso.clientSecret")}
        value={secret}
        change={setSecret}
        disabled={disabled}
        configured={!!(sameApp && saved?.hasSecret)}
        maxLength={1000}
        allowRemove={false}
      />
      {!sameApp && saved?.hasSecret && <SettingsText kind="detail">{t("mobileOperator.previousSecretRemoved")}</SettingsText>}
      <Choices<typeof form.signup>
        label={t("sso.signup")}
        value={form.signup}
        disabled={disabled}
        choices={[
          { value: "invited", label: t("sso.signupInvited") },
          { value: "domains", label: t("sso.signupDomains") },
          { value: "anyone", label: t("sso.signupAnyone") },
        ]}
        onChange={(signup) => update({ signup })}
      />
      {form.signup === "domains" && (
        <SettingsInput
          label={t("sso.domains")}
          value={form.domains}
          onChangeText={(domains) => update({ domains })}
          editable={!disabled}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
        />
      )}
      {form.signup !== "invited" && (
        <Choices<typeof form.signupRole>
          label={t("sso.signupRole")}
          value={form.signupRole}
          disabled={disabled}
          choices={[
            { value: "member", label: t("admin.member") },
            { value: "guest", label: t("guest.badge") },
          ]}
          onChange={(signupRole) => update({ signupRole })}
        />
      )}
      <SettingsSwitch label={t("sso.linkByEmail")} value={form.linkByEmail} disabled={disabled} onChange={(linkByEmail) => update({ linkByEmail })} />
      <SettingsSwitch
        label={t("sso.trustProviderEmail")}
        value={form.trustProviderEmail}
        disabled={disabled}
        onChange={(trustProviderEmail) => update({ trustProviderEmail })}
      />
      <SettingsSwitch label={t("sso.passwordLogin")} value={form.passwordLogin} disabled={disabled} onChange={(passwordLogin) => update({ passwordLogin })} />
      <SettingsInput
        label={t("sso.sessionHours")}
        value={form.sessionHours}
        onChangeText={(sessionHours) => update({ sessionHours })}
        editable={!disabled}
        keyboardType="number-pad"
      />
      <SettingsInput
        label={t("sso.deviceSessionHours")}
        value={form.deviceSessionHours}
        placeholder={t("mobileInstance.inheritSession")}
        onChangeText={(deviceSessionHours) => update({ deviceSessionHours })}
        editable={!disabled}
        keyboardType="number-pad"
      />
      {invalid && <SettingsText>{t("error.invalidInput")}</SettingsText>}
      <ApprovalButton disabled={disabled} onPress={save} />
      <SettingsButton label={t("common.cancel")} disabled={disabled} onPress={discard} />
    </SettingsGroup>
  );
}

export function ScimOperator({ props, section, saved }: Props) {
  const { t } = useAccountPresentation();
  const panel = useOperatorPanel(props);
  const token = useShowOnceToken(props.session);
  const { visible, markShown } = token;
  useLayoutEffect(() => {
    markShown(visible);
  }, [visible, markShown]);
  if (!supportsOperator(props, "scimToken") || !saved) return null;
  if (panel.review) return panel.review;

  function change(create: boolean) {
    token.clear();
    section.write({
      operate: async (signal) => {
        const response = await panel.execute(operatorRequest(create ? "POST /api/admin/sso/scim-token" : "DELETE /api/admin/sso/scim-token"), signal);
        if (!create) return;
        const { token: value } = record(response);
        if (typeof value !== "string" || !/^scim_[A-Za-z0-9_-]+$/.test(value)) throw new UncertainWrite();
        token.issue(value);
      },
      observe: (latest) => (create ? undefined : !latest?.scim.enabled),
      onError: operatorError,
    });
  }

  return (
    <>
      <OperatorTokenShield collapsable={false} style={{ width: 0, height: 0 }} />
      {visible !== "" && (
        <SettingsGroup title={t("sso.scimToken")}>
          <SettingsText>{t("sso.scimTokenOnce")}</SettingsText>
          <SettingsText>{t("mobileOperator.tokenBackground")}</SettingsText>
          <SecretText>{visible}</SecretText>
          <CopySecret value={visible} label="common.copy" />
          <SettingsButton label={t("mobileSecurity.done")} onPress={token.clear} />
        </SettingsGroup>
      )}
      <Actions>
        <ApprovalButton label={saved.scim.enabled ? "sso.scimNewToken" : "sso.scimTurnOn"} disabled={section.disabled} onPress={() => change(true)} />
        {saved.scim.enabled && <ApprovalButton label="sso.scimTurnOff" disabled={section.disabled} destructive onPress={() => change(false)} />}
      </Actions>
    </>
  );
}

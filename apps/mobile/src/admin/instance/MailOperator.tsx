import { useState } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsText } from "../../account/preferences/SettingsUI";
import { mailSettingsInput } from "../../reuse/operator";
import type { AdminSectionProps } from "../sections";
import type { MailView } from "./api";
import type { InstanceSection } from "./controls";
import { operatorRequest } from "./operator";
import { ApprovalButton, keptSecret, operatorError, SecretField, useOperatorPanel, usePrivateValue } from "./OperatorUI";

function initial(saved: MailView | null) {
  return {
    provider: saved?.provider ?? ("smtp" as const),
    from: saved?.from ?? "",
    host: saved?.smtp?.host ?? "",
    port: String(saved?.smtp?.port ?? 587),
    security: saved?.smtp?.security ?? ("starttls" as const),
    user: saved?.smtp?.user ?? "",
  };
}

export function MailOperator({ props, section, saved }: { props: AdminSectionProps; section: InstanceSection<MailView | null>; saved: MailView | null }) {
  const { t } = useAccountPresentation();
  const panel = useOperatorPanel(props);
  const [draft, setDraft] = useState<ReturnType<typeof initial>>();
  const [secret, setSecret] = usePrivateValue(props.session, keptSecret);
  const [invalid, setInvalid] = useState(false);
  const disabled = section.disabled;
  if (panel.review) return panel.review;
  if (!draft) return <SettingsButton label={t("mobileInstance.mailRelay")} disabled={disabled} onPress={() => setDraft(initial(saved))} />;
  const form = draft;
  const smtp = form.provider === "smtp";
  const canReplace = !smtp || !!form.user;
  const hasSecret = saved?.provider === form.provider && saved.hasSecret;
  const update = (patch: Partial<typeof form>) => {
    setInvalid(false);
    setDraft({ ...form, ...patch });
  };

  function save() {
    const replaces = canReplace && secret.mode === "replaced";
    const password = replaces ? secret.value : undefined;
    const parsed = mailSettingsInput.safeParse({
      provider: form.provider,
      from: form.from,
      ...(smtp ? { smtp: { host: form.host, port: Number(form.port), security: form.security, user: form.user, password } } : { resendKey: password }),
    });
    if (!parsed.success || (smtp && !/^[a-z0-9.:[\]_-]+$/i.test(form.host.trim())) || (replaces && !password) || (!smtp && !hasSecret && !password)) {
      setInvalid(true);
      return;
    }
    const { provider, from, smtp: relay } = parsed.data;
    const publicRelay = relay && { host: relay.host, port: relay.port, security: relay.security, user: relay.user };
    section.write({
      operate: (signal) => panel.execute(operatorRequest("PUT /api/admin/mail", parsed.data), signal),
      observe: observeMail(provider, from, publicRelay, replaces, canReplace),
      done: () => {
        setDraft(undefined);
        setSecret(keptSecret);
        return { key: "mail.saved" };
      },
      onObserved: () => {
        setDraft(undefined);
        setSecret(keptSecret);
      },
      onError: operatorError,
    });
  }

  return (
    <SettingsGroup title={t("mobileInstance.mailRelay")}>
      <Choices<typeof form.provider>
        label={t("mail.provider")}
        value={form.provider}
        disabled={disabled}
        choices={[
          { value: "smtp", label: "SMTP" },
          { value: "resend", label: "Resend" },
        ]}
        onChange={(provider) => {
          setSecret(keptSecret);
          update({ provider });
        }}
      />
      <SettingsInput label={t("mail.from")} value={form.from} onChangeText={(from) => update({ from })} editable={!disabled} maxLength={200} />
      {smtp && (
        <>
          <SettingsInput
            label={t("mail.host")}
            value={form.host}
            onChangeText={(host) => update({ host })}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={200}
          />
          <SettingsInput
            label={t("mail.port")}
            value={form.port}
            onChangeText={(port) => update({ port })}
            editable={!disabled}
            keyboardType="number-pad"
            maxLength={5}
          />
          <Choices<typeof form.security>
            label={t("mail.security")}
            value={form.security}
            disabled={disabled}
            choices={[
              { value: "starttls", label: "STARTTLS" },
              { value: "tls", label: "SSL/TLS" },
              { value: "none", label: t("mail.securityNone") },
            ]}
            onChange={(security) => update({ security, port: security === "tls" ? "465" : form.port === "465" ? "587" : form.port })}
          />
          <SettingsInput
            label={t("mail.user")}
            value={form.user}
            onChangeText={(user) => {
              if (!user) setSecret(keptSecret);
              update({ user });
            }}
            editable={!disabled}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={200}
          />
        </>
      )}
      {canReplace ? (
        <SecretField
          label={t(smtp ? "mail.password" : "mail.resendKey")}
          value={secret}
          change={setSecret}
          disabled={disabled}
          configured={!!hasSecret}
          maxLength={500}
          allowRemove={false}
        />
      ) : (
        <SettingsText>{t("mobileOperator.removed")}</SettingsText>
      )}
      {saved?.hasSecret && saved.provider !== form.provider && <SettingsText kind="detail">{t("mobileOperator.previousSecretRemoved")}</SettingsText>}
      {invalid && <SettingsText>{t("error.invalidInput")}</SettingsText>}
      <ApprovalButton disabled={disabled} onPress={save} />
      <SettingsButton
        label={t("common.cancel")}
        disabled={disabled}
        onPress={() => {
          setDraft(undefined);
          setSecret(keptSecret);
          setInvalid(false);
        }}
      />
    </SettingsGroup>
  );
}

function observeMail(
  provider: MailView["provider"],
  from: string,
  publicRelay: NonNullable<MailView["smtp"]> | undefined,
  replaces: boolean,
  canReplace: boolean,
) {
  return (latest: MailView | null) => {
    if (latest?.provider !== provider || latest.from !== from) return false;
    if (
      publicRelay &&
      (latest.smtp?.host !== publicRelay.host ||
        latest.smtp.port !== publicRelay.port ||
        latest.smtp.security !== publicRelay.security ||
        latest.smtp.user !== publicRelay.user)
    )
      return false;
    if (replaces) return undefined;
    return canReplace || !latest.hasSecret;
  };
}

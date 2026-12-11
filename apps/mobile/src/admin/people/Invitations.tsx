import { useLayoutEffect, useMemo, useState } from "react";
import { Alert, Share, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsText, styles } from "../../account/preferences/SettingsUI";
import { createInvitationInput, type MemberRole } from "../../reuse/admin";
import { CopySecret, SecretText, SecurityRow, useSecurityDate } from "../../security/SecurityUI";
import { AdminFeedback, AdminReadStatus, AdminWriteStatus } from "../AdminUI";
import { useAdminChange, useAdminResource } from "../resource";
import type { AdminSectionProps } from "../sections";
import { peopleApi } from "./api";

export function Invitations(props: AdminSectionProps) {
  const { session, online } = props;
  const { t } = useAccountPresentation();
  const date = useSecurityDate();
  const api = useMemo(() => peopleApi(session.request), [session]);
  const list = useAdminResource(session, online, "invitations", api.invitations);
  const { change, disabled, busy, refusal } = useAdminChange(props, list);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<MemberRole>("member");
  const [issued, setIssued] = useState<{ url: string; emailedTo?: string }>();
  const [shareError, setShareError] = useState(false);
  const draft = createInvitationInput.safeParse({ email: email.trim() || undefined, role });

  useLayoutEffect(() => {
    if (!issued) return;
    return session.protectLeave((leave) =>
      Alert.alert(t("mobileAdmin.discardInvite"), t("mobileAdmin.discardInviteConfirm"), [
        { text: t("common.cancel"), style: "cancel" },
        { text: t("mobileAdmin.discardInvite"), style: "destructive", onPress: leave },
      ]),
    );
  }, [issued, session, t]);

  function create() {
    if (!draft.success || issued || !list.snapshot) return;
    const input = draft.data;
    const known = new Set(list.snapshot.value.map(({ id }) => id));
    change(
      (request, signal, beforeSend) => peopleApi(request).invite(input, session.identity.issuer, signal, beforeSend),
      {
        invitation: true,
        observed: (value) => value.some((entry) => !known.has(entry.id) && entry.role === input.role && entry.email === (input.email ?? null)),
      },
      ({ url, emailed }) => {
        setIssued({ url, emailedTo: emailed ? input.email : undefined });
        setEmail("");
      },
    );
  }

  if (issued) {
    return (
      <SettingsGroup title={t("mobileAdmin.invitationLink")}>
        <SettingsText>{t("mobileAdmin.showOnce")}</SettingsText>
        {issued.emailedTo && <SettingsText>{t("admin.inviteEmailed", { email: issued.emailedTo })}</SettingsText>}
        <SecretText>{issued.url}</SecretText>
        <View style={styles.actions}>
          <CopySecret value={issued.url} label="common.copy" />
          <SettingsButton
            label={t("mobileAdmin.shareLink")}
            onPress={() => {
              if (session.signal.aborted || session.isBusy()) return;
              setShareError(false);
              void session.exclusive(() => Share.share({ url: issued.url })).catch(() => setShareError(true));
            }}
          />
          <SettingsButton label={t("mobileSecurity.done")} onPress={() => session.leave(() => setIssued(undefined))} />
        </View>
        {shareError && <AdminFeedback message={t("mobileAdmin.shareFailed")} />}
      </SettingsGroup>
    );
  }

  return (
    <>
      <AdminReadStatus {...list} online={online} refresh={() => void list.load()} />
      <AdminWriteStatus notice={list.notice} refusal={refusal} />
      {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      <SettingsGroup title={t("admin.invite")}>
        <SettingsText kind="detail">{t("admin.inviteHelp")}</SettingsText>
        <SettingsInput
          label={t("admin.inviteEmail")}
          value={email}
          onChangeText={setEmail}
          editable={!disabled}
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          maxLength={254}
        />
        {email.trim() && !draft.success && <SettingsText kind="detail">{t("mobileAdmin.invalidEmail")}</SettingsText>}
        <Choices
          label={t("admin.role")}
          choices={[
            { value: "member", label: t("admin.member") },
            { value: "admin", label: t("admin.admin") },
          ]}
          value={role}
          onChange={setRole}
          disabled={disabled}
        />
        <View style={styles.actions}>
          <SettingsButton label={t("admin.createLink")} disabled={disabled || !draft.success} onPress={create} />
        </View>
      </SettingsGroup>
      <SettingsGroup title={t("admin.nav.invite")}>
        {list.snapshot?.value.length === 0 && <SettingsText kind="detail">{t("mobileAdmin.noInvitations")}</SettingsText>}
        {list.snapshot?.value.map((invitation) => {
          const recipient = invitation.email ?? t("admin.openLink");
          return (
            <SecurityRow key={invitation.id}>
              <SettingsText kind="header">{recipient}</SettingsText>
              <SettingsText kind="detail">
                {invitation.role === "guest"
                  ? t("guest.invitedOn", { title: invitation.page?.title || t("common.untitled") })
                  : t(invitation.role === "admin" ? "admin.admin" : "admin.member")}
              </SettingsText>
              <SettingsText kind="detail">
                {t(Date.parse(invitation.expiresAt) > Date.now() ? "guest.pending" : "mobileAdmin.expired", { date: date(invitation.expiresAt) })}
              </SettingsText>
              <View style={styles.actions}>
                <SettingsButton
                  label={t("admin.revoke")}
                  accessibilityLabel={t("mobileAdmin.personAction", { action: t("admin.revoke"), name: recipient })}
                  accessibilityHint={!online ? t("mobileAdmin.offline") : undefined}
                  disabled={disabled}
                  destructive
                  onPress={() =>
                    change((request, signal, beforeSend) => peopleApi(request).withdraw(invitation.id, signal, beforeSend), {
                      observed: (value) => !value.some(({ id }) => id === invitation.id),
                    })
                  }
                />
              </View>
            </SecurityRow>
          );
        })}
      </SettingsGroup>
    </>
  );
}

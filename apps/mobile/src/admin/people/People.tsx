import { useMemo } from "react";
import { View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText, styles } from "../../account/preferences/SettingsUI";
import { SecurityRow, useDestructiveConfirmation } from "../../security/SecurityUI";
import { AdminReadStatus, AdminWriteStatus, Handoff } from "../AdminUI";
import { useAdminChange, useAdminResource } from "../resource";
import type { AdminSectionProps } from "../sections";
import { membershipBlock, membershipObserved, peopleApi, type MembershipChange, type OperatorGuest, type OperatorUser } from "./api";

export function Accounts(props: AdminSectionProps) {
  return <People {...props} kind="accounts" />;
}

export function Guests(props: AdminSectionProps) {
  return <People {...props} kind="guests" />;
}

type Person = OperatorUser & Partial<Pick<OperatorGuest, "pages">>;

function People({ kind, ...props }: AdminSectionProps & { kind: "accounts" | "guests" }) {
  const { session, online } = props;
  const { t } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const api = useMemo(() => peopleApi(session.request), [session]);
  const list = useAdminResource<Person[]>(session, online, kind, api[kind]);
  const { change, disabled, busy, refusal } = useAdminChange(props, list);
  const guests = kind === "guests";
  const self = session.identity.userId;

  function update(person: Person, patch: MembershipChange) {
    const { id, role } = person;
    const allowed = () => {
      const current = list.resource.snapshot?.value;
      const target = current?.find(({ id }) => id === person.id);
      if (!current || !target || target.role !== person.role || target.disabled !== person.disabled) return false;
      return !membershipBlock(current, target, self, patch);
    };
    change(
      (request, signal, beforeSend) => peopleApi(request).change(person.id, patch, signal, beforeSend),
      {
        observed: (people) =>
          role === "guest" && patch.role === "member" ? !people.some((person) => person.id === id) : membershipObserved(people, id, patch),
      },
      () => {
        if (person.id === self && patch.role === "member") session.accessDenied(false);
      },
      allowed,
    );
  }

  return (
    <>
      {guests && <SettingsText kind="detail">{t("mobileAdmin.guestsHelp")}</SettingsText>}
      <AdminReadStatus {...list} online={online} refresh={() => void list.load()} />
      <AdminWriteStatus notice={list.notice} refusal={refusal} />
      {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      <SettingsGroup title={t(guests ? "guest.adminTitle" : "mobileAdmin.accounts")}>
        {list.snapshot?.value.length === 0 && <SettingsText kind="detail">{t(guests ? "guest.none" : "mobileAdmin.noAccounts")}</SettingsText>}
        {list.snapshot?.value.map((person) => {
          const role = person.role === "admin" ? "admin.admin" : person.role === "member" ? "admin.member" : "guest.badge";
          const rolePatch = { role: person.role === "admin" || person.role === "guest" ? "member" : "admin" } as const;
          const statePatch = { disabled: !person.disabled };
          const roleBlock = membershipBlock(list.snapshot!.value, person, self, rolePatch);
          const stateBlock = membershipBlock(list.snapshot!.value, person, self, statePatch);
          const roleLabel = t(guests ? "guest.makeMember" : person.role === "admin" ? "mobileAdmin.demote" : "mobileAdmin.promote");
          const stateLabel = t(person.disabled ? "admin.enable" : "admin.disable");
          const reasons = [...new Set([roleBlock, stateBlock])].filter((reason) => reason !== undefined);
          return (
            <SecurityRow key={person.id}>
              <SettingsText kind="header">{person.name}</SettingsText>
              <SettingsText kind="detail">{person.email}</SettingsText>
              <SettingsText kind="detail">
                {[t(role), t(person.disabled ? "mobileAdmin.disabled" : "mobileAdmin.active"), person.id === self ? t("common.you") : ""]
                  .filter(Boolean)
                  .join(" · ")}
              </SettingsText>
              {person.pages && (
                <>
                  <SettingsText kind="detail">{t(person.pages.length ? "mobileAdmin.pageGrants" : "guest.seesNothing")}</SettingsText>
                  {person.pages.map((page) => (
                    <SettingsText key={page.id} kind="detail">{`${page.title || t("common.untitled")} · ${t(`role.page.${page.role}`)}`}</SettingsText>
                  ))}
                </>
              )}
              <View style={styles.actions}>
                <SettingsButton
                  label={roleLabel}
                  accessibilityLabel={t("mobileAdmin.personAction", { action: roleLabel, name: person.name })}
                  accessibilityHint={roleBlock ? t(roleBlock) : !online ? t("mobileAdmin.offline") : undefined}
                  disabled={disabled || !!roleBlock}
                  onPress={() => {
                    if (guests) confirm(roleLabel, t("guest.makeMemberConfirm", { name: person.name }), () => update(person, rolePatch));
                    else if (person.id === self) confirm(roleLabel, t("mobileAdmin.ownRoleConfirm"), () => update(person, rolePatch));
                    else update(person, rolePatch);
                  }}
                />
                <SettingsButton
                  label={stateLabel}
                  accessibilityLabel={t("mobileAdmin.personAction", { action: stateLabel, name: person.name })}
                  accessibilityHint={stateBlock ? t(stateBlock) : !online ? t("mobileAdmin.offline") : undefined}
                  disabled={disabled || !!stateBlock}
                  destructive={!person.disabled}
                  onPress={() => {
                    if (statePatch.disabled) confirm(stateLabel, t("mobileAdmin.disableConfirm", { name: person.name }), () => update(person, statePatch));
                    else update(person, statePatch);
                  }}
                />
              </View>
              {reasons.map((reason) => (
                <SettingsText key={reason} kind="detail">
                  {t(reason)}
                </SettingsText>
              ))}
            </SecurityRow>
          );
        })}
        <Handoff
          session={session}
          online={online}
          path={guests ? "/admin/guests" : "/admin/users"}
          detail={t(guests ? "mobileAdmin.guestEmailWeb" : "mobileAdmin.accountCredentialsWeb")}
        />
      </SettingsGroup>
    </>
  );
}

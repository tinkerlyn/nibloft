import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsInput, SettingsText, styles } from "../account/preferences/SettingsUI";
import { connection, type AccountIdentity } from "../connection";
import { emailSchema } from "../reuse/account";
import { GROUP_WORKSPACE_ROLES, WORKSPACE_ROLES, type WorkspaceRole } from "../reuse/spaces";
import { useDestructiveConfirmation } from "../security/SecurityUI";
import { isLastOwner, spaceAdminClient, type Candidate, type MembershipSnapshot, type SpaceChange } from "./admin";
import { spaceFailure, useAnnounce, useRetryWait, type SpaceFailure } from "./useSpaceAdmin";

export type GrantDraft = {
  kind: "member" | "group";
  target?: Candidate;
  email: string;
  role: WorkspaceRole;
  expectedRole: WorkspaceRole | null;
};

export function grantDraft(kind: GrantDraft["kind"], target?: Candidate, expectedRole: WorkspaceRole | null = null): GrantDraft {
  return { kind, target, email: "", role: expectedRole ?? "viewer", expectedRole };
}

type Props = {
  identity: AccountIdentity;
  space: string;
  disabled: boolean;
  snapshot: MembershipSnapshot;
  draft: GrantDraft;
  update: (next: GrantDraft) => void;
  cancel?: () => void;
  run: (change: SpaceChange) => Promise<boolean>;
};

export function GrantForm({ identity, space, disabled, snapshot, draft, update, cancel, run }: Props) {
  const { t } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const { kind, email, target, role, expectedRole } = draft;
  const group = kind === "group";
  const adding = expectedRole === null;
  const [groups, setGroups] = useState<Candidate[]>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SpaceFailure>();
  const request = useRef<AbortController | null>(null);
  const wait = useRetryWait(failure?.retryAt);
  useLayoutEffect(() => {
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [disabled]);
  const loadGroups = useEffectEvent(() => {
    if (!groups && !failure) void pick();
  });
  useEffect(() => {
    if (disabled) setBusy(false);
    else if (adding && group) loadGroups();
  }, [disabled, adding, group]);
  useAnnounce(failure && t(failure.message));
  const parsed = emailSchema.safeParse(email);
  const unavailable = disabled || busy || wait > 0;
  const choices = groups?.filter((option) => !snapshot.groups.some(({ groupId }) => groupId === option.id));
  const current = group
    ? snapshot.groups.find(({ groupId }) => groupId === target?.id)?.role
    : snapshot.members.find(({ userId }) => userId === target?.id)?.role;
  const conflict = (current ?? null) !== expectedRole;
  const locked = unavailable || !target || conflict || isLastOwner(snapshot, expectedRole);
  const remove = t(group ? "workspace.removeGroup" : "workspace.removeMember");

  async function pick() {
    if (disabled || wait || request.current || !adding || (!group && (!parsed.success || target))) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setFailure(undefined);
    try {
      const remote = await connection.pinAccount(identity);
      if (signal.aborted) return;
      const client = spaceAdminClient(remote.request);
      if (group) {
        const options = await client.groups(signal);
        if (!signal.aborted) setGroups(options);
      } else if (parsed.success) {
        const user = await client.lookup(space, parsed.data, signal);
        if (!signal.aborted) update({ ...draft, target: user });
      }
    } catch (error) {
      if (!signal.aborted) setFailure(spaceFailure(error, "mobileSpaces.membersReadFailed"));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  function save(next: WorkspaceRole | null) {
    if (locked || !target || next === expectedRole || (next === null && target.id === identity.userId && !group)) return;
    const id = target.id;
    if (!group) void run({ kind: "member", space, grant: { id, expectedRole, role: next } });
    else if (next !== "owner" && expectedRole !== "owner") void run({ kind: "group", space, grant: { id, expectedRole, role: next } });
  }

  return (
    <>
      {adding && !group && (
        <>
          <SettingsText kind="detail">{t("mobileSpaces.addHelp")}</SettingsText>
          <SettingsInput
            label={t("auth.email")}
            value={email}
            editable={!disabled && !busy}
            autoFocus
            maxLength={254}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onChangeText={(text) => {
              setFailure(undefined);
              update({ ...grantDraft("member"), email: text });
            }}
            onSubmitEditing={() => void pick()}
          />
          {!target && <SettingsButton label={t("mobileSpaces.findPerson")} disabled={unavailable || !parsed.success} onPress={() => void pick()} />}
        </>
      )}
      {adding &&
        group &&
        (!choices ? (
          failure && <SettingsButton label={t("mobileAuth.tryAgain")} disabled={unavailable} onPress={() => void pick()} />
        ) : choices.length ? (
          <Choices
            label={t("workspace.groupsTitle")}
            value={target?.id}
            choices={choices.map(({ id, name }) => ({ value: id, label: name }))}
            disabled={unavailable}
            onChange={(id) =>
              update(
                grantDraft(
                  "group",
                  choices.find((option) => option.id === id),
                ),
              )
            }
          />
        ) : (
          <SettingsText kind="detail">{t("mobileSharing.noGroups")}</SettingsText>
        ))}
      {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      {failure && <SettingsText kind="detail">{wait ? t("mobileSpaces.retrySeconds", { count: wait }) : t(failure.message)}</SettingsText>}
      {target && !(adding && group) && <SettingsText>{target.name}</SettingsText>}
      {!adding && email && <SettingsText kind="detail">{email}</SettingsText>}
      {conflict ? (
        <SettingsText kind="detail">
          {adding && current ? t("mobileSharing.currentRole", { role: t(`role.workspace.${current}`) }) : t("error.sharingRoleConflict")}
        </SettingsText>
      ) : (
        target && (
          <Choices
            label={t(group ? "workspace.groupRoleOf" : "workspace.roleOf", { name: target.name })}
            value={role}
            disabled={locked}
            onChange={(role) => update({ ...draft, role })}
            choices={(group ? GROUP_WORKSPACE_ROLES : WORKSPACE_ROLES).map((value) => ({ value, label: t(`role.workspace.${value}`) }))}
          />
        )
      )}
      <View style={styles.actions}>
        {cancel && <SettingsButton label={t("common.cancel")} onPress={cancel} />}
        {target && !conflict && (
          <SettingsButton label={t(adding ? "common.add" : "common.save")} disabled={locked || role === expectedRole} onPress={() => save(role)} />
        )}
        {!adding && target && (group || target.id !== identity.userId) && role === expectedRole && (
          <SettingsButton
            label={remove}
            destructive
            disabled={locked}
            onPress={() => confirm(remove, [target.name, email].filter(Boolean).join("\n") + "\n\n" + t("mobileSpaces.inherited"), () => save(null))}
          />
        )}
      </View>
    </>
  );
}

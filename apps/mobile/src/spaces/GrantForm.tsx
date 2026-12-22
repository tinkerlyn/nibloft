import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsInput, SettingsText, styles } from "../account/preferences/SettingsUI";
import { connection, type AccountIdentity } from "../connection";
import { emailSchema } from "../reuse/account";
import { GROUP_WORKSPACE_ROLES, WORKSPACE_ROLES, type WorkspaceRole } from "../reuse/spaces";
import { useDestructiveConfirmation } from "../security/SecurityUI";
import { directoryRefused, includeTeamEntries, sameShareTeam, type ShareTeam } from "../teams/directory";
import { isLastOwner, spaceAdminClient, type Candidate, type MembershipSnapshot, type SpaceChange } from "./admin";
import { spaceFailure, useAnnounce, useRetryWait, type SpaceFailure } from "./useSpaceAdmin";

export type GrantDraft = {
  kind: "member" | "group";
  target?: Candidate;
  email: string;
  role: WorkspaceRole;
  expectedRole: WorkspaceRole | null;
  pickerTeam?: ShareTeam;
};

export function grantDraft(kind: GrantDraft["kind"], target?: Candidate, expectedRole: WorkspaceRole | null = null): GrantDraft {
  return { kind, target, email: "", role: expectedRole ?? "viewer", expectedRole };
}

type Props = {
  identity: AccountIdentity;
  space: string;
  session?: string;
  lookup?: boolean;
  disabled: boolean;
  snapshot: MembershipSnapshot;
  draft: GrantDraft;
  update: (next: GrantDraft) => void;
  cancel?: () => void;
  run: (change: SpaceChange) => Promise<boolean>;
  invalidate?: () => void;
};

export function GrantForm({ identity, space, session, lookup = true, disabled, snapshot, draft, update, cancel, run, invalidate }: Props) {
  const { t } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const { kind, email, role, expectedRole } = draft;
  const { team } = snapshot;
  const group = kind === "group";
  const adding = expectedRole === null;
  const [loaded, setLoaded] = useState<{ snapshot: MembershipSnapshot; choices: Candidate[] }>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SpaceFailure>();
  const request = useRef<AbortController | null>(null);
  const wait = useRetryWait(failure?.retryAt);
  const useChoices = adding && (group || !!team);
  const useEmail = adding && !group && lookup && !team?.grantsOnly;
  const availableChoices = disabled || loaded?.snapshot !== snapshot ? undefined : loaded.choices;
  const choices = availableChoices?.filter(({ id }) =>
    group ? !snapshot.groups.some(({ groupId }) => groupId === id) : !snapshot.members.some(({ userId }) => userId === id),
  );
  const target =
    adding && (team?.grantsOnly || draft.pickerTeam)
      ? (sameShareTeam(team, draft.pickerTeam) && choices?.find(({ id }) => id === draft.target?.id)) || undefined
      : draft.target;
  const currentForm = useRef({ disabled, snapshot, draft });
  useLayoutEffect(() => {
    currentForm.current = { disabled, snapshot, draft };
  }, [disabled, snapshot, draft]);
  useLayoutEffect(() => {
    setLoaded(undefined);
    setBusy(false);
    setFailure(undefined);
    return () => {
      currentForm.current.disabled = true;
      request.current?.abort();
      request.current = null;
    };
  }, [disabled, snapshot, useChoices]);
  const loadChoices = useEffectEvent(() => void pick("directory"));
  useEffect(() => {
    if (!disabled && useChoices) loadChoices();
  }, [disabled, snapshot, useChoices]);
  useAnnounce(failure && t(failure.message));
  const parsed = emailSchema.safeParse(email);
  const unavailable = disabled || busy || wait > 0;
  const current = group
    ? snapshot.groups.find(({ groupId }) => groupId === draft.target?.id)?.role
    : snapshot.members.find(({ userId }) => userId === draft.target?.id)?.role;
  const conflict = (current ?? null) !== expectedRole;
  const locked = unavailable || !target || conflict || isLastOwner(snapshot, expectedRole);
  const remove = t(group ? "workspace.removeGroup" : "workspace.removeMember");

  async function pick(source: "directory" | "email") {
    if (disabled || wait || request.current || (source === "directory" ? !useChoices : !useEmail || !parsed.success || !!target)) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setFailure(undefined);
    try {
      const remote = await connection.pinAccount(identity);
      if (signal.aborted) return;
      const client = spaceAdminClient(remote.request);
      if (source === "directory") {
        let options: Candidate[];
        if (team) {
          if (session) await client.assertSession(session, signal);
          const membership = await client.read(space, signal);
          if (!sameShareTeam(membership.team, team) || !membership.members.some(({ userId, role }) => userId === identity.userId && role === "owner")) {
            if (!signal.aborted) invalidate?.();
            return;
          }
          const directory = await client.directory(team, signal);
          options = !group ? directory.members : team.grantsOnly ? directory.groups : includeTeamEntries(await client.groups(signal), directory.groups);
          const checked = await client.read(space, signal);
          if (!sameShareTeam(checked.team, team) || !checked.members.some(({ userId, role }) => userId === identity.userId && role === "owner")) {
            if (!signal.aborted) invalidate?.();
            return;
          }
        } else {
          options = await client.groups(signal);
        }
        if (!signal.aborted) setLoaded({ snapshot, choices: options });
      } else if (parsed.success) {
        const user = await client.lookup(space, parsed.data, signal);
        if (!signal.aborted) update({ ...draft, target: user });
      }
    } catch (error) {
      if (!signal.aborted) {
        if (source === "directory") setLoaded(undefined);
        const failure = spaceFailure(error, "mobileSpaces.membersReadFailed");
        setFailure(team && source === "directory" ? { ...failure, message: "mobileSharing.teamDirectoryUnavailable" } : failure);
        if (team && directoryRefused(error) && (source === "directory" || failure.message !== "mobileSpaces.noMatch")) {
          try {
            const { request } = await connection.pinAccount(identity);
            if (session) await spaceAdminClient(request).assertSession(session, signal);
            const checked = await spaceAdminClient(request).read(space, signal);
            if (
              !signal.aborted &&
              (!sameShareTeam(checked.team, team) || !checked.members.some(({ userId, role }) => userId === identity.userId && role === "owner"))
            ) {
              invalidate?.();
            }
          } catch (refusal) {
            if (!signal.aborted && directoryRefused(refusal)) invalidate?.();
          }
        }
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  function save(next: WorkspaceRole | null) {
    if (currentForm.current.disabled || currentForm.current.snapshot !== snapshot || currentForm.current.draft !== draft) return;
    if (locked || !target || next === expectedRole || (next === null && target.id === identity.userId && !group)) return;
    const id = target.id;
    const picker = adding && draft.pickerTeam ? { pickerTeam: draft.pickerTeam } : {};
    if (!group) void run({ kind: "member", space, grant: { id, expectedRole, role: next }, ...picker });
    else if (next !== "owner" && expectedRole !== "owner") void run({ kind: "group", space, grant: { id, expectedRole, role: next }, ...picker });
  }

  return (
    <>
      {useEmail && (
        <>
          <SettingsText kind="detail">{t("mobileSpaces.addHelp")}</SettingsText>
          <SettingsInput
            label={t("auth.email")}
            value={email}
            editable={!disabled && !busy}
            autoFocus={!useChoices}
            maxLength={254}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onChangeText={(text) => {
              setFailure(undefined);
              update({ ...grantDraft("member"), email: text });
            }}
            onSubmitEditing={() => void pick("email")}
          />
          {!target && <SettingsButton label={t("mobileSpaces.findPerson")} disabled={unavailable || !parsed.success} onPress={() => void pick("email")} />}
        </>
      )}
      {useChoices &&
        (!choices ? (
          failure && <SettingsButton label={t("mobileAuth.tryAgain")} disabled={unavailable} onPress={() => void pick("directory")} />
        ) : choices.length ? (
          <Choices
            label={t(group ? "workspace.groupsTitle" : "workspace.addPerson")}
            value={target?.id}
            choices={choices.map(({ id, name }) => ({ value: id, label: name }))}
            disabled={unavailable}
            onChange={(id) =>
              update({
                ...grantDraft(
                  kind,
                  choices.find((option) => option.id === id),
                ),
                pickerTeam: team,
              })
            }
          />
        ) : (
          <SettingsText kind="detail">{t(group ? "mobileSharing.noGroups" : "mobileSharing.noTeamMembers")}</SettingsText>
        ))}
      {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      {failure && <SettingsText kind="detail">{wait ? t("mobileSpaces.retrySeconds", { count: wait }) : t(failure.message)}</SettingsText>}
      {target && (!useChoices || (useEmail && !draft.pickerTeam)) && <SettingsText>{target.name}</SettingsText>}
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

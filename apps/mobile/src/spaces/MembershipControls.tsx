import { useEffect, useRef, useState } from "react";
import { emailSchema } from "../reuse/account";
import { GROUP_WORKSPACE_ROLES, WORKSPACE_ROLES, type WorkspaceRole } from "../reuse/spaces";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsText } from "../account/preferences/SettingsUI";
import { connection, type AccountIdentity } from "../connection";
import { ConnectionError } from "../connection/errors";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import { SecurityRow, useDestructiveConfirmation } from "../security/SecurityUI";
import type { SyncEngine } from "../sync";
import { isLastOwner, spaceAdminClient, type Candidate, type MembershipSnapshot, type SpaceChange } from "./admin";
import type { SpaceScope } from "./store";
import { spaceFailure, useAnnounce, useRetryWait, type SpaceFailure } from "./useSpaceAdmin";

type Props = {
  identity: AccountIdentity;
  scope: SpaceScope;
  engine: SyncEngine;
  online: boolean;
  canWrite: boolean;
  lookup: boolean;
  blocked: boolean;
  revision: number;
  run: (change: SpaceChange) => Promise<boolean>;
};

export function MembershipControls({ identity, scope, engine, online, canWrite, lookup, blocked, revision, run }: Props) {
  const { t, locale } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const [snapshot, setSnapshot] = useState<MembershipSnapshot>();
  const [live, setLive] = useState<number>();
  const [loadError, setLoadError] = useState<SpaceFailure>();
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<string>();
  const { space, role, generation, session } = scope;
  const owner = role === "owner";
  const self = snapshot?.members.find(({ userId }) => userId === identity.userId);
  const alone = isLastOwner(snapshot, self?.role ?? null);
  const disabled = blocked || live !== revision || !!loadError;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLive(undefined);
    setLoadError(undefined);
    const key = { space, role, generation, session };
    void (async () => {
      try {
        const saved = await engine.spaceAdmin.read(key);
        if (!signal.aborted) setSnapshot((previous) => saved ?? previous);
        if (!online || signal.aborted) return;
        const remote = await connection.pinAccount(identity);
        const membership = await spaceAdminClient(remote.request).read(space, signal);
        const next = { ...membership, readAt: Date.now() };
        const written = await engine.spaceAdmin.save(key, next, signal);
        if (!signal.aborted && written) {
          setSnapshot(next);
          setLive(revision);
        }
      } catch (error) {
        if (error instanceof ConnectionError && (error.details.status === 403 || error.details.status === 404 || error.details.status === 401)) {
          await engine.spaceAdmin.clearMembership(space).catch(() => undefined);
          if (!signal.aborted) setSnapshot(undefined);
        }
        if (!signal.aborted) setLoadError(spaceFailure(error, "mobileSpaces.membersReadFailed"));
      }
    })();
    return () => controller.abort();
  }, [engine, generation, identity, online, refresh, revision, role, session, space]);

  const leaveLabel = t("workspace.leave");
  const lossNotice = t("mobileSpaces.localWork");
  return (
    <SettingsGroup title={t("workspace.members")}>
      <SettingsText kind="detail">{t("workspace.membersHelp")}</SettingsText>
      {!online && snapshot && (
        <SettingsText kind="detail">
          {t("mobileSharing.asOf", {
            date: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale)).format(snapshot.readAt),
          })}
        </SettingsText>
      )}
      {loadError ? (
        <>
          <SettingsText kind="detail">{t(loadError.message)}</SettingsText>
          <SettingsButton label={t("mobileAuth.tryAgain")} disabled={!online} onPress={() => setRefresh((value) => value + 1)} />
        </>
      ) : (
        !snapshot && <SettingsText kind="detail">{t(online ? "common.loading" : "mobileSpaces.offline")}</SettingsText>
      )}
      {canWrite && owner && snapshot && <GrantPicker identity={identity} space={space} lookup={lookup} disabled={disabled} snapshot={snapshot} run={run} />}
      {!!snapshot?.groups.length && (
        <>
          <SettingsText kind="header">{t("workspace.groupsTitle")}</SettingsText>
          <SettingsText kind="detail">{t("workspace.groupsHelp")}</SettingsText>
        </>
      )}
      {snapshot?.groups.map((group) => {
        const { groupId, name, memberCount, role: expectedRole } = group;
        const label = t("workspace.groupRoleOf", { name });
        const key = "group:" + groupId;
        return (
          <SecurityRow key={key}>
            <SettingsText>{name}</SettingsText>
            <SettingsText kind="detail">{t("group.memberCount", { count: memberCount })}</SettingsText>
            <SettingsText kind="detail">{t(`role.workspace.${expectedRole}`)}</SettingsText>
            {canWrite && owner && (
              <>
                {editing === key ? (
                  <RoleChoices
                    group
                    label={label}
                    value={expectedRole}
                    disabled={disabled}
                    onChange={(role) => {
                      if (role === "owner") return;
                      setEditing(undefined);
                      void run({ kind: "group", space, grant: { id: groupId, expectedRole, role } });
                    }}
                  />
                ) : (
                  <SettingsButton label={label} disabled={disabled} onPress={() => setEditing(key)} />
                )}
                <SettingsButton
                  label={t("workspace.removeGroup")}
                  accessibilityLabel={`${t("workspace.removeGroup")} · ${name}`}
                  destructive
                  disabled={disabled}
                  onPress={() => void run({ kind: "group", space, grant: { id: groupId, expectedRole, role: null } })}
                />
              </>
            )}
          </SecurityRow>
        );
      })}
      {snapshot?.members.map((member) => {
        const { userId, name, email, role: expectedRole } = member;
        const label = t("workspace.roleOf", { name });
        const last = isLastOwner(snapshot, expectedRole);
        return (
          <SecurityRow key={userId}>
            <SettingsText>{userId === identity.userId ? `${name} (${t("common.youLower")})` : name}</SettingsText>
            <SettingsText kind="detail">{email}</SettingsText>
            <SettingsText kind="detail">{t(`role.workspace.${expectedRole}`)}</SettingsText>
            {canWrite && owner && (
              <>
                {last ? (
                  <SettingsText kind="detail">{t("error.lastOwner")}</SettingsText>
                ) : editing === userId ? (
                  <RoleChoices
                    label={label}
                    value={expectedRole}
                    disabled={disabled}
                    onChange={(role) => {
                      setEditing(undefined);
                      void run({ kind: "member", space, grant: { id: userId, expectedRole, role } });
                    }}
                  />
                ) : (
                  <SettingsButton label={label} disabled={disabled} onPress={() => setEditing(userId)} />
                )}
                {userId !== identity.userId && !last && (
                  <SettingsButton
                    label={t("workspace.removeMember")}
                    accessibilityLabel={`${t("workspace.removeMember")} · ${name}`}
                    destructive
                    disabled={disabled}
                    onPress={() => void run({ kind: "member", space, grant: { id: userId, expectedRole, role: null } })}
                  />
                )}
              </>
            )}
          </SecurityRow>
        );
      })}
      {canWrite && (
        <>
          <SettingsButton
            label={leaveLabel}
            destructive
            disabled={disabled || !self || alone}
            accessibilityHint={alone ? t("error.lastOwner") : snapshot && !self ? t("error.memberThroughGroup") : undefined}
            onPress={() => {
              if (!self || alone || disabled) return;
              confirm(
                leaveLabel,
                `${t("workspace.confirmLeave")}\n\n${lossNotice}`,
                () => void run({ kind: "member", space, grant: { id: self.userId, expectedRole: self.role, role: null } }),
              );
            }}
          />
          {snapshot && !self && <SettingsText kind="detail">{t("error.memberThroughGroup")}</SettingsText>}
        </>
      )}
    </SettingsGroup>
  );
}

function RoleChoices({
  group,
  label,
  value,
  disabled,
  onChange,
}: {
  group?: boolean;
  label: string;
  value: WorkspaceRole;
  disabled: boolean;
  onChange: (role: WorkspaceRole) => void;
}) {
  const { t } = useAccountPresentation();
  return (
    <Choices
      label={label}
      value={value}
      disabled={disabled}
      onChange={onChange}
      choices={(group ? GROUP_WORKSPACE_ROLES : WORKSPACE_ROLES).map((role) => ({ value: role, label: t(`role.workspace.${role}`) }))}
    />
  );
}

function GrantPicker({
  identity,
  space,
  lookup,
  disabled,
  snapshot,
  run,
}: {
  identity: AccountIdentity;
  space: string;
  lookup: boolean;
  disabled: boolean;
  snapshot: MembershipSnapshot;
  run: Props["run"];
}) {
  const { t } = useAccountPresentation();
  const [email, setEmail] = useState("");
  const [target, setTarget] = useState<Candidate & { kind: "member" | "group" }>();
  const [role, setRole] = useState<WorkspaceRole>("editor");
  const [groups, setGroups] = useState<Candidate[]>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SpaceFailure>();
  const request = useRef<AbortController | null>(null);
  const wait = useRetryWait(failure?.retryAt);
  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );
  useEffect(() => {
    if (disabled) request.current?.abort();
  }, [disabled]);
  const notice = failure && (wait ? t("mobileSpaces.retrySeconds", { count: wait }) : t(failure.message));
  useAnnounce(failure && t(failure.message));
  const parsed = emailSchema.safeParse(email);
  const unavailable = disabled || busy || wait > 0;
  const choices = groups?.filter((group) => !snapshot.groups.some(({ groupId }) => groupId === group.id));
  const existing =
    target?.kind === "member" ? snapshot.members.some(({ userId }) => userId === target.id) : snapshot.groups.some(({ groupId }) => groupId === target?.id);

  async function pick(kind: "member" | "group") {
    if (unavailable || request.current || (kind === "member" && (!lookup || !parsed.success))) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setFailure(undefined);
    setTarget(undefined);
    setGroups(undefined);
    try {
      const remote = await connection.pinAccount(identity);
      const client = spaceAdminClient(remote.request);
      if (kind === "group") {
        const options = await client.groups(signal);
        if (!signal.aborted) setGroups(options);
      } else if (parsed.success) {
        const user = await client.lookup(space, parsed.data, signal);
        if (!signal.aborted) setTarget({ ...user, kind });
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

  return (
    <SecurityRow>
      {lookup && (
        <>
          <SettingsInput
            label={t("auth.email")}
            value={email}
            editable={!disabled && !busy}
            maxLength={254}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onChangeText={(text) => {
              setEmail(text);
              setTarget(undefined);
            }}
            onSubmitEditing={() => void pick("member")}
          />
          <SettingsButton label={t("mobileSpaces.findPerson")} disabled={unavailable || !parsed.success} onPress={() => void pick("member")} />
        </>
      )}
      <SettingsButton label={t("mobileSpaces.chooseGroup")} disabled={unavailable} onPress={() => void pick("group")} />
      {!!choices?.length && (
        <Choices
          label={t("workspace.groupsTitle")}
          value={target?.kind === "group" ? target.id : undefined}
          choices={choices.map(({ id, name }) => ({ value: id, label: name }))}
          disabled={unavailable}
          onChange={(id) => {
            const choice = choices.find((group) => group.id === id);
            if (choice) setTarget({ ...choice, kind: "group" });
            if (role === "owner") setRole("editor");
          }}
        />
      )}
      {choices?.length === 0 && <SettingsText kind="detail">{t("mobileSharing.noGroups")}</SettingsText>}
      {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      {notice && <SettingsText kind="detail">{notice}</SettingsText>}
      {target && (
        <>
          <SettingsText>{target.name}</SettingsText>
          {existing ? (
            <SettingsText kind="detail">{t("guest.alreadyMember")}</SettingsText>
          ) : (
            <>
              <RoleChoices label={t("admin.role")} group={target.kind === "group"} value={role} disabled={unavailable} onChange={setRole} />
              <SettingsButton
                label={t("common.add")}
                disabled={unavailable}
                onPress={() => {
                  const change: SpaceChange | undefined =
                    target.kind === "member"
                      ? { kind: "member", space, grant: { id: target.id, expectedRole: null, role } }
                      : role !== "owner"
                        ? { kind: "group", space, grant: { id: target.id, expectedRole: null, role } }
                        : undefined;
                  if (change)
                    void run(change).then((saved) => {
                      if (saved) {
                        setTarget(undefined);
                        setEmail("");
                      }
                    });
                }}
              />
            </>
          )}
        </>
      )}
    </SecurityRow>
  );
}

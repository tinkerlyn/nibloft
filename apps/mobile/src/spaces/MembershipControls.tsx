import { useLayoutEffect, useRef, useState } from "react";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../account/preferences/SettingsUI";
import { accountKey, connection, type AccountIdentity } from "../connection";
import { ConnectionError } from "../connection/errors";
import { SettingsCell, SettingsRow, SettingsSection } from "../design/SettingsList";
import { collator, dateTimeFormat, intlLocale } from "../reuse/i18n";
import { useDestructiveConfirmation } from "../security/SecurityUI";
import type { SyncEngine } from "../sync";
import { refreshTeams } from "../teams/discovery";
import { isLastOwner, spaceAdminClient, type MembershipSnapshot, type SpaceChange } from "./admin";
import { GrantForm, grantDraft, type GrantDraft } from "./GrantForm";
import type { SpaceScope } from "./store";
import { spaceFailure, type SpaceFailure } from "./useSpaceAdmin";

type Props = {
  identity: AccountIdentity;
  scope: SpaceScope;
  engine: SyncEngine;
  online: boolean;
  canWrite: boolean;
  lookup: boolean;
  blocked: boolean;
  revision: number;
  draft?: GrantDraft;
  edit: (draft: GrantDraft) => void;
  cancel?: () => void;
  run: (change: SpaceChange) => Promise<boolean>;
};

export function MembershipControls({ identity, scope, engine, online, canWrite, lookup, blocked, revision, draft, edit, cancel, run }: Props) {
  const { t, locale, scheme } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const [snapshot, setSnapshot] = useState<MembershipSnapshot>();
  const [live, setLive] = useState<number>();
  const [loadError, setLoadError] = useState<SpaceFailure>();
  const [refresh, setRefresh] = useState(0);
  const restricted = useRef(false);
  const { space, role, generation, session } = scope;
  const owner = role === "owner";
  const self = snapshot?.members.find(({ userId }) => userId === identity.userId);
  const alone = isLastOwner(snapshot, self?.role ?? null);
  const disabled = !online || !canWrite || blocked || live !== revision || !!loadError;

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLive(undefined);
    setLoadError(undefined);
    const key = { space, role, generation, session };
    const invalidate = () => {
      controller.abort();
      setLive(undefined);
      setSnapshot(undefined);
      setRefresh((value) => value + 1);
    };
    void (async () => {
      try {
        const saved = await engine.spaceAdmin.read(key);
        if (!signal.aborted) setSnapshot((previous) => saved ?? previous);
        if (!online || signal.aborted) return;
        const remote = await connection.pinAccount(identity);
        if (signal.aborted) return;
        const client = spaceAdminClient(remote.request);
        const membership = await client.read(space, signal);
        if (membership.team) await client.assertSession(session, signal);
        if (signal.aborted) return;
        if (membership.team?.grantsOnly) restricted.current = true;
        if (restricted.current && !membership.team) {
          setSnapshot(undefined);
          setLoadError({ message: "mobileSharing.teamDirectoryUnavailable" });
          void refreshTeams(identity, true);
          return;
        }
        const next = { ...membership, readAt: Date.now() };
        const written = await engine.spaceAdmin.save(key, next, signal);
        if (!signal.aborted && !written) setLoadError({ message: "mobileSpaces.membersReadFailed" });
        if (!signal.aborted && written) {
          setSnapshot(next);
          setLive(revision);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ConnectionError && (error.details.status === 403 || error.details.status === 404 || error.details.status === 401)) {
          await engine.spaceAdmin.clearMembership(space).catch(() => undefined);
          if (!signal.aborted) setSnapshot(undefined);
        }
        if (!signal.aborted) setLoadError(spaceFailure(error, "mobileSpaces.membersReadFailed"));
      }
    })();
    const unsubscribe = connection.subscribeAuthorization((account) => {
      if (accountKey(account) !== accountKey(identity)) return;
      invalidate();
    });
    const stop = engine.spaceAdmin.watchMembership(key, () => {
      if (signal.aborted) return;
      invalidate();
      if (restricted.current) void refreshTeams(identity, true);
    });
    return () => {
      controller.abort();
      unsubscribe();
      stop();
    };
  }, [engine, generation, identity, online, refresh, revision, role, session, space]);

  // Only a direct owner can change grants. The catalog role can be inherited or stale.
  const manage = canWrite && owner && self?.role === "owner";
  const compare = collator({ sensitivity: "base" }, intlLocale(locale)).compare;
  const members = snapshot?.members
    .slice()
    .sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner") || compare(a.name, b.name) || compare(a.email, b.email));
  const last = isLastOwner(snapshot, "owner");
  const leaveLabel = t("workspace.leave");
  const editor = draft && snapshot && manage && (
    <SettingsCell key={draft.kind + ":editor"}>
      <GrantForm
        key={draft.kind}
        identity={identity}
        space={space}
        session={session}
        lookup={lookup}
        snapshot={snapshot}
        draft={draft}
        disabled={disabled || (draft.kind === "member" && !draft.expectedRole && !lookup && !snapshot.team)}
        update={edit}
        cancel={cancel}
        run={run}
        invalidate={() => {
          setLive(undefined);
          setSnapshot(undefined);
          setRefresh((value) => value + 1);
          void refreshTeams(identity, true);
        }}
      />
    </SettingsCell>
  );
  return (
    <>
      <SettingsSection scheme={scheme} header={t("mobileSpaces.direct")} footer={t("mobileSpaces.roles")}>
        {snapshot && (!online || live !== revision || loadError) && (
          <SettingsCell>
            <SettingsText kind="detail">
              {t("mobileSharing.asOf", {
                date: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale)).format(snapshot.readAt),
              })}
            </SettingsText>
          </SettingsCell>
        )}
        {loadError ? (
          <SettingsCell>
            <SettingsText kind="detail">{t(loadError.message)}</SettingsText>
            <SettingsButton label={t("mobileAuth.tryAgain")} disabled={!online} onPress={() => setRefresh((value) => value + 1)} />
          </SettingsCell>
        ) : (
          !snapshot && (
            <SettingsCell>
              <SettingsText kind="detail">{t(online ? "common.loading" : "mobileSpaces.offline")}</SettingsText>
            </SettingsCell>
          )
        )}
        {cancel && draft && owner && canWrite && !manage && (
          <SettingsCell>
            <SettingsButton label={t("common.cancel")} onPress={cancel} />
          </SettingsCell>
        )}
        {manage &&
          !(draft?.kind === "member" && !draft.expectedRole) &&
          (lookup || snapshot?.team ? (
            <SettingsRow
              scheme={scheme}
              label={t("workspace.addPerson")}
              symbol="person.badge.plus"
              tinted
              chevron={false}
              disabled={disabled || !!draft}
              onPress={() => edit(grantDraft("member"))}
            />
          ) : (
            <SettingsCell>
              <SettingsText kind="detail">{t("mobileSpaces.lookupUnavailable")}</SettingsText>
            </SettingsCell>
          ))}
        {draft?.kind === "member" && !draft.expectedRole && editor}
        {members?.map(({ userId, name, email, role }) => {
          const label = userId === identity.userId ? `${name} (${t("common.you")})` : name;
          const protectedOwner = last && role === "owner";
          return draft?.kind === "member" && draft.expectedRole && draft.target?.id === userId && editor ? (
            editor
          ) : (
            <SettingsRow
              key={userId}
              scheme={scheme}
              label={label}
              detail={protectedOwner && manage ? email + "\n" + t("error.lastOwner") : email}
              value={t(`role.workspace.${role}`)}
              accessibilityLabel={`${label}, ${email}, ${t(`role.workspace.${role}`)}`}
              onPress={
                manage && !protectedOwner && !disabled && !draft ? () => edit({ ...grantDraft("member", { id: userId, name }, role), email }) : undefined
              }
            />
          );
        })}
        {draft?.kind === "member" && draft.expectedRole && !members?.some((member) => member.userId === draft.target?.id) && editor}
        {snapshot && !self && (
          <SettingsCell>
            <SettingsText kind="detail">{t("error.memberThroughGroup")}</SettingsText>
          </SettingsCell>
        )}
      </SettingsSection>
      {snapshot && (
        <SettingsSection scheme={scheme} header={t("workspace.groupsTitle")} footer={t("mobileSpaces.inherited")}>
          {manage && !(draft?.kind === "group" && !draft.expectedRole) && (
            <SettingsRow
              scheme={scheme}
              label={t("mobileSpaces.addGroup")}
              symbol="person.2.badge.plus"
              tinted
              chevron={false}
              disabled={disabled || !!draft}
              onPress={() => edit(grantDraft("group"))}
            />
          )}
          {draft?.kind === "group" && !draft.expectedRole && editor}
          {snapshot.groups.map(({ groupId, name, memberCount, role }) =>
            draft?.kind === "group" && draft.expectedRole && draft.target?.id === groupId && editor ? (
              editor
            ) : (
              <SettingsRow
                key={groupId}
                scheme={scheme}
                label={name}
                detail={t("group.memberCount", { count: memberCount })}
                value={t(`role.workspace.${role}`)}
                accessibilityLabel={`${name}, ${t("group.memberCount", { count: memberCount })}, ${t(`role.workspace.${role}`)}`}
                onPress={manage && !disabled && !draft ? () => edit(grantDraft("group", { id: groupId, name }, role)) : undefined}
              />
            ),
          )}
          {draft?.kind === "group" && draft.expectedRole && !snapshot.groups.some((group) => group.groupId === draft.target?.id) && editor}
          {!snapshot.groups.length && !manage && (
            <SettingsCell>
              <SettingsText kind="detail">{t("mobileSpaces.noGroups")}</SettingsText>
            </SettingsCell>
          )}
        </SettingsSection>
      )}
      {canWrite && self && (
        <SettingsSection scheme={scheme}>
          <SettingsRow
            scheme={scheme}
            label={leaveLabel}
            destructive
            chevron={false}
            disabled={disabled || !!draft || alone}
            accessibilityHint={alone ? t("error.lastOwner") : undefined}
            onPress={() => {
              if (alone || disabled || draft) return;
              confirm(
                leaveLabel,
                [t("workspace.confirmLeave"), t("mobileSpaces.inherited"), t("mobileSpaces.localWork")].join("\n\n"),
                () => void run({ kind: "member", space, grant: { id: self.userId, expectedRole: self.role, role: null } }),
              );
            }}
          />
        </SettingsSection>
      )}
    </>
  );
}

import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { AccessibilityInfo, Pressable, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import { accountKey, connection, type AccountConnection, type ServerProfile } from "../connection";
import { onConnectionPathChanged } from "../connection/runtime";
import { NativeShellSymbol } from "../../modules/shell";
import { SettingsList, SettingsRow, SettingsSection } from "../design/SettingsList";
import { Sheet } from "../design/Sheet";
import { colors, hitTarget, space as spacing } from "../design/tokens";
import { FeatureSettings } from "../features/FeatureSettings";
import type { NavigationGuard } from "../notifications/navigation";
import { dateTimeFormat, intlLocale, type MessageKey } from "../reuse/i18n";
import { useDestructiveConfirmation } from "../security/SecurityUI";
import type { SyncEngine } from "../sync";
import type { SpaceCatalog, SpaceFrame } from "../sync/types";
import { createSpaceOrder, prepareSpaceMove, spaceOrderBlock, SpaceOrderBlocked, supportsSpaceList, type OrderContext, type OrderResult } from "./order";
import { catalogDate, guestView, moveDisabledReason, spaceManagement } from "./presentation";
import { useSpaceCatalog } from "./useSpaceCatalog";
import { spaceAdminCapabilities, type SpaceChange } from "./admin";
import { MembershipControls } from "./MembershipControls";
import type { GrantDraft } from "./GrantForm";
import { useSpaceTransition } from "./useSpaceTransition";
import { identityDraft, identityInput, SpaceIdentityForm, type IdentityDraft } from "./SpaceIdentityForm";
import { IconPickerAnchor } from "../icons/IconPicker";
import { customIconId } from "../reuse/icons";
import { useAnnounce, useRetryWait, useSpaceAdmin } from "./useSpaceAdmin";
import { YourStorage } from "../policy/YourStorage";
import { canCreateInTeam, teamLabel } from "../teams/client";
import { refreshTeams, useTeamDiscovery } from "../teams/discovery";
import { teamText } from "../teams/messages";

type Draft = IdentityDraft | GrantDraft;

function changed(draft: Draft | undefined) {
  if (!draft) return false;
  if ("originalName" in draft) return draft.name !== draft.originalName || draft.icon !== draft.originalIcon;
  return draft.expectedRole === null ? !!draft.email || !!draft.target : draft.role !== draft.expectedRole;
}

const orderMessage = {
  guest: "error.guestNoSpace",
  unavailable: "mobileSpaces.orderUnavailable",
  offline: "mobileSpaces.offline",
  changed: "mobileSpaces.changed",
  limit: "mobileSpaces.orderLimit",
  boundary: "mobileSpaces.changed",
  saved: "common.saved",
  savedPendingRefresh: "mobileSpaces.savedPendingRefresh",
  clockSkew: "mobileAccount.checkClock",
  refused: "mobileSpaces.refused",
  readFailed: "mobileSpaces.readFailed",
  notObserved: "mobileSpaces.orderNotObserved",
  uncertain: "mobileSpaces.orderUncertain",
} satisfies Record<OrderResult["notice"], MessageKey>;

const moveMessage = {
  ...orderMessage,
  busy: "common.loading",
  pending: "mobileSpaces.checkOrder",
  edge: "mobileSpaces.orderEdge",
} as const;

function pendingAction(change: SpaceChange, accountId: string): MessageKey {
  switch (change.kind) {
    case "create":
      return "common.create";
    case "identity":
      return change.name === undefined ? "link.chooseIcon" : "common.rename";
    case "delete":
      return "workspace.delete";
    case "member":
      return change.grant.role === null
        ? change.grant.id === accountId
          ? "workspace.leave"
          : "workspace.removeMember"
        : change.grant.expectedRole === null
          ? "workspace.addPerson"
          : "mobileSpaces.changeMemberRole";
    case "group":
      return change.grant.role === null
        ? "workspace.removeGroup"
        : change.grant.expectedRole === null
          ? "mobileSpaces.addGroup"
          : "mobileSpaces.changeGroupRole";
  }
}

type Props = {
  account: AccountConnection;
  server?: ServerProfile;
  /** The footer opens creation directly. Only a space menu passes an ID. */
  initialSpace?: string;
  transitionRef?: Ref<NavigationGuard>;
  engine?: SyncEngine;
  guest?: boolean;
  close: () => void;
};

export function SpaceSettingsSheet(props: Props) {
  const key = accountKey(props.account.identity);
  const { catalog, revision } = useSpaceCatalog(props.engine, supportsSpaceList(props.server?.descriptor.operations), key);
  return <AccountSpaceSettingsSheet key={JSON.stringify([key, revision])} {...props} catalog={catalog} />;
}

function AccountSpaceSettingsSheet({
  account,
  server,
  initialSpace,
  engine,
  guest: guestRole,
  close,
  transitionRef,
  catalog,
}: Props & { catalog?: SpaceCatalog }) {
  const { t, locale, scheme } = useAccountPresentation();
  const teamMessage = teamText(locale);
  const confirm = useDestructiveConfirmation();
  const key = accountKey(account.identity);
  const operations = server?.descriptor.operations;
  const [selected, setSelected] = useState(initialSpace);
  const [draft, setDraft] = useState<Draft | undefined>(initialSpace ? undefined : identityDraft("create"));
  const [destination, setDestination] = useState<string>("personal");
  const [choosingIcon, setChoosingIcon] = useState(false);
  const [path, setPath] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<OrderResult>();
  const [loadError, setLoadError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const canList = supportsSpaceList(operations);
  const accountReady = !account.recoveryPending && !account.deletionIntent;
  const online = path && accountReady && account.state === "online";
  // Only non-guests have spaces of their own. A complete device catalog is also
  // available after a cold launch offline, when the profile endpoint is unreachable.
  const guest = guestView(guestRole, catalog);
  const admin = spaceAdminCapabilities(operations);
  const write = useSpaceAdmin(account, engine, online, guest, catalog, () => void refreshTeams(account.identity, true));
  const teamDiscovery = useTeamDiscovery(account.identity, accountReady && !guest && !selected && admin.spaces && canList, online, catalog?.session);
  const teamWait = useRetryWait(teamDiscovery.retryAt);
  const teams = teamDiscovery.teams ?? [];
  const creatableTeams = teams.filter(canCreateInTeam);
  const teamDestination = creatableTeams.find(({ id }) => destination === "team:" + id);
  const validDestination = destination === "personal" || (teamDiscovery.status === "ready" && !!teamDestination);
  const locked = write.locked(selected);
  const dirty = !locked && (changed(draft) || (!!draft && write.busy));
  const { scrollRef, transition } = useSpaceTransition(dirty, write.beginDecision, transitionRef);
  const blocked = !online || write.blocked(selected) || busy || !catalog || !!catalog.reset;
  const roleAfterConflict = write.failure?.role;
  const writeNotice = write.failure
    ? roleAfterConflict !== undefined
      ? t("mobileSpaces.roleConflict", { role: roleAfterConflict === null ? t("mobileSpaces.noGrant") : t(`role.workspace.${roleAfterConflict}`) })
      : t(write.failure.message)
    : write.result &&
      t(write.result.accessLost ? "mobileSpaces.createdAccessLost" : write.result.refreshed ? "common.saved" : "mobileSpaces.changeSavedRefresh");
  useAnnounce(writeNotice);
  useEffect(() => {
    if (write.created) {
      setSelected(write.created);
      setDraft(undefined);
      if (!write.result?.refreshed) setRefresh((value) => value + 1);
    }
  }, [write.created, write.result?.refreshed]);
  const current = useRef<OrderContext>({ account: key, online, guest, operations });
  const lifetime = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    current.current = { account: key, online, guest, operations };
  }, [key, online, guest, operations]);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, [key, engine]);
  useEffect(() => {
    const listener = onConnectionPathChanged(setPath);
    return () => listener.remove();
  }, []);
  const identity = account.identity;
  useEffect(() => {
    if (!engine || !canList || !online) return;
    let active = true;
    void engine.refreshSpaceCatalog().then(
      () => {
        if (active) setLoadError(false);
      },
      () => {
        if (active) setLoadError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [canList, engine, online, refresh]);

  const notice = result && t(orderMessage[result.notice]);
  useEffect(() => {
    if (notice) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  function context(): OrderContext {
    const local = current.current;
    const live = connection.getSnapshot();
    const connected = live.accounts.find((entry) => accountKey(entry.identity) === key);
    const discovered = live.profiles.find(({ profile }) => profile.issuer === identity.issuer && profile.instanceId === identity.instanceId);
    return { ...local, online: local.online && connected?.state === "online", operations: discovered?.profile.descriptor.operations };
  }

  function run(work: (operation: ReturnType<typeof createSpaceOrder>, signal: AbortSignal) => Promise<OrderResult>) {
    const signal = lifetime.current?.signal;
    if (!engine || !signal || signal.aborted || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setResult(undefined);
    const operation = createSpaceOrder({ context, read: engine.readSpaceCatalog, refresh: engine.refreshSpaceCatalog, send: engine.sendSpaceOrder });
    void work(operation, signal).then(settle, () => settle({ notice: "readFailed" }));
    function settle(next: OrderResult) {
      inFlight.current = false;
      if (signal?.aborted) return;
      setBusy(false);
      setResult(next);
    }
  }

  function move(id: string, offset: -1 | 1) {
    if (result?.check) return;
    try {
      const intent = prepareSpaceMove(context(), catalog, id, offset);
      run((operation, signal) => operation.run(intent, signal));
    } catch (error) {
      setResult({ notice: error instanceof SpaceOrderBlocked ? error.reason : "readFailed" });
    }
  }

  const orderBlock = spaceOrderBlock({ account: key, guest, online, operations }, catalog);
  const spaces = catalog?.spaces ?? [];
  const selectedSpace = spaces.find(({ id }) => id === selected);
  const management = selectedSpace && spaceManagement(selectedSpace);
  const readAt = catalogDate(catalog);
  const creating = !selected;
  const grant = draft && "expectedRole" in draft ? draft : undefined;
  const form = draft && "originalName" in draft ? draft : undefined;
  const input = form && identityInput(form);
  const canEdit = accountReady && admin.spaces && canList && !guest && (creating || management?.rename);
  const canSave = !!canEdit && !blocked && !!input?.valid && (!creating || validDestination);
  const editing = !!draft && !creating;
  const cancel = locked ? undefined : () => transition(() => setDraft(undefined));

  function select(id?: string) {
    setSelected(id);
    setDraft(id ? undefined : identityDraft("create"));
    setDestination("personal");
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }

  async function save(change: SpaceChange, retryKey?: string) {
    const saved = await write.run(retryKey ? undefined : change, retryKey);
    if (!saved) return false;
    if (change.kind === "delete" || (change.kind === "member" && change.grant.id === identity.userId && change.grant.role === null)) {
      if (change.space === selected) select(spaces.find(({ id }) => id !== selected)?.id);
    } else if (change.kind !== "create" && change.space === selected) {
      setDraft(undefined);
    } else if (change.kind === "create" && creating) {
      setDraft(identityDraft("create"));
    }
    return true;
  }

  function submit() {
    if (!canSave || !form || !input) return;
    if (form.kind === "create") {
      if (destination === "personal") void save({ kind: "create", name: input.name, icon: input.icon });
      else if (teamDestination) void save({ kind: "create", name: input.name, icon: null, teamId: teamDestination.id });
    } else if (selected) void save({ kind: "identity", space: selected, ...(form.kind === "rename" ? { name: input.name } : { icon: input.icon }) });
  }

  const identityForm = form && (
    <SpaceIdentityForm
      key={form.kind}
      account={key}
      draft={form}
      update={setDraft}
      disabled={blocked}
      submit={submit}
      cancel={cancel}
      nameOnly={creating && destination !== "personal"}
    />
  );

  const orderControls = (frame: SpaceFrame, index: number) => (
    <View style={styles.actions}>
      {([-1, 1] as const).map((offset) => {
        const label = t(offset === -1 ? "mobileSidebar.moveEarlier" : "mobileSidebar.moveLater");
        const reason = moveDisabledReason(orderBlock, !!result?.check, busy || write.busy || editing, index + offset, spaces.length);
        return (
          <SettingsButton
            key={offset}
            label={label}
            accessibilityLabel={t("mobileSpaces.move", { action: label, name: frame.name })}
            accessibilityHint={reason ? t(moveMessage[reason]) : undefined}
            disabled={!!reason}
            onPress={() => move(frame.id, offset)}
          />
        );
      })}
    </View>
  );

  return (
    <Sheet
      scheme={scheme}
      title={t(creating ? "workspace.new" : "workspace.settings")}
      grouped
      dirty={dirty}
      leading={creating && !locked ? "cancel" : "close"}
      cancelLabel={t(creating && !locked ? "common.cancel" : "common.close")}
      onCancel={() => transition(close)}
      primary={creating && canEdit ? { label: t("common.create"), enabled: canSave, onPress: submit } : undefined}
      scrollRef={scrollRef}
    >
      <SettingsList>
        {accountReady && !guest && !creating && spaces.length > 0 && (
          <SettingsGroup>
            <View style={styles.identity}>
              {selectedSpace && (
                <IconPickerAnchor
                  open={choosingIcon && !!canEdit && !blocked && !editing}
                  account={key}
                  icon={selectedSpace.icon}
                  onPick={(icon) => {
                    setChoosingIcon(false);
                    if (selected && icon !== selectedSpace.icon) void save({ kind: "identity", space: selected, icon });
                  }}
                  onClose={() => setChoosingIcon(false)}
                >
                  <Pressable
                    accessibilityRole={canEdit ? "button" : "image"}
                    accessibilityLabel={t(canEdit ? "link.chooseIcon" : "library.space")}
                    accessibilityValue={
                      selectedSpace.icon ? { text: customIconId(selectedSpace.icon) ? t("mobileSpaces.customIcon") : selectedSpace.icon } : undefined
                    }
                    disabled={!canEdit || blocked || editing}
                    style={styles.symbolButton}
                    onPress={() => setChoosingIcon(true)}
                  >
                    {selectedSpace.icon && !customIconId(selectedSpace.icon) ? (
                      <SettingsText kind="header">{selectedSpace.icon}</SettingsText>
                    ) : (
                      <NativeShellSymbol name={selectedSpace.icon ? "photo" : "square.stack"} color={colors.tint[scheme]} style={styles.symbol} />
                    )}
                  </Pressable>
                </IconPickerAnchor>
              )}
              <View style={styles.name}>
                <Choices
                  label={t("library.space")}
                  hideLabel
                  disabled={write.busy || busy}
                  value={selected}
                  choices={spaces.map(({ id, name }) => ({ value: id, label: name }))}
                  onChange={(id) =>
                    transition(() => {
                      write.discard();
                      select(id);
                    })
                  }
                />
                {selectedSpace && <SettingsText kind="detail">{t(`role.workspace.${selectedSpace.role}`)}</SettingsText>}
              </View>
              {selectedSpace && canEdit && (
                <Pressable
                  style={styles.symbolButton}
                  accessibilityRole="button"
                  accessibilityLabel={t("common.rename")}
                  disabled={blocked || editing}
                  onPress={() => setDraft(identityDraft("rename", selectedSpace.name, selectedSpace.icon))}
                >
                  <NativeShellSymbol name="pencil" color={(blocked || editing ? colors.labelTertiary : colors.tint)[scheme]} style={styles.symbol} />
                </Pressable>
              )}
            </View>
            {canEdit && identityForm}
          </SettingsGroup>
        )}
        {(!online || loadError) && typeof readAt === "number" && (
          <SettingsText kind="detail">
            {t("mobileSharing.asOf", { date: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale)).format(readAt) })}
          </SettingsText>
        )}
        {(!online || loadError) && readAt === "unknown" && <SettingsText kind="detail">{t("mobileSpaces.unknownDate")}</SettingsText>}
        {!online && <SettingsText kind="detail">{t("mobileSpaces.offline")}</SettingsText>}
        {loadError && online && (
          <View style={styles.actions}>
            <SettingsText kind="detail">{t("mobileSpaces.readFailed")}</SettingsText>
            <SettingsButton label={t("mobileAuth.tryAgain")} onPress={() => setRefresh((value) => value + 1)} />
          </View>
        )}
        {notice && <SettingsText>{notice}</SettingsText>}
        {cancel && editing && ((form && !canEdit) || (grant && (!admin.readMembers || !admin.writeMembers || !management?.rename))) && (
          <SettingsButton label={t("common.cancel")} onPress={cancel} />
        )}
        {writeNotice && <SettingsText>{writeNotice}</SettingsText>}
        {write.failure?.settled && <SettingsButton label={t("common.close")} onPress={write.discard} />}
        {write.wait > 0 && <SettingsText kind="detail">{t("mobileSpaces.retrySeconds", { count: write.wait })}</SettingsText>}
        {accountReady &&
          !guest &&
          write.pending?.map(({ key, change, spaceName }) => {
            const frame = "space" in change && spaces.find(({ id }) => id === change.space);
            const spaceLabel =
              change.kind === "create"
                ? change.teamId === undefined
                  ? change.name
                  : teamMessage("teamAttempt", { name: change.name })
                : frame
                  ? frame.name
                  : (spaceName ?? change.space);
            const action = t("mobileSpaces.pendingAction", { action: t(pendingAction(change, identity.userId)), name: spaceLabel });
            return (
              <SettingsGroup key={key} title={t("mobileSpaces.unconfirmed")}>
                <SettingsText>{action}</SettingsText>
                <SettingsText kind="detail">{t("mobileSpaces.unconfirmedHelp")}</SettingsText>
                <SettingsButton
                  label={t("mobileAuth.tryAgain")}
                  accessibilityLabel={t("mobileSpaces.pendingAction", { action: t("mobileAuth.tryAgain"), name: action })}
                  disabled={!online || busy || write.busy || write.wait > 0 || (dirty && (change.kind === "create" ? !creating : change.space !== selected))}
                  onPress={() => void save(change, key)}
                />
              </SettingsGroup>
            );
          })}
        {(busy || write.busy) && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
        {result?.check && online && (
          <SettingsButton
            label={t("mobileSpaces.checkOrder")}
            onPress={() => {
              const pending = result.check;
              if (pending) run((operation, signal) => operation.reconcile(pending, signal));
            }}
          />
        )}
        {guest ? (
          <SettingsGroup title={t("mobileSpaces.guest")}>
            <SettingsText>{t("mobileSpaces.guestHelp")}</SettingsText>
          </SettingsGroup>
        ) : !canList || !accountReady ? (
          <SettingsText kind="detail">{t("mobileSpaces.managementUnavailable")}</SettingsText>
        ) : creating ? (
          canEdit ? (
            <SettingsGroup footer={t("workspace.newHelp")}>
              {(creatableTeams.length > 0 || destination !== "personal") && (
                <Choices
                  label={teamMessage("destination")}
                  value={destination}
                  choices={[
                    { value: "personal", label: teamMessage("personal") },
                    ...creatableTeams.map((team) => ({ value: "team:" + team.id, label: teamMessage("teamChoice", { name: teamLabel(team, teams) }) })),
                  ]}
                  disabled={blocked}
                  onChange={setDestination}
                />
              )}
              {(!validDestination || teamDiscovery.status === "failed") && <SettingsText kind="detail">{teamMessage("unavailable")}</SettingsText>}
              {teamDiscovery.status === "failed" && (
                <SettingsButton label={teamMessage("refreshTeams")} disabled={!online || teamWait > 0} onPress={() => void refreshTeams(identity)} />
              )}
              {identityForm}
            </SettingsGroup>
          ) : (
            <SettingsText kind="detail">{t("mobileSpaces.managementUnavailable")}</SettingsText>
          )
        ) : selectedSpace && management && catalog ? (
          <>
            {!management.rename && <SettingsText kind="detail">{t("mobileSpaces.ownerOnly")}</SettingsText>}
            {((management.rename && !admin.spaces) || (admin.readMembers && !admin.writeMembers)) && (
              <SettingsText kind="detail">{t("mobileSpaces.managementUnavailable")}</SettingsText>
            )}
            {spaces.length > 1 && (
              <SettingsGroup title={t("account.sidebar")} footer={orderBlock && orderBlock !== "offline" ? t(orderMessage[orderBlock]) : undefined}>
                {orderControls(selectedSpace, spaces.indexOf(selectedSpace))}
              </SettingsGroup>
            )}
            <YourStorage identity={identity} workspaceId={selectedSpace.id} />
            {admin.readMembers && engine && (!catalog.reset || catalog.reset === "access_changed") ? (
              <MembershipControls
                key={JSON.stringify([selectedSpace.id, selectedSpace.role, catalog.session, catalog.generation, catalog.reset])}
                identity={identity}
                scope={{ space: selectedSpace.id, role: selectedSpace.role, session: catalog.session, generation: catalog.generation }}
                engine={engine}
                online={online}
                canWrite={admin.writeMembers}
                lookup={admin.lookup}
                blocked={blocked || !!form}
                revision={write.revision}
                draft={grant}
                edit={setDraft}
                cancel={cancel}
                run={save}
              />
            ) : (
              <SettingsText kind="detail">{t("mobileSpaces.membersUnavailable")}</SettingsText>
            )}
            {management.rename && admin.features && engine && (
              <FeatureSettings key={selectedSpace.id} identity={identity} spaceId={selectedSpace.id} engine={engine} online={online} />
            )}
            {management.delete && admin.spaces && (
              <SettingsSection scheme={scheme} footer={t("mobileSpaces.deleteHelp")}>
                <SettingsRow
                  scheme={scheme}
                  label={t("workspace.delete")}
                  symbol="trash"
                  destructive
                  chevron={false}
                  disabled={blocked || editing}
                  onPress={() =>
                    confirm(
                      t("workspace.delete"),
                      [t("workspace.confirmDelete", { name: selectedSpace.name }), t("mobileSpaces.deleteHelp"), t("mobileSpaces.localWork")].join("\n\n"),
                      () => void save({ kind: "delete", space: selectedSpace.id }),
                    )
                  }
                />
              </SettingsSection>
            )}
          </>
        ) : (
          <>
            {selected === write.created ? (
              <SettingsButton label={t("mobileAuth.tryAgain")} disabled={!online} onPress={() => setRefresh((value) => value + 1)} />
            ) : (
              <SettingsText>{t(catalog ? "workspace.notFound" : online && !loadError ? "common.loading" : "mobileSpaces.noList")}</SettingsText>
            )}
            {catalog && !spaces.length && admin.spaces && <SettingsButton label={t("workspace.new")} onPress={() => transition(() => select())} />}
          </>
        )}
      </SettingsList>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing[2] },
  identity: { flexDirection: "row", alignItems: "center", gap: spacing[3] },
  symbolButton: { width: hitTarget.min, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center" },
  symbol: { width: 23, height: 23 },
  name: { flex: 1 },
});

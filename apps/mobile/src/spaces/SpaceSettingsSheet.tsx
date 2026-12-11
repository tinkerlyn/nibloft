import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, Linking, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import { accountKey, connection, type AccountConnection, type ServerProfile } from "../connection";
import { onConnectionPathChanged } from "../connection/runtime";
import { space as spacing } from "../design/tokens";
import { dateTimeFormat, intlLocale, type MessageKey } from "../reuse/i18n";
import { SecurityRow, SecuritySheet, useDestructiveConfirmation } from "../security/SecurityUI";
import type { SyncEngine } from "../sync";
import { openAccountSync } from "../sync/native";
import type { SpaceFrame } from "../sync/types";
import { createSpaceOrder, prepareSpaceMove, spaceOrderBlock, SpaceOrderBlocked, supportsSpaceList, type OrderContext, type OrderResult } from "./order";
import { catalogDate, guestView, moveDisabledReason, spaceManagement } from "./presentation";
import { useSpaceCatalog } from "./useSpaceCatalog";
import { spaceAdminCapabilities, type SpaceChange } from "./admin";
import { MembershipControls } from "./MembershipControls";
import { SpaceIdentityForm } from "./SpaceIdentityForm";
import { useAnnounce, useSpaceAdmin } from "./useSpaceAdmin";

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
          ? "mobileSpaces.chooseGroup"
          : "mobileSpaces.changeGroupRole";
  }
}

type Props = {
  account: AccountConnection;
  server?: ServerProfile;
  initialSpace?: string;
  engine?: SyncEngine;
  guest?: boolean;
  instanceAdmin?: boolean;
  close: () => void;
};

export function SpaceSettingsSheet(props: Props) {
  return <AccountSpaceSettingsSheet key={accountKey(props.account.identity)} {...props} />;
}

function AccountSpaceSettingsSheet({ account, server, initialSpace, engine: shellEngine, guest: guestRole, instanceAdmin, close }: Props) {
  const { t, locale } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const key = accountKey(account.identity);
  const operations = server?.descriptor.operations;
  const [openedEngine, setOpenedEngine] = useState<{ account: string; engine: SyncEngine }>();
  const engine = shellEngine ?? (openedEngine?.account === key ? openedEngine.engine : undefined);
  const [selected, setSelected] = useState(initialSpace);
  const [form, setForm] = useState<"rename" | "icon">();
  const [path, setPath] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<OrderResult>();
  const [loadError, setLoadError] = useState(false);
  const [linkError, setLinkError] = useState(false);
  const canList = supportsSpaceList(operations);
  const online = path && account.state === "online";
  const catalog = useSpaceCatalog(engine, canList, key);
  // Only non-guests have a personal space. A complete device catalog is also
  // available after a cold launch offline, when the profile endpoint is unreachable.
  const guest = guestView(guestRole, catalog);
  const admin = spaceAdminCapabilities(operations);
  const write = useSpaceAdmin(account, engine, online, guest);
  const blocked = write.blocked(selected) || busy;
  const roleAfterConflict = write.failure?.role;
  const writeNotice = write.failure
    ? roleAfterConflict !== undefined
      ? t("mobileSpaces.roleConflict", { role: roleAfterConflict === null ? t("mobileSpaces.noGrant") : t(`role.workspace.${roleAfterConflict}`) })
      : t(write.failure.message)
    : write.result &&
      t(write.result.accessLost ? "mobileSpaces.createdAccessLost" : write.result.refreshed ? "common.saved" : "mobileSpaces.changeSavedRefresh");
  useAnnounce(writeNotice);
  useEffect(() => {
    if (write.result?.created && write.result.refreshed) setSelected(write.result.created);
  }, [write.result]);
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
    if (shellEngine || !canList) return;
    let active = true;
    void openAccountSync(identity).then(
      (opened) => {
        if (active) setOpenedEngine({ account: key, engine: opened });
      },
      () => {
        if (active) setLoadError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [canList, identity, key, shellEngine]);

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
  }, [canList, engine, online]);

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

  function openBrowser(path: string) {
    setLinkError(false);
    void Linking.openURL(account.identity.issuer + path).catch(() => setLinkError(true));
  }

  const orderBlock = spaceOrderBlock({ account: key, guest, online, operations }, catalog);
  const spaces = catalog?.spaces ?? [];
  const selectedSpace = spaces.find(({ id }) => id === selected);
  const management = selectedSpace && spaceManagement(selectedSpace);
  const readAt = catalogDate(catalog);
  const managementReason = t("mobileSpaces.managementUnavailable");
  const name = (frame: SpaceFrame) => (frame.kind === "personal" ? t("workspace.personal") : frame.name);
  const role = (frame: SpaceFrame) => t(`role.workspace.${frame.role}`);
  const orderControls = (frame: SpaceFrame, index: number) => (
    <View style={styles.actions}>
      {([-1, 1] as const).map((offset) => {
        const label = t(offset === -1 ? "mobileSidebar.moveEarlier" : "mobileSidebar.moveLater");
        const reason = moveDisabledReason(orderBlock, !!result?.check, busy || write.busy, index + offset, spaces.length);
        return (
          <SettingsButton
            key={offset}
            label={label}
            accessibilityLabel={t("mobileSpaces.move", { action: label, name: name(frame) })}
            accessibilityHint={reason ? t(moveMessage[reason]) : undefined}
            disabled={!!reason}
            onPress={() => move(frame.id, offset)}
          />
        );
      })}
    </View>
  );

  return (
    <SecuritySheet title={t("workspace.settings")} close={close} dismiss={close} swipe>
      {typeof readAt === "number" && (
        <SettingsText kind="detail">
          {t("mobileSharing.asOf", { date: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale)).format(readAt) })}
        </SettingsText>
      )}
      {readAt === "unknown" && <SettingsText kind="detail">{t("mobileSpaces.unknownDate")}</SettingsText>}
      {!online && <SettingsText kind="detail">{t("mobileSpaces.offline")}</SettingsText>}
      {loadError && online && <SettingsText kind="detail">{t("mobileSpaces.readFailed")}</SettingsText>}
      {notice && <SettingsText>{notice}</SettingsText>}
      {writeNotice && <SettingsText>{writeNotice}</SettingsText>}
      {write.failure?.settled && <SettingsButton label={t("mobileSpaces.discard")} onPress={write.discard} />}
      {write.wait > 0 && <SettingsText kind="detail">{t("mobileSpaces.retrySeconds", { count: write.wait })}</SettingsText>}
      {!guest &&
        write.pending?.map(({ key, change, spaceName }) => {
          const frame = "space" in change && spaces.find(({ id }) => id === change.space);
          const spaceLabel = change.kind === "create" ? change.name : frame ? name(frame) : (spaceName ?? change.space);
          const action = t("mobileSpaces.pendingAction", { action: t(pendingAction(change, identity.userId)), name: spaceLabel });
          return (
            <SettingsGroup key={key} title={t("mobileSpaces.unconfirmed")}>
              <SettingsText>{action}</SettingsText>
              <SettingsText kind="detail">{t("mobileSpaces.unconfirmedHelp")}</SettingsText>
              <SettingsButton
                label={t("mobileAuth.tryAgain")}
                accessibilityLabel={t("mobileSpaces.pendingAction", { action: t("mobileAuth.tryAgain"), name: action })}
                disabled={!online || write.busy || write.wait > 0}
                onPress={() => void write.run(undefined, key)}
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
      {linkError && <SettingsText kind="detail">{t("credits.linkError")}</SettingsText>}
      {guest ? (
        <SettingsGroup title={t("mobileSpaces.guest")}>
          <SettingsText>{t("mobileSpaces.guestHelp")}</SettingsText>
        </SettingsGroup>
      ) : selected ? (
        <>
          <SettingsButton
            label={t("tokens.spaces")}
            onPress={() => {
              setSelected(undefined);
              setForm(undefined);
            }}
          />
          {selectedSpace && management ? (
            <>
              <SettingsGroup title={name(selectedSpace)}>
                <SettingsText kind="detail">{role(selectedSpace)}</SettingsText>
                {management.icon && admin.spaces ? (
                  <SecurityRow>
                    {management.rename && <SettingsButton label={t("common.rename")} disabled={blocked} onPress={() => setForm("rename")} />}
                    <SettingsButton label={t("link.chooseIcon")} disabled={blocked} onPress={() => setForm("icon")} />
                    {form && (
                      <SpaceIdentityForm
                        key={selectedSpace.id + form}
                        mode={form}
                        name={selectedSpace.name}
                        icon={selectedSpace.icon}
                        disabled={blocked}
                        cancel={() => setForm(undefined)}
                        save={async (name, icon) => {
                          const saved = await write.run({
                            kind: "identity",
                            space: selectedSpace.id,
                            ...(form === "rename" ? { name } : { icon }),
                          });
                          if (saved) setForm(undefined);
                          return saved;
                        }}
                      />
                    )}
                    {management.delete && (
                      <SettingsButton
                        label={t("workspace.delete")}
                        destructive
                        disabled={blocked}
                        onPress={() =>
                          confirm(
                            t("workspace.delete"),
                            t("workspace.confirmDelete", { name: selectedSpace.name }) + "\n\n" + t("mobileSpaces.localWork"),
                            () =>
                              void write.run({ kind: "delete", space: selectedSpace.id }).then((saved) => {
                                if (saved) {
                                  setSelected(undefined);
                                  setForm(undefined);
                                }
                              }),
                          )
                        }
                      />
                    )}
                  </SecurityRow>
                ) : (
                  !management.icon && <SettingsText kind="detail">{t("mobileSpaces.ownerOnly")}</SettingsText>
                )}
                {((management.icon && !admin.spaces) || (management.members && !admin.writeMembers)) && (
                  <>
                    <SettingsText kind="detail">{managementReason}</SettingsText>
                    <SettingsButton
                      label={t("mobileSpaces.openBrowser")}
                      disabled={!online}
                      onPress={() => openBrowser(management.members ? "/workspace/" + encodeURIComponent(selectedSpace.id) : "/")}
                    />
                  </>
                )}
              </SettingsGroup>
              {management.members && admin.readMembers && engine && catalog && (!catalog.reset || catalog.reset === "access_changed") && (
                <MembershipControls
                  key={JSON.stringify([selectedSpace.id, selectedSpace.role, catalog.session, catalog.generation, catalog.reset])}
                  identity={identity}
                  scope={{ space: selectedSpace.id, role: selectedSpace.role, session: catalog.session, generation: catalog.generation }}
                  engine={engine}
                  online={online}
                  canWrite={admin.writeMembers}
                  lookup={admin.lookup}
                  blocked={blocked}
                  revision={write.revision}
                  run={async (change) => {
                    const saved = await write.run(change);
                    if (saved && change.kind === "member" && change.grant.id === identity.userId && change.grant.role === null) {
                      setSelected(undefined);
                      setForm(undefined);
                    }
                    return saved;
                  }}
                />
              )}
              {management.members && (
                <SettingsGroup title={t("mobileSpaces.invitations")}>
                  {!admin.readMembers && (
                    <SecurityRow>
                      <SettingsText kind="detail">{t("mobileSpaces.membersUnavailable")}</SettingsText>
                    </SecurityRow>
                  )}
                  <SettingsText kind="detail">{t("mobileSpaces.invitesUnavailable")}</SettingsText>
                  {instanceAdmin && <SettingsButton label={t("mobileSpaces.openBrowser")} disabled={!online} onPress={() => openBrowser("/admin/invite")} />}
                  {!admin.lookup && admin.writeMembers && management.icon && (
                    <SettingsButton
                      label={t("workspace.addPerson")}
                      disabled={!online}
                      onPress={() => openBrowser("/workspace/" + encodeURIComponent(selectedSpace.id))}
                    />
                  )}
                </SettingsGroup>
              )}
            </>
          ) : (
            <SettingsText>{t(catalog ? "workspace.notFound" : canList && online ? "common.loading" : "mobileSpaces.noList")}</SettingsText>
          )}
        </>
      ) : (
        <>
          <SettingsGroup title={t("tokens.spaces")}>
            {!catalog && <SettingsText kind="detail">{t(canList && online && !loadError ? "common.loading" : "mobileSpaces.noList")}</SettingsText>}
            {orderBlock && orderBlock !== "offline" && catalog && <SettingsText kind="detail">{t(orderMessage[orderBlock])}</SettingsText>}
            {spaces.map((frame, index) => (
              <SecurityRow key={frame.id}>
                <SettingsButton
                  label={frame.icon && !frame.icon.startsWith("custom:") ? `${frame.icon} ${name(frame)}` : name(frame)}
                  accessibilityLabel={name(frame)}
                  accessibilityValue={role(frame)}
                  accessibilityHint={t("workspace.settings")}
                  onPress={() => setSelected(frame.id)}
                />
                <SettingsText kind="detail">{role(frame)}</SettingsText>
                {spaces.length > 1 && orderControls(frame, index)}
              </SecurityRow>
            ))}
          </SettingsGroup>
          <SettingsGroup title={t("workspace.new")}>
            {admin.spaces ? (
              <SpaceIdentityForm mode="create" disabled={blocked} save={(name, icon) => write.run({ kind: "create", name, icon })} />
            ) : (
              <>
                <SettingsText kind="detail">{managementReason}</SettingsText>
                <SettingsButton label={t("mobileSpaces.openBrowser")} disabled={!online} onPress={() => openBrowser("/")} />
              </>
            )}
          </SettingsGroup>
        </>
      )}
    </SecuritySheet>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", gap: spacing[2] },
});

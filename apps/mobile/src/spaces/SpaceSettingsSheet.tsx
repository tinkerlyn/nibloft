import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, Linking, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import { accountKey, connection, type AccountConnection, type ServerProfile } from "../connection";
import { onConnectionPathChanged } from "../connection/runtime";
import { space as spacing } from "../design/tokens";
import { dateTimeFormat, intlLocale, type MessageKey } from "../reuse/i18n";
import { SecurityRow, SecuritySheet } from "../security/SecurityUI";
import type { SyncEngine } from "../sync";
import { openAccountSync } from "../sync/native";
import type { SpaceFrame } from "../sync/types";
import { createSpaceOrder, prepareSpaceMove, spaceOrderBlock, SpaceOrderBlocked, supportsSpaceList, type OrderContext, type OrderResult } from "./order";
import { catalogDate, guestView, moveDisabledReason, spaceManagement } from "./presentation";
import { useSpaceCatalog } from "./useSpaceCatalog";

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

export function SpaceSettingsSheet({
  account,
  server,
  initialSpace,
  engine: shellEngine,
  guest: guestRole,
  close,
}: {
  account: AccountConnection;
  server?: ServerProfile;
  initialSpace?: string;
  engine?: SyncEngine;
  guest?: boolean;
  close: () => void;
}) {
  const { t, locale } = useAccountPresentation();
  const key = accountKey(account.identity);
  const operations = server?.descriptor.operations;
  const [openedEngine, setOpenedEngine] = useState<{ account: string; engine: SyncEngine }>();
  const engine = shellEngine ?? (openedEngine?.account === key ? openedEngine.engine : undefined);
  const [selected, setSelected] = useState(initialSpace);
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
        const reason = moveDisabledReason(orderBlock, !!result?.check, busy, index + offset, spaces.length);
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
      {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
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
          <SettingsButton label={t("tokens.spaces")} onPress={() => setSelected(undefined)} />
          {selectedSpace && management ? (
            <>
              <SettingsGroup title={name(selectedSpace)}>
                <SettingsText kind="detail">{role(selectedSpace)}</SettingsText>
                {management.icon ? (
                  <SecurityRow>
                    {management.rename && <SettingsButton label={t("common.rename")} accessibilityHint={managementReason} disabled onPress={() => {}} />}
                    <SettingsButton label={t("link.chooseIcon")} accessibilityHint={managementReason} disabled onPress={() => {}} />
                    {management.delete && (
                      <SettingsButton label={t("workspace.delete")} accessibilityHint={managementReason} destructive disabled onPress={() => {}} />
                    )}
                  </SecurityRow>
                ) : (
                  <SettingsText kind="detail">{t("mobileSpaces.ownerOnly")}</SettingsText>
                )}
                {management.leave && (
                  <SettingsButton label={t("workspace.leave")} accessibilityHint={managementReason} destructive disabled onPress={() => {}} />
                )}
                <SettingsText kind="detail">{managementReason}</SettingsText>
                {management.members && (
                  <SettingsButton
                    label={t("mobileSpaces.openBrowser")}
                    disabled={!online}
                    onPress={() => openBrowser("/workspace/" + encodeURIComponent(selectedSpace.id))}
                  />
                )}
              </SettingsGroup>
              {management.members && (
                <SettingsGroup title={t("workspace.members")}>
                  <SecurityRow>
                    <SettingsText kind="detail">{t("mobileSpaces.membersUnavailable")}</SettingsText>
                  </SecurityRow>
                  <SecurityRow>
                    <SettingsText kind="detail">{t("mobileSpaces.invitesUnavailable")}</SettingsText>
                  </SecurityRow>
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
            <SettingsText kind="detail">{managementReason}</SettingsText>
            <SettingsButton label={t("mobileSpaces.openBrowser")} disabled={!online} onPress={() => openBrowser("/")} />
          </SettingsGroup>
        </>
      )}
    </SecuritySheet>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", gap: spacing[2] },
});

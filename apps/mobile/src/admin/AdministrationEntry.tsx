import { useIsFocused } from "@react-navigation/native";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { Alert, AppState, findNodeHandle, View } from "react-native";
import { browserAuth } from "../../modules/browser-auth";
import { connectionKeychain } from "../../modules/connection-keychain";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, styles } from "../account/preferences/SettingsUI";
import { SettingsRow, SettingsSection } from "../design/SettingsList";
import { profileApi } from "../account/profile/api";
import { allowsCustomScheme, browserRedirect } from "../auth/authorization";
import { accountKey, connection, profileKey, type AccountIdentity, type ServerProfile } from "../connection";
import { ConnectionError } from "../connection/errors";
import { assertActive } from "../connection/http";
import { nativeConnectionCrypto, onConnectionPathChanged } from "../connection/runtime";
import { space } from "../design/tokens";
import { anchoredSecurityBrowser } from "../security/browser";
import type { AccountRequest } from "../security/request";
import { SecuritySheet } from "../security/SecurityUI";
import { withStepUp } from "../security/stepUp";
import { AdminFeedback, Handoff, adminError } from "./AdminUI";
import { useAdminBusy } from "./resource";
import { adminSections, type AdminStepUp } from "./sections";
import { exportOperatorBackup } from "./instance/backup-export";
import { operatorAccess } from "./instance/operator";
import { prepareOperatorDispatch } from "./instance/OperatorUI";
import { AdminMemory, AdminSession, mayOpenAdministration } from "./session";

const roleProbeIntervalMs = 10_000;

type EntryProps = { identity: AccountIdentity; profile: ServerProfile; online: boolean; onDismiss?: () => void };

export function AdministrationEntry(props: EntryProps) {
  return <AccountAdministration key={accountKey(props.identity)} {...props} />;
}

function AccountAdministration({ identity, profile, online, onDismiss }: EntryProps) {
  const { t, scheme } = useAccountPresentation();
  const focused = useIsFocused();
  const [open, setOpen] = useState(false);
  const [memory] = useState(() => new AdminMemory());
  const [checking, setChecking] = useState(false);
  const [administrator, setAdministrator] = useState(false);
  const [active, setActive] = useState(AppState.currentState !== "background");
  const [notice, setNotice] = useState<string>();
  const check = useRef<AbortController | null>(null);
  const nextProbe = useRef(0);
  const key = accountKey(identity);
  const ownProfile = useMemo(() => profileApi(connection.forAccount(identity), identity), [key]);
  const serverMatches = mayOpenAdministration("admin", identity, profile);

  const close = useCallback(() => {
    setOpen(false);
    onDismiss?.();
  }, [onDismiss]);
  const abortCheck = useCallback(() => {
    check.current?.abort();
    check.current = null;
    setChecking(false);
  }, []);

  useLayoutEffect(() => {
    const stop = connection.subscribeAuthorization((account) => {
      if (accountKey(account) !== key) return;
      abortCheck();
      memory.clear();
      setAdministrator(false);
    });
    const unsub = memory.onClear(close);
    const app = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        abortCheck();
        memory.clearReads();
        setActive(false);
      } else if (state === "active") setActive(true);
    });
    return () => {
      stop();
      unsub();
      app.remove();
      check.current?.abort();
      memory.clear();
    };
  }, [key, memory, close, abortCheck]);

  function openSheet() {
    memory.retainReads();
    setOpen(true);
  }

  const verify = useCallback(
    async (enter = false) => {
      if (!active || !focused || check.current || (!enter && Date.now() < nextProbe.current)) return;
      if (!online) {
        if (enter) {
          memory.retainReads();
          setOpen(true);
        }
        return;
      }
      nextProbe.current = Date.now() + roleProbeIntervalMs;
      const controller = new AbortController();
      check.current = controller;
      setChecking(enter);
      try {
        const me = await ownProfile.read(controller.signal);
        assertActive(controller.signal);
        const admin = serverMatches && me.role === "admin";
        setAdministrator(admin);
        if (admin) {
          setNotice(undefined);
          if (enter) {
            memory.retainReads();
            setOpen(true);
          }
        } else if (memory.hasReads() || enter) {
          if (onDismiss) Alert.alert(t("admin.title"), t("mobileAdmin.accessEnded"));
          memory.clear();
          setNotice(t("mobileAdmin.accessEnded"));
        }
      } catch (error) {
        if (!controller.signal.aborted && enter) {
          if (onDismiss) {
            Alert.alert(t("admin.title"), adminError(error, t));
            onDismiss();
          } else if (error instanceof ConnectionError && ["offline", "timeout", "tls"].includes(error.code)) {
            memory.retainReads();
            setOpen(true);
          } else setNotice(adminError(error, t));
        }
      } finally {
        if (check.current === controller) check.current = null;
        if (!controller.signal.aborted) setChecking(false);
      }
    },
    [active, focused, online, ownProfile, serverMatches, memory, t, onDismiss],
  );

  const verifyRef = useRef(verify);
  useLayoutEffect(() => {
    verifyRef.current = verify;
    // Let connection snapshots prompt a check even while iPadOS is delaying timers.
    // A profile-menu selection requests entry directly, through the same fresh role check.
    void verify(!!onDismiss && !open);
  });

  useLayoutEffect(() => {
    if (!focused) {
      abortCheck();
      close();
      return;
    }
    if (!active) return;
    const timer = setInterval(() => void verifyRef.current(), roleProbeIntervalMs);
    return () => {
      clearInterval(timer);
      abortCheck();
    };
  }, [active, focused, abortCheck, close]);

  function enter() {
    if (!focused || !active || !administrator) return;
    if (!online) openSheet();
    else {
      abortCheck();
      void verify(true);
    }
  }

  return (
    <>
      {!onDismiss && administrator && (
        <SettingsSection scheme={scheme}>
          <SettingsRow scheme={scheme} symbol="gearshape.2" label={t("admin.title")} disabled={checking} onPress={enter} />
        </SettingsSection>
      )}
      <AdminFeedback message={notice} />
      {open && focused && active && administrator && (
        <AdministrationSheet
          identity={identity}
          profile={profile}
          memory={memory}
          accountOnline={online}
          close={close}
          revoke={(refused) => {
            abortCheck();
            close();
            setAdministrator(false);
            setNotice(refused ? t("mobileAdmin.refused", { reason: t("error.forbidden") }) : t("mobileAdmin.accessEnded"));
          }}
        />
      )}
    </>
  );
}

function AdministrationSheet({
  identity,
  profile,
  memory,
  accountOnline,
  close,
  revoke,
}: {
  identity: AccountIdentity;
  profile: ServerProfile;
  memory: AdminMemory;
  accountOnline: boolean;
  close: () => void;
  revoke: (refused: boolean) => void;
}) {
  const { t, scheme } = useAccountPresentation();
  const [selected, setSelected] = useState<string>();
  const [hasNetwork, setNetwork] = useState(true);
  const network = useRef(true);
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const revokeRef = useRef(revoke);
  const key = accountKey(identity);
  const supported = profile.descriptor.operations.accountAdmin?.administration === true;

  useLayoutEffect(() => {
    revokeRef.current = revoke;
  }, [revoke]);

  const session = useMemo(() => {
    let pinned: ReturnType<typeof connection.pinAccount> | undefined;
    const pin = () => (pinned ??= connection.pinAccount(identity));
    let pinnedAssets: ReturnType<typeof connection.pinAccountAssets> | undefined;
    const pinAssets = () => (pinnedAssets ??= connection.pinAccountAssets(identity));
    const issuer = profileKey(identity);
    const isOnline = () => {
      const { accounts, profiles } = connection.getSnapshot();
      return (
        network.current &&
        accounts.some((entry) => accountKey(entry.identity) === key && entry.state === "online") &&
        profiles.some((entry) => profileKey(entry.profile) === issuer && entry.state !== "upgrade_required" && entry.state !== "server_identity_changed")
      );
    };
    return new AdminSession(
      identity,
      async (path, options) => (await pin()).request(path, options),
      async (path, options) => (await pinAssets()).getSmallAsset(path, options),
      isOnline,
      (refused) => revokeRef.current(refused),
      () => (network.current ? connection.checkAccount(identity) : Promise.resolve()),
      memory,
      async (path, upload, options) => (await pinAssets()).postSmallAsset(path, upload, options),
    );
  }, [key, memory]);

  useLayoutEffect(() => {
    const retry = () => {
      if (network.current && !session.signal.aborted) void connection.checkAccount(session.identity).catch(() => undefined);
    };
    const unsubscribe = memory.onClear(session.stop);
    const stopAuthorization = connection.subscribeAuthorization((account) => {
      if (accountKey(account) === key) session.close();
    });
    const path = onConnectionPathChanged((available) => {
      network.current = available;
      setNetwork(available);
      if (available) retry();
    });
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") retry();
    });
    return () => {
      stopAuthorization();
      unsubscribe();
      path.remove();
      app.remove();
      session.stop();
    };
  }, [key, session, memory]);

  const busy = useAdminBusy(session);
  const leavingProtected = useSyncExternalStore(session.subscribe, session.isLeaveProtected, session.isLeaveProtected);
  const online = hasNetwork && accountOnline && session.isOnline();
  const redirect = browserRedirect(profile, browserAuth.claimedRedirectUri(), allowsCustomScheme(__DEV__));

  const withBrowser = anchoredBrowser();
  function anchoredBrowser(): ReturnType<typeof anchoredSecurityBrowser> {
    return (signal, run) => {
      const tag = findNodeHandle(anchor.current);
      if (tag == null) throw new ConnectionError("authorization_failed");
      return anchoredSecurityBrowser(tag)(signal, run);
    };
  }

  const operator = operatorAccess({
    admission: profile.descriptor.operatorAdmission,
    issuer: session.identity.issuer,
    redirect,
    request: session.request,
    crypto: nativeConnectionCrypto,
    elapsed: () => connectionKeychain.clock().elapsedMs,
    allowLoopbackHttp: __DEV__,
    withBrowser,
    online: session.isOnline,
    prepareDispatch: (signal) =>
      prepareOperatorDispatch(session, async () => (await connection.checkServerProfile(session.identity)).descriptor.operatorAdmission, signal),
    currentAdmission: () =>
      connection.getSnapshot().profiles.find(({ profile }) => profileKey(profile) === profileKey(session.identity))?.profile.descriptor.operatorAdmission,
    backup: async (signal, beforeSend) => {
      const download = await connection.pinBackupDownload(session.identity);
      return exportOperatorBackup(download, nativeConnectionCrypto.randomToken(), signal, beforeSend);
    },
  });

  const stepUp: AdminStepUp = async (actionClass, action, owner = session.signal) => {
    session.assertOnline();
    assertActive(owner);
    const controller = new AbortController();
    const abort = () => controller.abort();
    session.signal.addEventListener("abort", abort, { once: true });
    owner.addEventListener("abort", abort, { once: true });
    try {
      const pinned = await connection.pinAccount(session.identity);
      const request: AccountRequest = (path, options) =>
        pinned.request(path, {
          ...options,
          beforeSend: () => {
            session.assertOnline();
            return options?.beforeSend?.();
          },
        });
      return await withStepUp(
        {
          actionClass,
          issuer: session.identity.issuer,
          redirect,
          request,
          crypto: nativeConnectionCrypto,
          elapsed: () => performance.now(),
          allowLoopbackHttp: __DEV__,
          withBrowser,
        },
        controller.signal,
        (signal) => action(request, signal),
      );
    } finally {
      session.signal.removeEventListener("abort", abort);
      owner.removeEventListener("abort", abort);
    }
  };

  const section = adminSections.find(({ id }) => id === selected);
  const Section = section?.component;
  const closeIfIdle = () => session.leave(close);
  return (
    <SecuritySheet title={t(section?.titleKey ?? "admin.title")} close={closeIfIdle} dismiss={closeIfIdle} swipe={!busy && !leavingProtected} busy={busy}>
      <View ref={anchor} collapsable={false} style={{ gap: space[4] }}>
        {!online && (
          <>
            <AdminFeedback message={t("mobileAdmin.offline")} />
            {hasNetwork && (
              <SettingsButton label={t("mobileAuth.tryAgain")} onPress={() => void connection.checkAccount(session.identity).catch(() => undefined)} />
            )}
          </>
        )}
        {!supported ? (
          <Handoff session={session} online={online} path="/admin/users" detail={t("mobileAdmin.unavailable")} />
        ) : Section ? (
          <>
            <View style={styles.actions}>
              <SettingsButton
                label={t("admin.nav.label")}
                disabled={busy}
                onPress={() => {
                  session.leave(() => setSelected(undefined));
                }}
              />
            </View>
            <Section
              session={session}
              online={online}
              stepUp={stepUp}
              operator={operator}
              finishDeviceRevocation={(signal) => connection.endCurrentSession(session.identity, undefined, signal)}
            />
          </>
        ) : (
          <SettingsSection scheme={scheme} header={t("admin.nav.label")}>
            {adminSections.map(({ id, titleKey }) => (
              <SettingsRow key={id} scheme={scheme} label={t(titleKey)} onPress={() => setSelected(id)} />
            ))}
          </SettingsSection>
        )}
      </View>
    </SecuritySheet>
  );
}

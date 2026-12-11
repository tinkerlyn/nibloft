import { useIsFocused } from "@react-navigation/native";
import { useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { AppState, findNodeHandle, View } from "react-native";
import { browserAuth } from "../../modules/browser-auth";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, styles } from "../account/preferences/SettingsUI";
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
import { AdminMemory, AdminSession } from "./session";

export function AdministrationEntry({ identity, profile, online }: { identity: AccountIdentity; profile: ServerProfile; online: boolean }) {
  const { t } = useAccountPresentation();
  const focused = useIsFocused();
  const [open, setOpen] = useState(false);
  const [memory] = useState(() => new AdminMemory());
  const [checking, setChecking] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [notice, setNotice] = useState<string>();
  const check = useRef<AbortController | null>(null);
  const key = accountKey(identity);

  useLayoutEffect(() => {
    const stop = connection.subscribeAuthorization((account) => {
      if (accountKey(account) !== key) return;
      check.current?.abort();
      memory.clear();
      setOpen(false);
      setRevoked(true);
    });
    return () => {
      stop();
      check.current?.abort();
      memory.clear();
    };
  }, [key, memory]);
  useLayoutEffect(() => {
    if (focused) return;
    check.current?.abort();
    check.current = null;
    setChecking(false);
    setOpen(false);
  }, [focused]);

  async function enter() {
    if (!focused || revoked || check.current) return;
    setNotice(undefined);
    if (!online) {
      setOpen(true);
      return;
    }
    const controller = new AbortController();
    check.current = controller;
    setChecking(true);
    try {
      const me = await profileApi(connection.forAccount(identity), identity).read(controller.signal);
      assertActive(controller.signal);
      if (me.role === "admin") setOpen(true);
      else {
        memory.clear();
        setRevoked(true);
        setNotice(t("mobileAdmin.accessEnded"));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ConnectionError && ["offline", "timeout", "tls"].includes(error.code)) setOpen(true);
        else setNotice(adminError(error, t));
      }
    } finally {
      if (check.current === controller) check.current = null;
      if (!controller.signal.aborted) setChecking(false);
    }
  }

  return (
    <>
      {!revoked && (
        <View style={styles.actions}>
          <SettingsButton label={t("admin.title")} disabled={checking} onPress={() => void enter()} />
        </View>
      )}
      <AdminFeedback message={notice} />
      {open && focused && !revoked && (
        <AdministrationSheet
          identity={identity}
          profile={profile}
          memory={memory}
          accountOnline={online}
          close={() => setOpen(false)}
          revoke={(refused) => {
            setOpen(false);
            setRevoked(true);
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
  const { t } = useAccountPresentation();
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
      path.remove();
      app.remove();
      session.stop();
    };
  }, [key, session]);

  const busy = useAdminBusy(session);
  const online = hasNetwork && accountOnline && session.isOnline();
  const redirect = browserRedirect(profile, browserAuth.claimedRedirectUri(), allowsCustomScheme(__DEV__));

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
          withBrowser: (signal, run) => {
            const tag = findNodeHandle(anchor.current);
            if (tag == null) throw new ConnectionError("authorization_failed");
            return anchoredSecurityBrowser(tag)(signal, run);
          },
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
  const closeIfIdle = () => {
    if (!session.isBusy()) close();
  };
  return (
    <SecuritySheet title={t(section?.titleKey ?? "admin.title")} close={closeIfIdle} dismiss={closeIfIdle} swipe={!busy} busy={busy}>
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
                  if (!session.isBusy()) setSelected(undefined);
                }}
              />
            </View>
            <Section session={session} online={online} stepUp={stepUp} />
          </>
        ) : (
          <SettingsGroup title={t("admin.nav.label")}>
            {adminSections.map(({ id, titleKey }) => (
              <SettingsButton key={id} label={t(titleKey)} fullWidth onPress={() => setSelected(id)} />
            ))}
          </SettingsGroup>
        )}
      </View>
    </SecuritySheet>
  );
}

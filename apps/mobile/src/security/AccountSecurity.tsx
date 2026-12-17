import { useIsFocused } from "@react-navigation/native";
import { useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { AppState, findNodeHandle, View } from "react-native";
import { browserAuth } from "../../modules/browser-auth";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText, styles } from "../account/preferences/SettingsUI";
import { allowsCustomScheme, browserRedirect } from "../auth/authorization";
import { accountKey, connection, profileKey, type AccountIdentity, type ServerProfile } from "../connection";
import { ConnectionError } from "../connection/errors";
import { nativeConnectionCrypto, onConnectionPathChanged } from "../connection/runtime";
import { requestAddress } from "../connection/urls";
import { ConnectionSections } from "../connections/ConnectionSections";
import { connectionsApi } from "../connections/api";
import { space } from "../design/tokens";
import { securityApi } from "./api";
import { anchoredSecurityBrowser } from "./browser";
import { OnlineMutations, securityConnection, securityNotice } from "./online";
import { countUnfinishedImports } from "../import/native";
import { CodesSection, PasskeysSection, SessionsSection, type SecurityActions } from "./SecuritySections";
import { withStepUp } from "./stepUp";

/** Which settings of the panel to show: sign-in and security, or the API tokens and agent connections (the web's "AI agents and API"). */
export type SecurityPart = "security" | "agents";

export function AccountSecurity({
  identity,
  profile,
  online,
  member,
  appUpdate,
  onSignedOut,
  part = "security",
}: {
  part?: SecurityPart;
  identity: AccountIdentity;
  profile: ServerProfile;
  online: boolean;
  member: boolean;
  appUpdate: boolean;
  onSignedOut: () => void;
}) {
  const focused = useIsFocused();
  const [generation, setGeneration] = useState(0);
  const key = accountKey(identity);
  useLayoutEffect(() => {
    const stop = connection.subscribeAuthorization((account) => {
      if (accountKey(account) === key) setGeneration((current) => current + 1);
    });
    return () => {
      stop();
    };
  }, [key]);
  return (
    <SecurityPanel
      key={`${key}:${generation}`}
      identity={identity}
      profile={profile}
      accountOnline={online}
      member={member}
      focused={focused}
      appUpdate={appUpdate}
      onSignedOut={onSignedOut}
      part={part}
    />
  );
}

function SecurityPanel({
  identity,
  profile,
  accountOnline,
  member,
  focused,
  appUpdate,
  onSignedOut,
  part,
}: {
  part: SecurityPart;
  identity: AccountIdentity;
  profile: ServerProfile;
  accountOnline: boolean;
  member: boolean;
  focused: boolean;
  appUpdate: boolean;
  onSignedOut: () => void;
}) {
  const { t } = useAccountPresentation();
  const [hasNetwork, setNetwork] = useState(true);
  const network = useRef(true);
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const key = accountKey(identity);
  const { scope, security, connections, account } = useMemo(() => {
    const issuerKey = profileKey(identity);
    const { request } = connection.forAccount(identity);
    const scope = new OnlineMutations(() => {
      const { accounts, profiles } = connection.getSnapshot();
      const server = profiles.find((entry) => profileKey(entry.profile) === issuerKey);
      return securityConnection(
        network.current,
        accounts.some((entry) => accountKey(entry.identity) === key && entry.state === "online"),
        server?.profile.descriptor.operations,
        server?.state === "upgrade_required",
      );
    });
    return { scope, account: identity, security: securityApi(request), connections: connectionsApi(request) };
  }, [key]);

  useLayoutEffect(() => {
    if (!focused) return;
    scope.activate();
    const retry = () => {
      if (network.current) void connection.checkAccount(account).catch(() => undefined);
    };
    const stopAuthorization = connection.subscribeAuthorization((account) => {
      if (accountKey(account) === key) scope.deactivate();
    });
    const observe = connection.subscribe(scope.cancelIfUnavailable);
    const path = onConnectionPathChanged((available) => {
      network.current = available;
      setNetwork(available);
      if (available) retry();
      else scope.cancelIfUnavailable();
    });
    // A failed server check can leave the connection offline after a network transition.
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active" && connection.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === key && entry.state === "offline")) retry();
    });
    if (connection.getSnapshot().accounts.some((entry) => accountKey(entry.identity) === key && entry.state === "offline")) retry();
    return () => {
      stopAuthorization();
      observe();
      path.remove();
      app.remove();
      scope.deactivate();
    };
  }, [focused, key, account, scope]);

  const online = focused && hasNetwork && accountOnline && !appUpdate;
  const notice = securityNotice(online, appUpdate);
  const redirect = browserRedirect(profile, browserAuth.claimedRedirectUri(), allowsCustomScheme(__DEV__));
  const withBrowser = () => {
    const nativeTag = findNodeHandle(anchor.current);
    if (nativeTag === null || nativeTag === undefined) throw new ConnectionError("authorization_failed");
    return anchoredSecurityBrowser(nativeTag);
  };
  const access: SecurityActions = {
    online,
    canUseBrowser: !!redirect,
    perform: (action, owner) =>
      scope.run(async (signal) => {
        const { request } = await connection.pinAccount(account);
        return withStepUp(
          {
            issuer: identity.issuer,
            redirect,
            request,
            crypto: nativeConnectionCrypto,
            withBrowser: (signal, run) => withBrowser()(signal, run),
            elapsed: () => performance.now(),
            allowLoopbackHttp: __DEV__,
          },
          signal,
          (signal) => action(request, signal),
        );
      }, owner),
    countImports: () => countUnfinishedImports(account),
    endCurrent: (id, owner) =>
      scope.run(
        async (signal) => {
          await connection.endCurrentSession(account, online ? id : undefined, signal);
          onSignedOut();
        },
        owner,
        false,
      ),
    browser: (path, owner) =>
      scope.run(async (signal) => {
        if (!redirect) throw new ConnectionError("callback_mismatch");
        const url = requestAddress(identity.issuer, path, __DEV__);
        await withBrowser()(signal, (browser) => browser.open(url.href, redirect, signal));
      }, owner),
  };
  return (
    <View ref={anchor} collapsable={false} style={{ gap: space[4] }}>
      {focused && notice && (
        <View style={{ gap: space[2] }}>
          <SettingsText kind="detail">{t(notice.message)}</SettingsText>
          {notice.retry && hasNetwork && (
            <View style={styles.actions}>
              <SettingsButton label={t("mobileAuth.tryAgain")} onPress={() => void connection.checkAccount(account).catch(() => undefined)} />
            </View>
          )}
        </View>
      )}
      {part === "security" && (
        <>
          <SessionsSection api={security} access={access} />
          <PasskeysSection api={security} access={access} />
          <CodesSection api={security} access={access} />
        </>
      )}
      {part === "agents" && member && <ConnectionSections api={connections} access={access} catalog={profile.descriptor.operations.catalog?.snapshot === true} />}
    </View>
  );
}

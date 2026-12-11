import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Appearance, useColorScheme } from "react-native";
import { connectionKeychain } from "../../../modules/connection-keychain";
import { accountKey, profileKey, useConnectionSnapshot, type AccountIdentity, type AccountConnection, type ConnectionErrorCode } from "../../connection";
import type { ProfileConnection } from "../../connection/types";
import { matchLocale, setDateOrder, setLocaleResolver } from "../../reuse/i18n";
import { DownloadsProvider } from "../../downloads/context";
import { startLocalReminderAlerts } from "../../reminders/alerts";
import type { Scheme } from "../../design/tokens";
import { accountFormatting, initialPreferences } from "./model";
import { emptyPreferenceView, PreferenceSession, readAccountSelection, saveAccountSelection, subscribeEmpty } from "./runtime";

type AccountContextValue = {
  ready: boolean;
  startupError?: ConnectionErrorCode;
  accounts: readonly AccountConnection[];
  account?: AccountConnection;
  profile?: ProfileConnection;
  select: (identity: AccountIdentity) => void;
  session?: PreferenceSession;
  view: ReturnType<PreferenceSession["getSnapshot"]>;
};

const AccountContext = createContext<AccountContextValue>({
  ready: false,
  accounts: [],
  select() {},
  view: { preferences: initialPreferences },
});

const deviceLocale = matchLocale(connectionKeychain.preferredLanguages()[0]);
const PresentationContext = createContext({
  ...accountFormatting({ locale: deviceLocale, dateOrder: null }),
  scheme: "light" as Scheme,
});

function signedIn({ state }: AccountConnection) {
  return state !== "signed_out" && state !== "needs_sign_in" && state !== "server_identity_changed";
}

export function AccountProvider({ children }: { children: ReactNode }) {
  const { ready, startupError, accounts, profiles } = useConnectionSnapshot();
  const [selected, setSelected] = useState<string | null>();
  const [sessions, setSessions] = useState<ReadonlyMap<string, PreferenceSession>>(() => new Map());
  const running = useRef(new Map<string, PreferenceSession>());

  useEffect(() => {
    let current = true;
    void readAccountSelection().then(
      (key) => {
        if (current) setSelected(key);
      },
      () => {
        if (current) setSelected(null);
      },
    );
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    const live = running.current;
    return () => {
      for (const session of live.values()) session.dispose();
      live.clear();
    };
  }, []);

  useEffect(() => {
    const live = running.current;
    let changed = false;
    const eligible = new Set<string>();
    for (const entry of accounts) {
      if (!signedIn(entry)) continue;
      const key = accountKey(entry.identity);
      eligible.add(key);
      const profile = profiles.find(({ profile }) => profileKey(profile) === profileKey(entry.identity))?.profile;
      if (!profile) continue;
      const active = live.get(key);
      if (active) {
        active.setProfile(profile);
        continue;
      }
      const session = new PreferenceSession(entry.identity, profile);
      live.set(key, session);
      session.start();
      changed = true;
    }
    for (const [key, session] of live) {
      if (eligible.has(key)) continue;
      session.dispose();
      live.delete(key);
      changed = true;
    }
    if (changed) setSessions(new Map(live));
  }, [accounts, profiles]);

  const available = accounts.filter(signedIn);
  const account = selected === undefined ? undefined : (available.find(({ identity }) => accountKey(identity) === selected) ?? available[0]);
  const { issuer, instanceId, userId } = account?.identity ?? {};
  const selectionReady = selected !== undefined && ready;
  useEffect(() => {
    if (!selectionReady) return;
    return startLocalReminderAlerts(issuer && instanceId && userId ? { issuer, instanceId, userId } : undefined);
  }, [selectionReady, issuer, instanceId, userId]);
  const session = account && sessions.get(accountKey(account.identity));
  const view = useSyncExternalStore(session?.subscribe ?? subscribeEmpty, session?.getSnapshot ?? emptyPreferenceView);
  const profile = account ? profiles.find(({ profile }) => profileKey(profile) === profileKey(account.identity)) : undefined;
  const select = useCallback((identity: AccountIdentity) => {
    setSelected(accountKey(identity));
    void saveAccountSelection(identity).catch(() => undefined);
  }, []);

  const { values, theme } = view.preferences;
  const { dateOrder } = values;
  const locale = account && view.preferences.ready ? values.locale : deviceLocale;
  const systemScheme = useColorScheme();
  const presentation = useMemo(
    () => ({
      ...accountFormatting({ locale, dateOrder }),
      scheme: theme === "system" ? (systemScheme ?? "light") : theme,
    }),
    [locale, dateOrder, theme, systemScheme],
  );

  useLayoutEffect(() => {
    setLocaleResolver(() => locale);
    setDateOrder(dateOrder);
  }, [locale, dateOrder]);
  useLayoutEffect(() => {
    Appearance.setColorScheme(theme === "system" ? "auto" : theme);
  }, [theme]);

  return (
    <AccountContext.Provider value={{ ready: ready && selected !== undefined, startupError, accounts: available, account, profile, select, session, view }}>
      <PresentationContext.Provider value={presentation}>
        <DownloadsProvider identity={account?.identity}>{children}</DownloadsProvider>
      </PresentationContext.Provider>
    </AccountContext.Provider>
  );
}

export const useAccountPreferences = () => useContext(AccountContext);
export const useAccountPresentation = () => useContext(PresentationContext);

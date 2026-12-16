import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { Appearance, useColorScheme } from "react-native";
import { connectionKeychain } from "../../../modules/connection-keychain";
import { accountKey, profileKey, useConnectionSnapshot, type AccountIdentity, type AccountConnection, type ConnectionErrorCode } from "../../connection";
import type { ProfileConnection } from "../../connection/types";
import { matchLocale, setDateOrder, setLocaleResolver } from "../../reuse/i18n";
import { DownloadsProvider } from "../../downloads/context";
import { requestAccountChange, type NavigationGuard } from "../../notifications/navigation";
import { startLocalReminderAlerts } from "../../reminders/alerts";
import { signedIn, windowAccount } from "../../scenes/policy";
import type { Scheme } from "../../design/tokens";
import { accountFormatting, initialPreferences } from "./model";
import { emptyPreferenceView, PreferenceSession, readAccountSelection, saveAccountSelection, subscribeEmpty } from "./runtime";

type AccountContextValue = {
  ready: boolean;
  startupError?: ConnectionErrorCode;
  accounts: readonly AccountConnection[];
  account?: AccountConnection;
  profile?: ProfileConnection;
  beforeAccountChange: RefObject<NavigationGuard | null>;
  select: (identity: AccountIdentity) => void;
  session?: PreferenceSession;
  view: ReturnType<PreferenceSession["getSnapshot"]>;
};

const AccountContext = createContext<AccountContextValue>({
  ready: false,
  accounts: [],
  beforeAccountChange: { current: null },
  select() {},
  view: { preferences: initialPreferences },
});

const deviceLocale = matchLocale(connectionKeychain.preferredLanguages()[0]);
const PresentationContext = createContext({
  ...accountFormatting({ locale: deviceLocale, dateOrder: null }),
  scheme: "light" as Scheme,
});

export function AccountProvider({ children, restoredAccount }: { children: ReactNode; restoredAccount?: string }) {
  const { ready, startupError, accounts, profiles } = useConnectionSnapshot();
  const [selected, setSelected] = useState<string | null>();
  const [windowKey, setWindowKey] = useState(restoredAccount);
  const [sessions, setSessions] = useState<ReadonlyMap<string, PreferenceSession>>(() => new Map());
  const running = useRef(new Map<string, PreferenceSession>());

  useEffect(() => {
    if (restoredAccount !== undefined) return;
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
  }, [restoredAccount]);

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
  const selectionReady = ready && (windowKey !== undefined || selected !== undefined);
  const account = selectionReady ? windowAccount(accounts, selected ?? null, windowKey) : undefined;
  useLayoutEffect(() => {
    if (windowKey === undefined && account) setWindowKey(accountKey(account.identity));
  }, [windowKey, account]);
  const { issuer, instanceId, userId } = account?.identity ?? {};
  useEffect(() => {
    if (!selectionReady) return;
    return startLocalReminderAlerts(issuer && instanceId && userId ? { issuer, instanceId, userId } : undefined);
  }, [selectionReady, issuer, instanceId, userId]);
  const session = account && sessions.get(accountKey(account.identity));
  const view = useSyncExternalStore(session?.subscribe ?? subscribeEmpty, session?.getSnapshot ?? emptyPreferenceView);
  const profile = account ? profiles.find(({ profile }) => profileKey(profile) === profileKey(account.identity)) : undefined;
  const beforeAccountChange = useRef<NavigationGuard>(null);
  const select = useCallback(
    (identity: AccountIdentity) => {
      requestAccountChange(
        windowKey,
        identity,
        () => {
          setWindowKey(accountKey(identity));
          void saveAccountSelection(identity).catch(() => undefined);
        },
        beforeAccountChange.current,
      );
    },
    [windowKey],
  );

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
    <AccountContext.Provider value={{ ready: selectionReady, startupError, accounts: available, account, profile, select, beforeAccountChange, session, view }}>
      <PresentationContext.Provider value={presentation}>
        <DownloadsProvider identity={account?.identity}>{children}</DownloadsProvider>
      </PresentationContext.Provider>
    </AccountContext.Provider>
  );
}

export const useAccountPreferences = () => useContext(AccountContext);
export const useAccountPresentation = () => useContext(PresentationContext);

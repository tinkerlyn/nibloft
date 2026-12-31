import { useEffect, useState } from "react";
import { TimerProvider } from "../plugins/timer/core/TimerProvider";
import { RecoveryPresenter } from "../account/recovery/RecoveryPresenter";
import { resolveAlias } from "./aliases";
import { Alert } from "react-native";
import { accountKey } from "../connection/types";
import { ThemedStatusBar } from "./ThemedStatusBar";
import { AccountProvider, useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { AccountScreen } from "../account/preferences/AccountScreen";
import { colors } from "../design/tokens";
import {
  createStaticNavigation,
  DarkTheme,
  DefaultTheme,
  getStateFromPath,
  NavigationIndependentTree,
  useNavigationContainerRef,
  type StaticParamList,
} from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { nibloftAbout } from "../../modules/nibloft-about";
import { nibloftCore } from "../../modules/nibloft-core";
import { studyInk } from "../../modules/study-ink";
import { AboutScreen } from "../about/AboutScreen";
import { ConnectionDebugScreen } from "../connection/debug/ConnectionDebugScreen";
import { DocumentProjectionPrototypeScreen, useDocumentProjectionPrototype } from "../document/DocumentProjectionPrototypeScreen";
import { DocumentInputPrototypeScreen, useDocumentInputPrototype } from "../document/input/DocumentInputPrototypeScreen";
import { HomeScreen } from "../home/HomeScreen";
import { InkPrototypeCheckScreen, InkPrototypeScreen } from "../ink/InkPrototypeScreen";
import { SmokeScreen } from "../smoke/SmokeScreen";
import { OwnerSampleScreen } from "../trial/sample/OwnerSampleScreen";
import { authLinking, authSimulatorMode, SignInRoute } from "../auth/mobileAuth";
import { connection } from "../connection/runtime";
import { NotificationInbox } from "../notifications/NotificationInbox";
import { acceptsNotificationLink, queueNotificationTarget, setNotificationNotice } from "../notifications/navigation";
import { itemAddress } from "../search/itemLinks";
import { dispatchLink } from "../connection/links";
import { startNotifications, subscribeNotificationTaps } from "../notifications/runtime";
import { BrowserAuthCheckScreen } from "../auth/BrowserAuthCheckScreen";
import "../scenes/accounts";

const RootStack = createNativeStackNavigator({
  initialRouteName: nibloftAbout.fixtureRequested() ? "About" : "Home",
  screenOptions: { headerShown: false },
  screenLayout: ({ children }) => <ThemedStatusBar>{children}</ThemedStatusBar>,
  screens: {
    // iOS 26 goes back on a swipe that starts anywhere: a card dragged to the right would leave the workspace right after
    // signing in. The swipe from the left edge still goes back.
    Home: { screen: HomeScreen, linking: "", options: { fullScreenGestureEnabled: false } },
    OwnerSample: { screen: OwnerSampleScreen, linking: "owner-sample" },
    ...(__DEV__ ? { InkPrototype: { screen: InkPrototypeScreen, linking: "ink-prototype" } } : {}),
    DocumentInputPrototype: { screen: DocumentInputPrototypeScreen, if: useDocumentInputPrototype, linking: "debug/document-input" },
    DocumentProjectionPrototype: { screen: DocumentProjectionPrototypeScreen, if: useDocumentProjectionPrototype, linking: "debug/document-projection" },
    About: { screen: AboutScreen, linking: "about" },
    Account: { screen: AccountScreen, linking: "account/:section?" },
    Notifications: { screen: NotificationInbox, linking: "notifications" },
    ...(__DEV__ ? { ConnectionDebug: { screen: ConnectionDebugScreen, linking: "debug/connection" } } : {}),
    SignIn: { screen: SignInRoute, linking: "sign-in" },
  },
});

const Navigation = createStaticNavigation(RootStack);

/** `useLinkTo` and incoming URLs both read the path through this, so an alias behaves like the path it names. */
const withAliases = <Linking extends object>(linking: Linking) => ({
  ...linking,
  getStateFromPath: (path: string, options: Parameters<typeof getStateFromPath>[1]) => getStateFromPath(resolveAlias(path), options),
});

/** Takes the addresses of items (nibloft://item/WEB-12) out of what the router reads. */
const withItems = <Linking extends Pick<typeof authLinking, "getInitialURL" | "subscribe">>(linking: Linking, open: (address: string) => void) => ({
  ...linking,
  async getInitialURL() {
    const url = await linking.getInitialURL();
    const address = url && itemAddress(url);
    if (!address) return url;
    open(address);
    return undefined;
  },
  subscribe: (listener: (url: string) => void) =>
    linking.subscribe((url) => {
      const address = itemAddress(url);
      if (address) open(address);
      else listener(url);
    }),
});

function AccountNavigation({ fixtureScheme }: { fixtureScheme?: string }) {
  const { scheme } = useAccountPresentation();
  const { select, account } = useAccountPreferences();
  const { t } = useAccountPresentation();
  const navigation = useNavigationContainerRef<StaticParamList<typeof RootStack>>();
  const [ready, setReady] = useState(false);
  useEffect(startNotifications, []);
  useEffect(() => {
    if (!ready) return;
    return subscribeNotificationTaps((tap) => {
      if ("failure" in tap) {
        setNotificationNotice(tap);
        navigation.navigate("Notifications");
      } else if (acceptsNotificationLink(tap.account, tap.event.destination, connection.getSnapshot())) {
        select(tap.account);
        // As from the inbox: a row opens as an item of its database, and a comment beside its page.
        const { pageId, databaseId, ...about } = tap.event.destination;
        const threadId = "threadId" in about ? about.threadId : undefined;
        queueNotificationTarget({ account: tap.account, destination: { notice: { pageId, databaseId, threadId } } });
        navigation.navigate("Home");
      } else {
        setNotificationNotice({ failure: "wrongServer" });
        navigation.navigate("Notifications");
      }
    });
  }, [ready, select, navigation]);
  // An address with the key of an item isn't a screen: the window of its account opens it, as it opens a notification's page.
  const [item, setItem] = useState<string>();
  const [linking] = useState(() => withItems(withAliases(fixtureScheme ? { ...authLinking, prefixes: [fixtureScheme] } : authLinking), setItem));
  const current = account?.identity;
  useEffect(() => {
    if (!ready || !item) return;
    let to = current;
    if (!item.startsWith("/")) {
      const { profiles, accounts } = connection.getSnapshot();
      const found = dispatchLink(item, profiles, accounts);
      const candidates = found.kind === "account" ? [found.account] : found.kind === "ambiguous" ? found.accounts : [];
      to = candidates.find((candidate) => current && accountKey(candidate) === accountKey(current)) ?? candidates[0];
      if (!to && accounts.length) Alert.alert(t("page.notFound"), t("mobileItem.otherServer"));
    }
    // Signed out: it waits for the account that signs in.
    if (!to && item.startsWith("/")) return;
    setItem(undefined);
    if (!to) return;
    select(to);
    queueNotificationTarget({ account: to, destination: { item } });
    navigation.navigate("Home");
  }, [ready, item, current, select, navigation, t]);
  const base = scheme === "dark" ? DarkTheme : DefaultTheme;
  return (
    <Navigation
      ref={navigation}
      onReady={() => setReady(true)}
      linking={linking}
      theme={{
        ...base,
        colors: {
          ...base.colors,
          background: colors.background[scheme],
          card: colors.sidebarBackground[scheme],
          border: colors.separator[scheme],
          primary: colors.tint[scheme],
          text: colors.labelPrimary[scheme],
        },
      }}
    />
  );
}

export function MobileApp({ restoredAccount }: { restoredAccount?: string }) {
  return <MobileAppRoot restoredAccount={restoredAccount} />;
}

export function MobileAppRoot({ fixtureScheme, restoredAccount }: { fixtureScheme?: string; restoredAccount?: string }) {
  if (!fixtureScheme && nibloftCore.smokeRequested()) return <SmokeScreen />;
  if (studyInk.checkRequested()) return <InkPrototypeCheckScreen />;
  if (authSimulatorMode === "check") return <BrowserAuthCheckScreen />;

  return (
    <NavigationIndependentTree>
      <AccountProvider restoredAccount={restoredAccount}>
        <RecoveryPresenter>
          <TimerProvider>
            <AccountNavigation fixtureScheme={fixtureScheme} />
          </TimerProvider>
        </RecoveryPresenter>
      </AccountProvider>
    </NavigationIndependentTree>
  );
}

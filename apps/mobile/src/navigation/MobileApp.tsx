import { useEffect, useState } from "react";
import { TimerProvider } from "../plugins/timer/core/TimerProvider";
import { RecoveryPresenter } from "../account/recovery/RecoveryPresenter";
import { resolveAlias } from "./aliases";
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
import { startNotifications, subscribeNotificationTaps } from "../notifications/runtime";
import { BrowserAuthCheckScreen } from "../auth/BrowserAuthCheckScreen";
import "../scenes/accounts";

const RootStack = createNativeStackNavigator({
  initialRouteName: nibloftAbout.fixtureRequested() ? "About" : "Home",
  screenOptions: { headerShown: false },
  screenLayout: ({ children }) => <ThemedStatusBar>{children}</ThemedStatusBar>,
  screens: {
    Home: { screen: HomeScreen, linking: "" },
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

function AccountNavigation({ fixtureScheme }: { fixtureScheme?: string }) {
  const { scheme } = useAccountPresentation();
  const { select } = useAccountPreferences();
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
        queueNotificationTarget({ account: tap.account, destination: tap.event.destination });
        navigation.navigate("Home");
      } else {
        setNotificationNotice({ failure: "wrongServer" });
        navigation.navigate("Notifications");
      }
    });
  }, [ready, select, navigation]);
  const base = scheme === "dark" ? DarkTheme : DefaultTheme;
  return (
    <Navigation
      ref={navigation}
      onReady={() => setReady(true)}
      linking={withAliases(fixtureScheme ? { ...authLinking, prefixes: [fixtureScheme] } : authLinking)}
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

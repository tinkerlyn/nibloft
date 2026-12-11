import { TimerProvider } from "../plugins/timer/core/TimerProvider";
import { RecoveryPresenter } from "../account/recovery/RecoveryPresenter";
import { ThemedStatusBar } from "./ThemedStatusBar";
import { AccountProvider, useAccountPresentation } from "../account/preferences/AccountProvider";
import { AccountScreen } from "../account/preferences/AccountScreen";
import { colors } from "../design/tokens";
import { createStaticNavigation, DarkTheme, DefaultTheme, NavigationIndependentTree, useLinkTo, useNavigation } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { nibloftAbout } from "../../modules/nibloft-about";
import { nibloftCore } from "../../modules/nibloft-core";
import { studyInk } from "../../modules/study-ink";
import { AboutScreen } from "../about/AboutScreen";
import { ConnectionDebugScreen } from "../connection/debug/ConnectionDebugScreen";
import { DocumentProjectionPrototypeScreen, useDocumentProjectionPrototype } from "../document/DocumentProjectionPrototypeScreen";
import { DocumentInputPrototypeScreen, useDocumentInputPrototype } from "../document/input/DocumentInputPrototypeScreen";
import { HomeScreen } from "../home/HomeScreen";
import { OfflineSettings } from "../downloads/OfflineSettings";
import { InkPrototypeCheckScreen, InkPrototypeScreen } from "../ink/InkPrototypeScreen";
import { SmokeScreen } from "../smoke/SmokeScreen";
import { OwnerSampleScreen } from "../trial/sample/OwnerSampleScreen";
import { authLinking, authSimulatorMode, SignInRoute } from "../auth/mobileAuth";
import { BrowserAuthCheckScreen } from "../auth/BrowserAuthCheckScreen";

function OfflineRoute() {
  const navigation = useNavigation();
  const linkTo = useLinkTo();
  return <OfflineSettings goBack={() => (navigation.canGoBack() ? navigation.goBack() : linkTo("/"))} />;
}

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
    Account: { screen: AccountScreen, linking: "account" },
    Offline: { screen: OfflineRoute, linking: "offline" },
    ...(__DEV__ ? { ConnectionDebug: { screen: ConnectionDebugScreen, linking: "debug/connection" } } : {}),
    SignIn: { screen: SignInRoute, linking: "sign-in" },
  },
});

const Navigation = createStaticNavigation(RootStack);

function AccountNavigation({ fixtureScheme }: { fixtureScheme?: string }) {
  const { scheme } = useAccountPresentation();
  const base = scheme === "dark" ? DarkTheme : DefaultTheme;
  return (
    <Navigation
      linking={fixtureScheme ? { ...authLinking, prefixes: [fixtureScheme] } : authLinking}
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

export function MobileApp() {
  return <MobileAppRoot />;
}

export function MobileAppRoot({ fixtureScheme }: { fixtureScheme?: string }) {
  if (!fixtureScheme && nibloftCore.smokeRequested()) return <SmokeScreen />;
  if (studyInk.checkRequested()) return <InkPrototypeCheckScreen />;
  if (authSimulatorMode === "check") return <BrowserAuthCheckScreen />;

  return (
    <NavigationIndependentTree>
      <AccountProvider>
        <RecoveryPresenter>
          <TimerProvider>
            <AccountNavigation fixtureScheme={fixtureScheme} />
          </TimerProvider>
        </RecoveryPresenter>
      </AccountProvider>
    </NavigationIndependentTree>
  );
}

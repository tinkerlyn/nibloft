import { createStaticNavigation, NavigationIndependentTree } from "@react-navigation/native";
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
import { BrowserAuthCheckScreen } from "../auth/BrowserAuthCheckScreen";

const RootStack = createNativeStackNavigator({
  initialRouteName: nibloftAbout.fixtureRequested() ? "About" : "Home",
  screenOptions: { headerShown: false },
  screens: {
    Home: { screen: HomeScreen, linking: "" },
    OwnerSample: { screen: OwnerSampleScreen, linking: "owner-sample" },
    ...(__DEV__ ? { InkPrototype: { screen: InkPrototypeScreen, linking: "ink-prototype" } } : {}),
    DocumentInputPrototype: { screen: DocumentInputPrototypeScreen, if: useDocumentInputPrototype, linking: "debug/document-input" },
    DocumentProjectionPrototype: { screen: DocumentProjectionPrototypeScreen, if: useDocumentProjectionPrototype, linking: "debug/document-projection" },
    About: { screen: AboutScreen, linking: "about" },
    ...(__DEV__ ? { ConnectionDebug: { screen: ConnectionDebugScreen, linking: "debug/connection" } } : {}),
    SignIn: { screen: SignInRoute, linking: "sign-in" },
  },
});

const Navigation = createStaticNavigation(RootStack);

export function MobileApp() {
  if (nibloftCore.smokeRequested()) return <SmokeScreen />;
  if (studyInk.checkRequested()) return <InkPrototypeCheckScreen />;
  if (authSimulatorMode === "check") return <BrowserAuthCheckScreen />;

  return (
    <NavigationIndependentTree>
      <Navigation linking={authLinking} />
    </NavigationIndependentTree>
  );
}

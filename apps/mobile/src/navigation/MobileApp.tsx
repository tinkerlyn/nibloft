import { createStaticNavigation, NavigationIndependentTree } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { nibloftCore } from "../../modules/nibloft-core";
import { studyInk } from "../../modules/study-ink";
import { DocumentInputPrototypeScreen, useDocumentInputPrototype } from "../document/input/DocumentInputPrototypeScreen";
import { HomeScreen } from "../home/HomeScreen";
import { InkPrototypeCheckScreen, InkPrototypeScreen } from "../ink/InkPrototypeScreen";
import { SmokeScreen } from "../smoke/SmokeScreen";

const RootStack = createNativeStackNavigator({
  screenOptions: { headerShown: false },
  screens: {
    Home: { screen: HomeScreen, linking: "" },
    ...(__DEV__ ? { InkPrototype: { screen: InkPrototypeScreen, linking: "ink-prototype" } } : {}),
    DocumentInputPrototype: { screen: DocumentInputPrototypeScreen, if: useDocumentInputPrototype, linking: "debug/document-input" },
  },
});

const Navigation = createStaticNavigation(RootStack);

export function MobileApp() {
  if (nibloftCore.smokeRequested()) return <SmokeScreen />;
  if (studyInk.checkRequested()) return <InkPrototypeCheckScreen />;

  return (
    <NavigationIndependentTree>
      <Navigation linking={{ prefixes: ["nibloft://"] }} />
    </NavigationIndependentTree>
  );
}

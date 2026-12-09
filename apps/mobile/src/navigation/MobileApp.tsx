import { createStaticNavigation, NavigationIndependentTree } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { nibloftCore } from "../../modules/nibloft-core";
import { HomeScreen } from "../home/HomeScreen";
import { studyInk } from "../../modules/study-ink";
import { InkPrototypeCheckScreen, InkPrototypeScreen } from "../ink/InkPrototypeScreen";
import { SmokeScreen } from "../smoke/SmokeScreen";

const RootStack = createNativeStackNavigator({
  screenOptions: { headerShown: false },
  screens: { Home: { screen: HomeScreen, linking: "" }, ...(__DEV__ ? { InkPrototype: { screen: InkPrototypeScreen, linking: "ink-prototype" } } : {}) },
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

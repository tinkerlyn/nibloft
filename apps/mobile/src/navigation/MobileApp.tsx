import { createStaticNavigation, NavigationIndependentTree } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { nibloftCore } from "../../modules/nibloft-core";
import { HomeScreen } from "../home/HomeScreen";
import { SmokeScreen } from "../smoke/SmokeScreen";

const RootStack = createNativeStackNavigator({
  screenOptions: { headerShown: false },
  screens: { Home: { screen: HomeScreen, linking: "" } },
});

const Navigation = createStaticNavigation(RootStack);

export function MobileApp() {
  if (nibloftCore.smokeRequested()) return <SmokeScreen />;

  return (
    <NavigationIndependentTree>
      <Navigation linking={{ prefixes: ["nibloft://"] }} />
    </NavigationIndependentTree>
  );
}

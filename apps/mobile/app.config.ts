import type { ExpoConfig } from "expo/config";
import { buildSource } from "./scripts/build-source.cjs";

const appleTeamId = process.env.NIBLOFT_APPLE_TEAM_ID;

export default {
  name: "Nibloft",
  slug: "nibloft",
  version: "0.1.0",
  platforms: ["ios"],
  scheme: "nibloft",
  orientation: "default",
  userInterfaceStyle: "automatic",
  extra: { appSource: buildSource(process.env) },
  ios: {
    bundleIdentifier: process.env.NIBLOFT_IOS_BUNDLE_ID || "dev.nibloft.ipad",
    buildNumber: process.env.NIBLOFT_IOS_BUILD_NUMBER || "1",
    ...(appleTeamId ? { appleTeamId } : {}),
    supportsTablet: true,
    isTabletOnly: true,
    requireFullScreen: false,
  },
  plugins: [["expo-build-properties", { ios: { deploymentTarget: "26.0" } }], ["expo-sqlite", { enableFTS: true }], "./plugins/with-ipad.cjs"],
} satisfies ExpoConfig;

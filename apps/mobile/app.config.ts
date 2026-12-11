import type { ExpoConfig } from "expo/config";
import privacyManifests from "./release/privacy-manifest.json";
import usageStrings from "./release/usage-strings.json";
import { buildSource } from "./scripts/build-source.cjs";
import { checkReleaseAuth } from "./scripts/release-auth.cjs";

if (process.env.NODE_ENV === "production") checkReleaseAuth(process.env, true);

const appleTeamId = process.env.NIBLOFT_APPLE_TEAM_ID;
const associatedDomain = process.env.NIBLOFT_IOS_ASSOCIATED_DOMAINS?.trim();
if (associatedDomain && associatedDomain !== "nibloft.com") {
  throw new Error("NIBLOFT_IOS_ASSOCIATED_DOMAINS must be nibloft.com for the installed iPad callback.");
}

export default {
  name: "Nibloft",
  slug: "nibloft",
  version: "0.1.0",
  platforms: ["ios"],
  scheme: "nibloft",
  orientation: "default",
  userInterfaceStyle: "automatic",
  locales: usageStrings,
  extra: { appSource: buildSource(process.env) },
  ios: {
    bundleIdentifier: process.env.NIBLOFT_IOS_BUNDLE_ID || "dev.nibloft.ipad",
    buildNumber: process.env.NIBLOFT_IOS_BUILD_NUMBER || "1",
    ...(appleTeamId ? { appleTeamId } : {}),
    infoPlist: {
      ...usageStrings.en,
      CFBundleLocalizations: Object.keys(usageStrings),
      ITSAppUsesNonExemptEncryption: false,
    },
    privacyManifests,
    supportsTablet: true,
    isTabletOnly: true,
    requireFullScreen: false,
    ...(associatedDomain ? { associatedDomains: [`webcredentials:${associatedDomain}`, `applinks:${associatedDomain}`] } : {}),
  },
  plugins: [["expo-build-properties", { ios: { deploymentTarget: "26.0" } }], ["expo-sqlite", { enableFTS: true }], "./plugins/with-ipad.cjs"],
} satisfies ExpoConfig;

import type { ExpoConfig } from "expo/config";
import manifest from "./package.json";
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

// Extra password AutoFill domains, such as app.nibloft.com for the hosted sign-in form. None unless listed: a build may
// only claim domains whose apple-app-site-association names it.
const webCredentialList: string = process.env.NIBLOFT_IOS_WEBCREDENTIALS_DOMAINS ?? "";
const webCredentialDomains = webCredentialList
  .split(",")
  .map((domain) => domain.trim().toLowerCase())
  .filter(Boolean);
for (const domain of webCredentialDomains) {
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error(`NIBLOFT_IOS_WEBCREDENTIALS_DOMAINS lists an invalid host name: ${domain}`);
  }
}
const associatedDomains: string[] = [
  ...(associatedDomain ? [`webcredentials:${associatedDomain}`, `applinks:${associatedDomain}`] : []),
  ...webCredentialDomains.filter((domain) => domain !== associatedDomain).map((domain) => `webcredentials:${domain}`),
];
const bundleIdentifier = process.env.NIBLOFT_IOS_BUNDLE_ID || "dev.nibloft.ipad";
// Opens the Document input prototype and its scripted check in a Release build, to measure input on an iPad.
const documentInputPrototype = process.env.NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE === "true";
if (documentInputPrototype && bundleIdentifier === "com.nibloft.app") {
  throw new Error("NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE is for measuring builds. Use another NIBLOFT_IOS_BUNDLE_ID than the App Store one.");
}
// Lets a Release build edit Documents on a loopback server, for the editor's simulator check (src/document/edit/gate.ts).
const documentEditorCheck = process.env.NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK === "true";
if (documentEditorCheck && bundleIdentifier === "com.nibloft.app") {
  throw new Error("NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK is for checking builds. Use another NIBLOFT_IOS_BUNDLE_ID than the App Store one.");
}
const relayOrigin = process.env.NIBLOFT_PUSH_RELAY_ORIGIN?.trim();
const topic = process.env.NIBLOFT_PUSH_APNS_TOPIC?.trim();
const environment = process.env.NIBLOFT_PUSH_APNS_ENVIRONMENT?.trim();
const push = relayOrigin && topic && environment ? { relayOrigin, topic, environment } : undefined;
if (relayOrigin || topic || environment) {
  const origin = relayOrigin && new URL(relayOrigin);
  if (
    !push ||
    !origin ||
    origin.protocol !== "https:" ||
    origin.origin !== relayOrigin ||
    topic !== bundleIdentifier ||
    (environment !== "sandbox" && environment !== "production")
  ) {
    throw new Error("Set a canonical HTTPS NIBLOFT_PUSH_RELAY_ORIGIN, a matching NIBLOFT_PUSH_APNS_TOPIC and a valid NIBLOFT_PUSH_APNS_ENVIRONMENT.");
  }
}

export default {
  name: "Nibloft",
  slug: "nibloft",
  owner: "bpari-dev",
  version: manifest.version,
  platforms: ["ios"],
  scheme: "nibloft",
  orientation: "default",
  userInterfaceStyle: "automatic",
  locales: usageStrings,
  extra: {
    appSource: buildSource(process.env),
    ...(push && { push }),
    ...(documentInputPrototype && { documentInputPrototype }),
    ...(documentEditorCheck && { documentEditorCheck }),
    eas: { projectId: "24abf76e-158a-41bd-b253-bb47f3bdfabc" },
  },
  ios: {
    icon: "./assets/icon.png",
    bundleIdentifier,
    ...(push && { entitlements: { "aps-environment": environment === "sandbox" ? "development" : "production" } }),
    buildNumber: process.env.NIBLOFT_IOS_BUILD_NUMBER || "1",
    ...(appleTeamId ? { appleTeamId } : {}),
    infoPlist: {
      ...usageStrings.en,
      ...(push && { UIBackgroundModes: ["remote-notification"] }),
      CFBundleLocalizations: Object.keys(usageStrings),
      ITSAppUsesNonExemptEncryption: false,
    },
    privacyManifests,
    supportsTablet: true,
    isTabletOnly: true,
    requireFullScreen: false,
    ...(associatedDomains.length ? { associatedDomains } : {}),
  },
  plugins: [["expo-build-properties", { ios: { deploymentTarget: "26.0" } }], ["expo-sqlite", { enableFTS: true }], "./plugins/with-ipad.cjs"],
} satisfies ExpoConfig;

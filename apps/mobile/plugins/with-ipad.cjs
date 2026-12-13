/* eslint-disable @typescript-eslint/no-require-imports -- Loaded as CommonJS by Expo. */
const { withAppDelegate, withInfoPlist, withXcodeProject } = require("expo/config-plugins");

module.exports = function withIpad(config) {
  config = withInfoPlist(config, (config) => {
    const manifest = config.modResults.UIApplicationSceneManifest;
    if (!manifest?.UISceneConfigurations?.UIWindowSceneSessionRoleApplication?.length) {
      // EAS CLI reads entitlements through an introspection pass without Expo's Info.plist template.
      if (config.modRequest.introspect) return config;
      throw new Error("Expected the SDK 58 Expo scene configuration.");
    }
    manifest.UIApplicationSupportsMultipleScenes = true;
    manifest.UISceneConfigurations.UIWindowSceneSessionRoleApplication[0].UISceneDelegateClassName = "NibloftSceneDelegate";
    if (config.ios?.associatedDomains?.includes("webcredentials:nibloft.com")) {
      config.modResults.NibloftClaimedAuthRedirect = "https://nibloft.com/ipad/callback";
    } else {
      delete config.modResults.NibloftClaimedAuthRedirect;
    }
    return config;
  });

  config = withAppDelegate(config, (config) => {
    // Debug uses Metro unless this particular app build contains embedded bytecode.
    const marker = '    if let embedded = Bundle.main.url(forResource: "main", withExtension: "jsbundle")';
    const source = config.modResults.contents;
    const metro = "    return RCTBundleURLProvider.sharedSettings().jsBundleURL(";
    if (!source.includes(marker)) {
      if (!source.includes(metro)) throw new Error("Expo's Debug bundle URL template changed.");
      config.modResults.contents = source.replace(metro, marker + " { return embedded }\n" + metro);
    }
    return config;
  });

  return withXcodeProject(config, (config) => {
    const phases = config.modResults.hash.project.objects.PBXShellScriptBuildPhase;
    const bundle = Object.values(phases).find((phase) => phase.name === '"Bundle React Native code and images"');
    // Expo skips all Debug bundles by default, before React Native can honor FORCE_BUNDLING.
    const skipDebug = String.raw`if [[ \"$CONFIGURATION\" = *Debug* ]]; then`;
    const skipMetro = String.raw`if [[ \"$CONFIGURATION\" = *Debug* && -z \"$FORCE_BUNDLING\" ]]; then`;
    if (!bundle?.shellScript.includes(skipMetro)) {
      if (!bundle?.shellScript.includes(skipDebug)) throw new Error("Expo's Debug bundling phase changed.");
      bundle.shellScript = bundle.shellScript.replace(skipDebug, skipMetro);
    }
    // This phase also runs for Metro Debug builds. Generate before React Native can skip JS embedding.
    const notices = JSON.stringify(
      '"$NODE_BINARY" "$PROJECT_ROOT/scripts/notices.mjs" --bundle-dir "$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH" || exit $?\n\n',
    ).slice(1, -1);
    if (!bundle.shellScript.includes(notices)) {
      bundle.shellScript = bundle.shellScript.replace(skipMetro, () => notices + skipMetro);
    }
    return config;
  });
};

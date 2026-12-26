# Nibloft for iPad

Expo SDK 58 and React Native 0.88 run on the New Architecture with Hermes. The app targets iPadOS 26.0 and uses native React Native and Swift views.

## Local development

Install from the repo root with `pnpm install --frozen-lockfile`. Use Node 22.16 or newer in the Node 22 line, or Node 24.3 or newer in the Node 24 line, and the workspace version of pnpm. Native builds use Xcode 26.5, CocoaPods and an iPadOS 26 simulator. Open the Simulator runtime through Xcode settings if you need to install it.

Run these from `apps/mobile`, or prefix each script name with `pnpm --filter @nibloft/mobile` from the repo root.

| Command | Result |
| --- | --- |
| `pnpm test` | Checks the notices inventory against the JS dependency closure and reviewed pod list, then runs Vitest on macOS and Linux. |
| `pnpm typecheck` | Checks the app, modules and tests in strict mode. |
| `pnpm ios:prebuild` | Generates the iOS workspace and installs CocoaPods dependencies. Rerun after changing native modules, packages or Expo config. |
| `pnpm ios:debug 'iPad Air 11-inch (M4)'` | Builds Debug, starts Metro and launches on the specified simulator. |
| `pnpm ios:embedded:debug` | Builds Debug with embedded development-mode Hermes bytecode. |
| `pnpm ios:embedded:release` | Builds Release with embedded production-mode Hermes bytecode. |
| `pnpm ios:smoke` | Builds and launches embedded Release, asserts the results and writes `.ios-build/smoke-result.json`. |
| `pnpm ios:runtime-tests` | Runs the portable corpus under Node and embedded Release Hermes, and writes `.ios-build/runtime-result.json`. |
| `pnpm notices` | Generates legal resources in `legal/dist/`. See the [mobile notices workflow](legal/README.md). |
| `pnpm ios:about-check` | Builds embedded Release with a fixture source archive and verifies both source offers and the offline legal resources in `.ios-build/about-result.json`. |

`NIBLOFT_SIMULATOR_UDID` selects the exact simulator for `ios:smoke`, `ios:runtime-tests` and `ios:about-check`. By default the script selects the iPad Air 11-inch (M4) on the latest installed iPadOS 26 runtime. It boots and installs on that device only. Both embedded builds print the `.app` path and check that the bundle is Hermes bytecode and contains one React, React Native and Yjs package root. The same graph check rejects DOM and Node-only dependencies. See the [runtime corpus and results](docs/runtime-compatibility.md). Metro runs briefly to produce each embedded bundle. A running Metro server is unnecessary when launching these apps.

Component and native integration coverage runs on the simulator. The Linux Vitest suite exercises pure TypeScript logic without loading React Native. Fixtures for page contracts live in `test/fixtures/page-types/`.

## Native generation and signing

Expo prebuild owns the native project. `app.config.ts` controls iPad-only device targeting, the deployment target and access to all orientations and iPad multitasking. The local config plugin enables multiple UIKit scenes using Expo's scene delegate and selects the embedded bundle when it is present in Debug. CocoaPods autolinks Swift modules and configures FTS5 through the Expo SQLite plugin. These inputs regenerate the native workspace, so `ios/` is ignored. For a fresh regeneration run `pnpm exec expo prebuild --clean --platform ios --no-install` followed by `pnpm ios:prebuild`.

`NIBLOFT_IOS_BUNDLE_ID` overrides the simulator default of `dev.nibloft.ipad`. Set `NIBLOFT_APPLE_TEAM_ID` when you have a team for device signing. The simulator build scripts disable signing. Keep personal signing values and material outside the checkout. `NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE=true` makes a Release build for measuring text input on an iPad; see [the document input bridge](src/document/input/README.md#physical-ipad). [Expo SDK 58](https://expo.dev/changelog/sdk-58) · [Expo build properties](https://docs.expo.dev/versions/v58.0.0/sdk/build-properties/)

## Release evidence

- [Privacy labels](release/privacy-labels.md) maps App Store data types to the hosted app and relay code. [Native privacy evidence](release/native-privacy.md) explains the app manifest and records the SDK audit. Expo turns [the manifest input](release/privacy-manifest.json) into the app's `PrivacyInfo.xcprivacy`.
- [Export compliance](release/encryption.md) explains the `ITSAppUsesNonExemptEncryption` setting and records the reviewed dependency graph.
- [Review notes](release/review-notes.md) describe sign-in, deletion, sharing, offline use and the prompts displayed to reviewers. [Usage strings](release/usage-strings.json) supplies the translations for iPadOS.

Run `pnpm --filter @nibloft/mobile release:check` after a frozen install. It runs offline, exports the iOS Metro graph to a temporary directory, and compares it with the generated notices and reviewed CocoaPods snapshot. Add `--network` to check the About source URL without credentials. On macOS, use `--ios-dir /path/to/ios` for the generated plists and, when pods are installed, the real CocoaPods lock and SDK archives. Add `--app /path/to/Nibloft.app` to compare the shipped plist, manifest, localized prompts and notice resources.

Use `--final` for submission. It fails while review placeholders, privacy questions, the [known Hermes point](release/native-privacy.md#known-point-hermes-without-a-manifest-and-signature) or release inputs remain unresolved. Supply the demo credentials privately in App Store Connect. The default About source link also needs a public destination. It returned HTTP 404 without credentials during release verification. See the [Corresponding Source workflow](legal/README.md) for the public archive and matching build settings.

## Extending the app

- Export a screen from your `src/<feature>/` directory. The integrator registers it and its link path in `src/navigation/MobileApp.tsx`. React Navigation gives us a central typed route table with explicit link paths. The workspace can mount a navigator inside its persistent sidebar and toolbar layout, and hold independent state for the inspector, focus mode and a second pane. Each UIKit scene mounts a separate React root. When adding links to specific pages, scope link delivery and any persisted navigation state to the intended scene.
- Add a local module under `modules/<name>/` using `modules/nibloft-core/` as the pattern. Include an `expo-module.config.json` listing the public Swift module class, a podspec and Swift sources in `ios/`, and a typed TypeScript wrapper using `requireNativeModule`. Expo scans `modules/` during prebuild and CocoaPods installation, so module creation needs no shared registration. An entitlement or third-party dependency still goes through the integrator. [Expo local modules](https://docs.expo.dev/modules/get-started/)
- Have the integrator add dependencies with `pnpm --filter @nibloft/mobile exec expo install <package>` for Expo-managed packages and `pnpm --filter @nibloft/mobile add <package>` otherwise. Keep `yjs` aligned with the web package. Expo's Metro config handles pnpm and package exports. A scoped resolver handles the workspace sources' relative `.js` specifiers and directs Yjs's lib0 entropy call to Expo Crypto. F02 owns the wider runtime compatibility checks. [Expo monorepos](https://docs.expo.dev/guides/monorepos/)

## What the simulator checks

The Release smoke screen opens an in-memory SQLite database, creates an FTS5 table, asserts a `MATCH` result, and calls the Swift module. It also writes and reads back a temporary file in Application Support using `NSFileProtectionCompleteUntilFirstUserAuthentication` and queries both Foundation metadata APIs for the effective class. The runner requires the reported class to match the requested class. A signed iPad build is needed to verify the effective class on-device, hardware-backed encryption, and access before first unlock. Later storage code needs to apply protection to its own files, including database sidecars. [Expo SQLite](https://docs.expo.dev/versions/v58.0.0/sdk/sqlite/) · [Apple file protection](https://developer.apple.com/documentation/uikit/encrypting-your-app-s-files)

The runner exercises two real sizes by resizing the UIKit window in the simulator and checking its root view's native layout measurements against the same 760-point breakpoint. This exercises the app's layout under different window bounds. System window controls and Stage Manager gestures are separate integration checks. The smoke launch flag is recognized on simulators only.

The iPad workflow runs on demand: start it by hand from the Actions tab, or add the `ipad-ci` label to a pull request. It does not run on every push, because macOS runner minutes cost ten times Linux minutes. Run the same checks locally before asking for review. It uses GitHub's Apple-silicon `macos-26` image and selects its Xcode 26.5. GitHub lists iPadOS 26.5 and the iPad Air 11-inch (M4) on that image. The job publishes the JSON as an Actions artifact and is independent of the existing Linux CI and Docker image jobs. [GitHub runner inventory](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md)

The Docker build excludes `apps/mobile` from its context. The workspace overrides remove Drizzle's unused Expo SQLite peer from the server's install graph and remove Expo's DOM WebView from the mobile install. The native autolinker also excludes that WebView.

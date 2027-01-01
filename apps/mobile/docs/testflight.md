# TestFlight build on the Mac

How TestFlight builds are made without GitHub Actions. The route dates from the first build (0.1.0, build 2,
13 December 2026) and has been used for every build since. The release tags record which build carries a release:
`pnpm release status` shows the last one, and App Store Connect has them all (see [Checking a build](#checking-a-build)).

The bundle is `com.nibloft.app`. `<team id>` and `<app id>` below stand for the Apple team and the app in App Store Connect; the
`testflight` profiles in `eas.json` name both.

## Settings

Every step that reads the Expo config needs these variables, `eas submit` included. Without them it falls back to
`dev.nibloft.ipad`, and `eas submit` then registers that identifier and creates an App Store Connect app for it.

```sh
export NIBLOFT_IOS_BUNDLE_ID=com.nibloft.app NIBLOFT_APPLE_TEAM_ID=<team id> \
  NIBLOFT_IOS_ASSOCIATED_DOMAINS=nibloft.com NIBLOFT_IOS_WEBCREDENTIALS_DOMAINS=app.nibloft.com \
  EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false \
  NIBLOFT_IOS_BUILD_NUMBER=<next build number> \
  NIBLOFT_APP_SOURCE_SHA="$(git rev-parse HEAD)"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
```

The build number must be higher than every build App Store Connect already has for the version; look it up before
you start (see [Checking a build](#checking-a-build)). The version comes from `package.json`.

`NIBLOFT_APP_SOURCE_SHA` is the full SHA of the commit being built: with it the About screen links the source of exactly
that commit, without it the repository (`scripts/build-source.cjs`). Export it in the checkout you build from, with that
commit checked out and no changes. In the scratch copy used for `eas credentials`, which is not a git repository, keep the
value exported before.

### Push notifications

The settings above make a build **without** push: the app then says "This build has no push notifications" in its settings, and its
inbox works as usual. Every build up to 20 was made like this. A build with push needs more:

- a running [push relay](../../push-relay/docs/runbook.md) and these three variables in every step, all of them or none:

  | Variable | Value |
  | --- | --- |
  | `NIBLOFT_PUSH_RELAY_ORIGIN` | the relay's address, `https://` and the host name only |
  | `NIBLOFT_PUSH_APNS_TOPIC` | the bundle, the same as `NIBLOFT_IOS_BUNDLE_ID` |
  | `NIBLOFT_PUSH_APNS_ENVIRONMENT` | `production` for TestFlight and the App Store, `sandbox` for development builds |

- the **Push Notifications** capability on the App ID at Apple;
- a **new provisioning profile**, made after that and with `aps-environment` in it. The one used so far doesn't have it, and the
  export would fail with it. Look at the entitlements of the exported app as described under
  [Export](#export-sign-with-the-local-distribution-certificate-not-cloud-signing): `aps-environment` must be `production`.

A server sends pushes only if `MOBILE_PUSH_RELAY_ORIGIN` names the same relay.

### pnpm and the locale

`pnpm` must be on `PATH` for Xcode's bundling phase, because it generates the licence notices. Shells started by
scripts and agents often lack it even when an interactive terminal has it. Put a shim first on `PATH` if needed:

```sh
printf '#!/bin/sh\nexec npx -y pnpm@10.28.0 "$@"\n' > "$SCRATCH/bin/pnpm" && chmod +x "$SCRATCH/bin/pnpm"
export PATH="$SCRATCH/bin:$PATH"
```

The UTF-8 locale is for `pod install`: in a non-interactive shell without it, CocoaPods (on Ruby 4) crashes while
normalising Unicode in a string it read as ASCII-8BIT.

## Build

`eas build --local` (eas-cli 28.3.1) failed with Xcode 26.5 at the archive step, three times. The error said the EAS-managed App Store profile
"does not support the Associated Domains capability", although that profile does contain it. Archive with Xcode instead:

```sh
cd apps/mobile
NODE_ENV=production npx expo prebuild --platform ios --no-install && (cd ios && pod install)
cd ios
NODE_ENV=production xcodebuild -workspace Nibloft.xcworkspace -scheme Nibloft -configuration Release \
  -destination generic/platform=iOS -archivePath "$SCRATCH/Nibloft.xcarchive" -derivedDataPath "$SCRATCH/dd" \
  -allowProvisioningUpdates CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM="$NIBLOFT_APPLE_TEAM_ID" archive
```

A derived-data path of its own keeps the build's intermediate files (several gigabytes) in one folder you can delete
afterwards. Check `CFBundleVersion` in the archived app's `Info.plist` before going on.

Look at the app's icon as well, before you upload anything. Builds 2 to 19 went out with a blank white one, because the
configuration named none, and no step fails for that. The icon is `apps/mobile/assets/icon.png`, named as `icon` in `app.config.ts`.
Xcode puts the iPad's size of it into the app; this should show the Nibloft logo:

```sh
sips -s format png "$SCRATCH/Nibloft.xcarchive/Products/Applications/Nibloft.app/AppIcon76x76@2x~ipad.png" --out "$SCRATCH/icon.png"
open "$SCRATCH/icon.png"
```

Then run the release check on the archived app, from `apps/mobile` with the settings above exported:

```sh
pnpm release:check --app "$SCRATCH/Nibloft.xcarchive/Products/Applications/Nibloft.app"
```

Among other things it fails when the app embeds a check build's switches (`documentEditorCheck`,
`documentInputPrototype` in `EXConstants.bundle/app.config`). Xcode writes that file from the environment of the build,
so a shell that still has `NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK` or `NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE` set would put
them into an App Store build. Do not export an archive that fails it.

A check that passes still prints one line that starts with "KNOWN POINT, not a pass": Hermes ships without its own privacy
manifest and publisher signature. Its last line then reads "Release evidence passed for … except for the known point above:
Hermes." That is expected, and the command succeeds.
[native-privacy.md](../release/native-privacy.md#known-point-hermes-without-a-manifest-and-signature)
has the reasons. Not acceptable: a run that ends with "Release check:" and an error, a known point that names anything but
Hermes, or a line about Hermes that says the version or the archive's SHA-256 is not the reviewed one. The last means that
Hermes changed: review it again there, and don't adjust the recorded values just to make the check pass.

`apps/mobile/ios` is generated by the prebuild and ignored by git. It is not kept: delete it once the build is uploaded, and
let the next build generate it again. The archive in `$SCRATCH` is all the export needs.

## Export: sign with the local distribution certificate, not cloud signing

Do not export with `signingStyle` `automatic`. Xcode's cloud-managed distribution signing writes each framework's
designated requirement with the certificate name in decomposed Unicode (a letter with an accent as two characters, such as
`a` + U+0301), while the certificate itself has it composed (U+00E1). The frameworks then fail
`codesign --verify --strict`, and App Store Connect rejects the upload after processing with ITMS-90035 "Invalid
Signature" (build 1). `eas submit` still reports success; the rejection appears only in the upload's state and in Apple's email.

Export with the EAS-managed distribution certificate and profile instead.

1. **Download them** with `eas credentials -p ios` → credentials.json → Download, in a scratch copy of `apps/mobile`
   (`app.config.ts`, `package.json`, `eas.json`, `assets/`, `release/`, `scripts/`, `plugins/` and a symlink to
   `node_modules`) with the settings above exported. Answer the "log in to your Apple account?" question with `n` alone: a following
   Enter is read by the next menu and opens Build Credentials. That submenu has Delete entries next to the ones you
   might be aiming for, so when you drive the menu from a script, read the highlighted (`❯`) line before every Enter
   rather than sending a fixed sequence of arrow keys. Never delete or revoke a certificate or profile.

   Because the scratch copy is not a git repository, EAS ends with "git status -s -uall exited with non-zero code:
   128" after writing `credentials.json` and the files under `credentials/ios/`. That is harmless. The menu doesn't end
   there: it waits at "Press any key to continue...". Check that the files are there, then end it with Ctrl+C. A script that
   drives the menu has to stop it too, or it waits for ever.

2. **Import the p12** into a temporary keychain and put that keychain on the search list:

   ```sh
   security create-keychain -p "$KC_PASSWORD" "$KC" && security unlock-keychain -p "$KC_PASSWORD" "$KC"
   security import credentials/ios/dist-cert.p12 -k "$KC" -P "$P12_PASSWORD" -T /usr/bin/codesign
   security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASSWORD" "$KC"
   security list-keychains -d user -s "$KC" login.keychain-db
   security find-identity -v -p codesigning "$KC"   # SHA-1 of the certificate
   ```

3. **Install the profile** as `<UUID>.mobileprovision` in `~/Library/Developer/Xcode/UserData/Provisioning Profiles`.
   Read the UUID and the expiry date with `security cms -D -i profile.mobileprovision`.

4. **Export** with an options plist that has `method` `app-store-connect`, `signingStyle` `manual`,
   `signingCertificate` set to the certificate's SHA-1 and `provisioningProfiles` mapping `com.nibloft.app` to the
   profile's **UUID**:

   ```sh
   xcodebuild -exportArchive -archivePath "$SCRATCH/Nibloft.xcarchive" -exportPath "$SCRATCH/export" \
     -exportOptionsPlist ExportOptions.plist
   ```

The folder also holds Xcode's own "iOS Team Store Provisioning Profile: com.nibloft.app", and it can hold copies of
older EAS profiles left by earlier builds: EAS names every profile after the bundle and the date it was made, and a
regenerated profile gets a new UUID. Map the profile by UUID, not by name, delete the copy when you are done, and check
which profile actually went into the app. Check the signatures too, before uploading:

```sh
cd "$(mktemp -d)" && unzip -q "$SCRATCH/export/Nibloft.ipa"
for f in Payload/Nibloft.app Payload/Nibloft.app/Frameworks/*.framework; do codesign --verify --strict "$f"; done
security cms -D -i Payload/Nibloft.app/embedded.mobileprovision | plutil -extract UUID raw -
codesign -d --entitlements - Payload/Nibloft.app   # associated domains as above
```

Then delete the temporary keychain (`security delete-keychain "$KC"`, which also takes it off the search list), the
downloaded credentials and the copied profile.

## Upload

```sh
npx eas-cli@28.3.1 submit --platform ios --profile testflight --path "$SCRATCH/export/Nibloft.ipa" --non-interactive
```

Run it from `apps/mobile` with the settings above exported. The `testflight` submit profile names the App Store Connect
app (`ascAppId`), so `eas submit` uploads to it and does not create one. It uses the EAS-managed App Store Connect API
key of the team. "Proceeding with outdated version" about eas-cli is harmless.

"Team (Expo)" has access to all builds, so a new build reaches it by itself once processed; it can take a few more
minutes than the processing. Builds for "Occasional builds" are added by hand (see [RELEASING.md](../../../docs/RELEASING.md#the-ipad-app)).
Internal testers see the app in TestFlight only after accepting its invitation email (state `INVITED` until then).

## Checking a build

`eas submit` reports success when the upload is done, not when Apple has accepted it. Follow processing through App
Store Connect's iris API, using `@expo/apple-utils` (a dependency of eas-cli) with EAS's saved Apple session:
`Auth.loginAsync({ username }, { teamId })`, then `getRequestClient().get(url)`. Without a TTY, `loginAsync` needs the
username passed in.

When the saved session has expired, `loginAsync` signs in again with the password that EAS stored in the Mac's Keychain.
So far this has needed no two-factor code. Apple may still ask for one, and then the account's owner has to be
there. The first attempt can fail with "The first argument must be of type string or an instance of Buffer…
Received undefined", while the same call works about a minute later. If you see that error, try once more before looking
for another cause.

- Give the client full URLs, `https://appstoreconnect.apple.com/iris/v1/...`. A bare `/v1/...` path goes to
  `localhost:80`.
- `GET /v1/builds?filter[app]=<app id>&sort=-uploadedDate` lists the builds with their `processingState`
  (`PROCESSING`, then `VALID`). A new build can be missing from this list until Apple has finished processing it; until
  then only its record in `buildUploads` shows it, as `PROCESSING`. Processing usually takes 2 to 9 minutes, but has
  taken about 25, so a long wait alone is not a fault.
- `GET /v1/apps/<app id>/buildUploads` has each upload's errors and warnings, such as ITMS-90035. Every upload also
  leaves a record in `AWAITING_UPLOAD` without a date. Sorted by `-uploadedDate`, those come first and can fill the whole
  page: use a high `limit` and keep only the records that have an `uploadedDate`.
- `GET /v1/builds/<id>/buildBetaDetail` gives the internal and external beta state (`IN_BETA_TESTING`,
  `READY_FOR_BETA_TESTING`); an include of it on the builds list can come back empty.
- `GET /v1/betaGroups/<group id>/builds` lists a group's builds. `GET /v1/builds/<id>/betaGroups` is refused (403).
- `POST /v1/betaGroups/<group id>/relationships/builds` with the body `{"data":[{"type":"builds","id":"<build id>"}]}`
  adds a build to a group such as "Occasional builds". It answers 204; read the group back to confirm.

Since build 6 Apple has warned with ITMS-90725 that from April 2027 uploads must be built with the iOS 27 SDK (Xcode 27).
Until then the warning does not stop the build.

## Sign-in callback

`nibloft.com` serves the association file and `/ipad/callback`, as [callback-site/README.md](../callback-site/README.md)
describes. Its hosting is managed outside this repository. Publish a new association file there if the team or bundle
identifier ever changes (`callback-site/render-association.mjs` makes one).

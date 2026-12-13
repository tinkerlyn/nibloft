# TestFlight build on the Mac

How the first TestFlight build (0.1.0, build 2, 13 December 2026) was made without GitHub Actions. App Store Connect app
`6846831630`, bundle `com.nibloft.app`, team `9S24SW2P8H`.

## Settings

Every step that reads the Expo config needs these variables, `eas submit` included. Without them it falls back to
`dev.nibloft.ipad`, and `eas submit` then registers that identifier and creates an App Store Connect app for it.

```sh
export NIBLOFT_IOS_BUNDLE_ID=com.nibloft.app NIBLOFT_APPLE_TEAM_ID=9S24SW2P8H \
  NIBLOFT_IOS_ASSOCIATED_DOMAINS=nibloft.com NIBLOFT_IOS_WEBCREDENTIALS_DOMAINS=app.nibloft.com \
  EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false \
  NIBLOFT_IOS_BUILD_NUMBER=<next build number>
```

`pnpm` must be on `PATH` for Xcode's bundling phase, because it generates the licence notices.

## Build

`eas build --local` (eas-cli 28.3.1) failed with Xcode 26.5 at the archive step, three times. The error said the EAS-managed App Store profile
"does not support the Associated Domains capability", although that profile does contain it. Archive with Xcode instead:

```sh
cd apps/mobile
NODE_ENV=production npx expo prebuild --platform ios --no-install && (cd ios && pod install)
cd ios
xcodebuild -workspace Nibloft.xcworkspace -scheme Nibloft -configuration Release -destination generic/platform=iOS \
  -archivePath ../.ios-build/Nibloft.xcarchive -allowProvisioningUpdates \
  CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM=9S24SW2P8H archive
```

## Export: sign with the local distribution certificate, not cloud signing

Do not export with `signingStyle` `automatic`. Xcode's cloud-managed distribution signing writes each framework's
designated requirement with the certificate name in decomposed Unicode (`a` + U+0301 in "Balázs Pári"), while the
certificate itself is composed (U+00E1). The frameworks then fail `codesign --verify --strict`, and App Store Connect
rejects the upload after processing with ITMS-90035 "Invalid Signature" (build 1). `eas submit` still reports success;
the rejection appears only in the upload's state and in Apple's email.

Export with the EAS-managed distribution certificate and profile instead (`eas credentials -p ios` →
credentials.json → Download, in a scratch copy; import the p12 into a temporary keychain; copy the profile into
`~/Library/Developer/Xcode/UserData/Provisioning Profiles`), with an export options plist that has `method`
`app-store-connect`, `signingStyle` `manual`, `signingCertificate` set to the certificate's SHA-1 and
`provisioningProfiles` mapping `com.nibloft.app` to the profile UUID. Check before uploading:

```sh
for f in Payload/Nibloft.app Payload/Nibloft.app/Frameworks/*.framework; do codesign --verify --strict "$f"; done
```

Delete the temporary keychain and the downloaded credentials afterwards.

## Upload

```sh
npx eas-cli@28.3.1 submit --platform ios --profile testflight --path ../.ios-build/export/Nibloft.ipa
```

The `testflight` submit profile names the App Store Connect app (`ascAppId`), so `eas submit` uploads to it and does
not create one. It uses the EAS-managed App Store Connect API key of the team.

Internal testers see the app in TestFlight only after accepting its invitation email (state `INVITED` until then).

## Sign-in callback

`nibloft.com` serves the association file and `/ipad/callback` from `landing/public`. Regenerate the association file
with `callback-site/render-association.mjs` if the team or bundle identifier ever changes.

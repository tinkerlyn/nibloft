# Native privacy evidence

[privacy-manifest.json](privacy-manifest.json) is the app's input to Expo's `ios.privacyManifests`. Expo creates `Nibloft/PrivacyInfo.xcprivacy` as a target resource. CocoaPods can merge the required-reason entries of other pods into that generated app file. The app does not track users and has no tracking domains. The collection declarations mirror the verified hosted app rows in [privacy-labels.md](privacy-labels.md).

| Required reason API | What was found |
| --- | --- |
| File timestamps and metadata | [ReplicaFiles.swift](../modules/nibloft-core/ios/ReplicaFiles.swift) uses `stat`, `lstat` and `fstat` for files inside its own container. The app declares `C617.1`. React Native uses this reason for local bundle metadata. PencilKit's `PKStrokePath.creationDate` describes a drawing stroke, outside the file timestamp category. |
| User defaults | [SidebarPreferences.swift](../modules/shell/ios/SidebarPreferences.swift) reads and writes this app's sidebar and icon preferences using standard defaults, and [InkToolPicker.swift](../modules/study-ink/ios/InkToolPicker.swift) whether a finger draws. Expo Constants and React Native also use the app's own defaults. The app declares `CA92.1`. |
| System boot time | React Native's `ReactCommon/react/timing/primitives.h` reads `mach_absolute_time()` for relative timing. The app includes React Native's `35F9.1` reason, also added by its CocoaPods aggregation helper. |
| Disk space | [ConnectionKeychainModule.swift](../modules/connection-keychain/ios/ConnectionKeychainModule.swift) reads `volumeAvailableCapacity` for the app's own container so offline downloads stop before the iPad runs low on space and so the default download limit fits the free space. [AttachmentFiles.swift](../modules/connection-keychain/ios/AttachmentFiles.swift), [CoverFiles.swift](../modules/connection-keychain/ios/CoverFiles.swift) and [ImportFiles.swift](../modules/connection-keychain/ios/ImportFiles.swift) read `volumeAvailableCapacityForImportantUsage` to check that a chosen file fits before copying it. The value stays on the device. The app declares `E174.1`. The bundled ExpoFileSystem SDK exposes capacity APIs in `ios/Legacy/FileSystemLegacyModule.swift` and ships an SDK manifest with `E174.1` and `85F4.1`. Nibloft never calls those capacity methods. SQLite's Darwin VFS checks filesystem type via `statfs`; those calls do not read disk capacity. |
| Active keyboards | The app and its reviewed native dependencies do not enumerate active input modes. |

Apple documents the [covered APIs and approved reasons](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api) and [third-party SDK requirements](https://developer.apple.com/support/third-party-SDK-requirements/).

## Listed third-party SDK results

The reviewed CocoaPods lock and the framework names match one SDK on Apple's list. The [machine-readable list](apple-sdk-requirements.json) records the Apple list, the pod alias and the current artifact result.

| Listed SDK | Resolved pod | SDK privacy manifest | Publisher signature |
| --- | --- | --- | --- |
| Hermes | `hermes-engine 260318099.0.5` | Missing in the downloaded Debug and Release device artifacts. The app's manifest does not satisfy this SDK obligation. | Missing from the upstream Release XCFramework and device slice. The iPad app's eventual distribution signature would be separate. |

The offline check compares the reviewed result with the pod snapshot. With resolved iOS artifacts available it inspects the upstream Release archive. An SDK whose archive lacks its manifest or signature fails the check, except for the known point below. Source and manifest inspection cannot confirm the publisher's identity. Verify the SDK signer in Xcode before submitting. Use the signed build's privacy report to check all embedded manifests.

### Known point: Hermes without a manifest and signature

`release:check` prints this point on every run instead of failing. It covers one artifact: `hermes-engine 260318099.0.5` as shipped with React Native 0.88.2, whose Release archive has the SHA-256 recorded in the [machine-readable list](apple-sdk-requirements.json). Maven Central and React Native's mirror both publish that checksum. Another version, another checksum or another listed SDK without its manifest or signature fails the check. Without installed pods the check compares only the version, and says so. `--final` keeps listing the point, so that it is looked at again before a submission.

Reviewed on 26 December 2026:

- **What Apple asks for.** [Apple's list](https://developer.apple.com/support/third-party-SDK-requirements/) has an entry "hermes", without saying whose. A listed SDK needs a privacy manifest in a new app, and in an update that adds the SDK. It also needs a signature when it is used as a binary dependency. [Apple's documentation](https://developer.apple.com/documentation/bundleresources/adding-a-privacy-manifest-to-your-app-or-third-party-sdk) says that since 12 February 2025 apps submitted for review must contain the manifests of these SDKs.
- **What the artifacts contain.** The pinned Release archive has no `PrivacyInfo.xcprivacy` and no signature. The newest one on Maven Central, 260318099.0.9, which React Native 0.89.1 uses, has neither. An upgrade would not change this.
- **Why it probably does not apply.** A Hermes maintainer [wrote on 9 April 2024](https://github.com/meta/hermes/issues/1216) that Apple's representatives had told them the entry means [Imgur's Hermes](https://github.com/Imgur/Hermes), not the JavaScript engine, "based on current policies". This is second-hand. No page by Apple that confirms it was found.
- **What Apple has said about this app.** According to the project's notes, no TestFlight upload so far drew a warning about Hermes. TestFlight uploads are not submissions for App Store review.

Look at this again when the Hermes version changes, when Apple sends a warning or rejection that names Hermes (ITMS-91061 for a missing manifest or ITMS-91065 for a missing signature), and at the first App Store submission: the owner should read Apple's answer to it with this point in mind.

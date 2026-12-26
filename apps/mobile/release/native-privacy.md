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

The offline check compares the reviewed result with the pod snapshot. With resolved iOS artifacts available it inspects the upstream Release archive and reports the missing items as an error. Before final submission, resolve this with a reviewed Hermes artifact that carries its own manifest and signature, then rerun the check. Source and manifest inspection cannot confirm the publisher's identity. Verify the SDK signer in Xcode before submitting. Use the signed build's privacy report to check all embedded manifests.

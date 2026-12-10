# Nibloft for iPad licence and notices

The combined app is AGPL-3.0-only. See the repository's [Licence](../../../LICENSE) and [Notice](../../../NOTICE.md).

## Corresponding Source for a distributed build

Run **iPad Corresponding Source** for the exact commit, app version and build number before sending a build to
TestFlight or the App Store. It packages tracked files, generates the notices, verifies the archive, then runs a
frozen pnpm install, mobile typecheck and iOS bundle export in a clean extraction. The artifact contains the archive,
`source-manifest.json`, `source-access.txt` and `app-source.json`.

The **Publish** input defaults to false. Enable it to make a public release tagged `ipad-v<version>-<build>` with the
archive, manifest and directions. The workflow verifies the public download without credentials. Preserve each
build's release and use a new build number for a different build. To verify a download yourself, download the
manifest from the release and run this from a checkout of the repo.

```sh
node scripts/mobile-source-archive.mjs --verify source-manifest.json --url "$PUBLIC_ARCHIVE_URL"
```

To prepare the same files locally, run `pnpm install --frozen-lockfile` and use `--version <version> --build-number <build> --out-dir <directory>`. Add
`--commit <revision>` to select a commit other than `HEAD`. Set `--base-url` or `NIBLOFT_SOURCE_BASE_URL` to the
public directory that will serve the archive if you use another host. Run `--verify <manifest> --archive <path>
--rebuild-check` to repeat the clean build. On a Mac with Xcode and CocoaPods, add `--native-build` to compile the
unsigned simulator app too.

TestFlight and App Store workflows must call `mobile-source.yml` with `publish: true` and `contents: write`. Make
the distribution job depend on that workflow and require a nonempty `published_source_url` output. Check out the
returned `commit` and set each key from `app-source.json` as an environment variable for Expo config and bundling.
This gives About the archive URL and commit, sets the Expo iOS build number, and keeps the custom sign-in scheme off.
Source packaging and release builds report the scheme setting and refuse it when enabled for distribution. Confirm About shows the same source
and the build uses the same notice inputs before distributing it. Use `source-access.txt` for the public download
and hash directions.

## Declare bundled inputs

The generator follows the selected workspace's locked production JavaScript dependencies, including transitive and
optional dependencies. A package absent from the install is skipped only if the lockfile rules it out for
both the build host and the iPad. The generator reads the exact installed versions' package metadata and notices. This includes linked
Nibloft workspace packages, which use the project licence and notice files when their package metadata declares the
licence. Keep build tools in `devDependencies`. Declare any source, assets or generated output from a build tool that
ships in the app.

Add one entry per exact bundled version to [inventory.json](inventory.json) for each CocoaPods root pod, Swift package,
vendored native component, font, image, or reused code outside this dependency graph. This includes files copied or
extracted from another part of Nibloft and separately licensed inputs carried inside a dependency. For example, review
the native engine and bundled libraries in Expo or React Native builds, native Skia and its compiled dependencies, and
any fonts, character maps and WASM assets copied from PDF.js or KaTeX. Review the exact release and its own notices.

Use the inventory for a locked JS package whose installed package lacks metadata, has notices in an unusual location, or
needs supplementary attribution. Match the actual package name, including the scope, regardless of any dependency
alias. For a pod, use the root name and the resolved version in `Podfile.lock`. Declare separately licensed code within a
pod as its own entry.

An inventory entry has this shape.

```json
{
  "kind": "vendored-native",
  "name": "Example library",
  "version": "1.2.3",
  "licence": "BSD-3-Clause",
  "source": "https://example.org/library/releases/tag/v1.2.3",
  "origin": "Sources/Library at v1.2.3, bundled under ios/Vendor/Library",
  "copyright": "Copyright (c) 2026 Example authors",
  "modified": false,
  "modifiedDate": null,
  "noticeFiles": ["notices/example-library-1.2.3.txt"]
}
```

- `kind` accepts `npm`, `workspace`, `pod`, `swift-package`, `vendored-native`, `font`, `image` and `copied-code`.
- Pin `version` to the resolved version or exact source revision. Use a publicly readable source URL for that version.
  Give the original path and the files or asset included in `origin`.
- Preserve the original copyright lines, licence and any attribution or notice text. Save verbatim copies of the files
  and list their paths relative to `inventory.json` in `noticeFiles`. A source URL alone cannot display the text offline.
- Set `modified` to `true` and give the modification date as `YYYY-MM-DD` if Nibloft adapted the input. Preserve any
  modification notices in the files themselves.
- Use SPDX licence identifiers and expressions. For an `OR` choice, the generator records the first permitted choice
  and the full declaration. Every term joined by `AND` must be permitted. The [mobile policy](policy.json) lists the
  allowed and refused identifiers. A reviewed exception records the exact `name`, `version`, `licence` and `reason`.
  It permits only that package version and licence term. Refused terms and missing notice text fail the check.

Check asset paths, bundled binaries and `Package.resolved` when updating the inventory. CocoaPods coverage is checked
against `Podfile.lock`. Inventory entries supply coverage for other inputs that the JavaScript and CocoaPods lockfiles
cannot enumerate.

## Generate for a build

The generator uses Node.js, pnpm and Ruby's standard YAML library. After `pnpm install --frozen-lockfile`, run:

```sh
pnpm --filter @nibloft/mobile notices
```

The output goes to the ignored `legal/dist/` directory. The Expo config plugin adds generation to the native
bundle phase, which validates the real CocoaPods lock and copies the four generated files into the app's
`NibloftLegal/` resource directory. A generation failure fails the Xcode build, including Debug.

### Review the resolved pods

[`pods.lock.yml`](pods.lock.yml) records every resolved root pod and version from the generated `ios/Podfile.lock`.
The snapshot omits CocoaPods' generated paths, subspec duplication and checksums so the dependency changes are
visible in review. The macOS build compares the snapshot with the real lock. The cross-platform mobile test checks
the committed snapshot and the production JS closure against the policy and inventory.

After an intentional change to the pod set, run `pnpm --filter @nibloft/mobile ios:prebuild` followed by
`pnpm --filter @nibloft/mobile notices --update-pods`. Review the snapshot diff, update the exact entries and
verbatim notices in `legal/`, then re-run `pnpm --filter @nibloft/mobile notices`. Commit the snapshot,
inventory and notices together. React Native's prebuilt framework includes third-party libraries whose podspec
facades carry React Native's MIT metadata. Use the actual library's licence when inventorying one of those pods.

### Set the app build identity

Export these values in the environment used for prebuild, notices generation and the native build.

| Environment variable | Value |
| --- | --- |
| `NIBLOFT_APP_SOURCE_ARCHIVE_URL` | Public, immutable Corresponding Source archive URL for a distributed build. This takes precedence over the repository link. |
| `NIBLOFT_APP_SOURCE_SHA` | Full 40-character commit SHA of the app build. Without an archive URL, the GitHub repository link points to this commit. |
| `NIBLOFT_APP_SOURCE_URL` | Source repository URL. Defaults to `https://github.com/tinkerlyn/nibloft` for local development. |
| `NIBLOFT_IOS_BUILD_NUMBER` | Native iOS build number set during Expo prebuild. Defaults to `1`. |

The release workflow supplies the archive URL, commit and build number in `app-source.json`. About reads the app
source from Expo's build config, the build number from the native bundle and the server source from the active
instance's discovery descriptor. With no source inputs, About links to the repository and labels the build as a
development build with an unknown commit. Licence and notice views read bundled resources.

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

To prepare the same files locally, use `--version <version> --build-number <build> --out-dir <directory>`. Add
`--commit <revision>` to select a commit other than `HEAD`. Set `--base-url` or `NIBLOFT_SOURCE_BASE_URL` to the
public directory that will serve the archive if you use another host. Run `--verify <manifest> --archive <path>
--rebuild-check` to repeat the clean build. On a Mac with Xcode and CocoaPods, add `--native-build` to compile the
unsigned simulator app too.

TestFlight and App Store workflows must call `mobile-source.yml` with `publish: true` and `contents: write`. Make
the distribution job depend on that workflow and require a nonempty `published_source_url` output. Check out the
returned `commit` and set each key from `app-source.json` as an environment variable for Expo config and bundling.
This gives About the archive URL and commit and sets the Expo iOS build number. Confirm About shows the same source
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

The generator uses Node.js, pnpm and Ruby's standard YAML library. From the repository root, after
`pnpm install --frozen-lockfile` and, for a build using pods, after generating the
build's `Podfile.lock`:

```sh
node scripts/mobile-notices.mjs \
  --lockfile pnpm-lock.yaml \
  --workspace apps/mobile \
  --podfile-lock apps/mobile/ios/Podfile.lock \
  --inventory apps/mobile/legal/inventory.json \
  --out-dir apps/mobile/legal/dist
```

Omit `--podfile-lock` for builds that do not use CocoaPods. Pass `--source-url <url>` with the public, version-specific
Corresponding Source URL for a distributed build. The default is the repository URL for local development.

Bundle `THIRD-PARTY-NOTICES.txt`, `notices.json`, `LICENSE.txt` and `NOTICE.txt` from the generated directory as app
resources. The About screen uses the bundled files for the Nootion and Boris Tronquoy credit, modification date,
AGPL licence and warranty terms, and offline third-party notices. It links to the app build's source. Connection
details show the connected server's own source URL. Include the same notices and inventory in the build's
Corresponding Source archive.

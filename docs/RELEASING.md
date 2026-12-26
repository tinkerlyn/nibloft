# Releasing Nibloft

How a new version of Nibloft reaches people: the web app and server image, the iPad app and the desktop app.
Releases are cut by hand, whenever there is something worth trying. The commands are in `scripts/release.mjs`:
`pnpm release --help` lists them, and every command that changes something takes `--dry-run`.

- [Versions and channels](#versions-and-channels)
- [Cutting a beta](#cutting-a-beta)
- [Making a version stable](#making-a-version-stable)
- [The iPad app](#the-ipad-app)
- [The desktop app](#the-desktop-app)
- [Where builds run](#where-builds-run)
- [Hosting and the private services](#hosting-and-the-private-services)
- [Rules](#rules)
- [When something goes wrong](#when-something-goes-wrong)

## Versions and channels

Everything shares **one version number**: the server image, the web app, the iPad app, the desktop app and every
package in the repository. All `package.json` files carry it (`pnpm release status` checks that they agree), and `main`
always carries the version being prepared.

Versions follow [Semantic Versioning](https://semver.org/). Before 1.0, the middle number goes up for new features and
the last one for fixes only. Betas come before the version they lead to: `0.2.0-beta.1`, `0.2.0-beta.2`… and then
`0.2.0` itself, the same commit as the last beta. `0.2.1` would be a fix released after `0.2.0`; the next version with
new features is `0.3.0`.

There are two channels, both cut by hand. There is no `develop` branch and there are no nightly builds: a release is a
tag on `main`.

| | Beta | Stable |
|---|---|---|
| Git tag | `v0.2.0-beta.1`, `v0.2.0-beta.2`… | `v0.2.0` |
| GitHub release | Pre-release, never "latest" | "Latest" |
| Server image | `ghcr.io/tinkerlyn/nibloft:0.2.0-beta.1` and `:beta` | `:0.2.0`, `:0.2` and `:latest` |
| Hosted | beta.nibloft.com | app.nibloft.com |
| iPad | TestFlight, internal group "Team (Expo)" | The same build, also for the group "Occasional builds"; later the App Store |
| Desktop | Installers attached to the pre-release; offered to apps on a beta version | A new build with the stable version number, attached to the "latest" release; offered to every app |

A release ships what changed since the previous one. The server image is built every time, and so are the desktop
installers (see [The desktop app](#the-desktop-app)). The iPad app is built only when it or the shared packages in
`packages/` changed since the last release that included an iPad build; `pnpm release status` says whether one is due.

What servers see:

- **Update check.** Servers with `UPDATE_CHECK=true` read GitHub's latest release, which is never a beta. Servers on a
  stable version are never offered a beta; a server running `0.2.0-beta.2` is told when `0.2.0` is out.
- **What's new.** The window opens once after an update to a stable version and shows its section of
  [CHANGELOG.md](../CHANGELOG.md), read from the image: the highlights and a link to the full list. It never opens
  for a beta.
- **Version shown.** The bottom of the sidebar and the Administration page show the image's version. An image built
  from `main` without a tag shows the version being prepared followed by `-dev`.

## Cutting a beta

1. **Look at what is waiting.** `pnpm release status` shows the version in the files, the last tags, the commits since
   the last release (web and server, iPad) and whether an iPad build is due.
2. **First beta of a new version only: raise the version.** `pnpm release bump 0.2.0` changes every `package.json`
   (the iPad app reads its version from there too) and checks that the iPad licence notices still build. Merge it as
   an ordinary pull request.
3. **Write the notes.** `pnpm release notes --summarize --out notes.md` lists the merged pull requests since the last
   tag, grouped into web and server and iPad, and asks Claude for up to seven highlights in plain words. Read them and
   correct anything wrong or unclear: these notes are the beta's GitHub release.
4. **Build the iPad app, if due**, from the same commit, by the route in
   [apps/mobile/docs/testflight.md](../apps/mobile/docs/testflight.md). Note its build number.
5. **Tag it.** `pnpm release tag 0.2.0-beta.1 --ipad-build 10 --notes notes.md --push --github-release` checks that
   the files say 0.2.0 and the commit is on `main`, creates the tag (the iPad build number goes into it) and publishes
   the GitHub pre-release. Leave out `--ipad-build` when there is no iPad build.
6. **Build the server image.** `pnpm release image 0.2.0-beta.1 --push` builds the tagged commit with
   `VERSION=0.2.0-beta.1` and pushes `:0.2.0-beta.1` and `:beta`. Once GitHub Actions runs again, the tag push does
   this by itself ([ci.yml](../.github/workflows/ci.yml)).
7. **Build the desktop installers.** `pnpm release desktop 0.2.0-beta.1 --upload` builds the tagged commit for macOS,
   Windows and Linux and attaches the installers and update manifests to the pre-release (see
   [The desktop app](#the-desktop-app)). This comes after the tag, which creates the release the files go to, and
   after the image, which is the quicker build. Do not leave it for later: a beta app reads the newest release, and
   until the files are attached it finds nothing.
8. **Deploy it to beta.nibloft.com**, with a snapshot first (see [Rules](#rules)).

Testers on the iPad get the build through TestFlight as usual. A fix becomes the next beta, `0.2.0-beta.2`.

## Making a version stable

A stable version is a tested beta, promoted as it is: the same commit, the same iPad build. The What's new window reads
CHANGELOG.md from the image, so the version's changelog has to be in that beta already. The last beta of a version is
therefore a release candidate, cut after the changelog is merged.

1. **Write the notes.** `pnpm release notes --from v0.1.0 --summarize --out notes.md` collects everything since the
   previous stable version. Check the highlights with care: they are what people see in What's new.
2. **Merge the changelog.** `pnpm release changelog 0.2.0 --notes notes.md --clear-unreleased` writes the highlights
   into [CHANGELOG.md](../CHANGELOG.md) under `## [0.2.0] - <date>`, with a link to the full list on the GitHub
   release. Merge it as a pull request.
3. **Cut the release candidate**: the next beta, from a `main` that contains the changelog, as in
   [Cutting a beta](#cutting-a-beta). Test it on beta.nibloft.com and in TestFlight. `pnpm release status` now says
   "Ready for stable: yes". If it needs a fix, merge the fix, rewrite the section with
   `pnpm release changelog 0.2.0 --notes notes.md --replace`, merge that, and cut another beta.
4. **Tag it.** `pnpm release tag 0.2.0 --notes notes.md --push --github-release` tags the release candidate's commit,
   however much has been merged since, and publishes the notes as the GitHub release, which becomes "latest" so that
   servers with the update check see it. (If more was merged before the release candidate, first regenerate the notes
   with `--to v0.2.0-beta.N`.) The command refuses a commit whose CHANGELOG.md lacks the 0.2.0 section;
   `--ref <commit> --allow-new-commit` releases a commit other than the last beta's.
5. **Build the server image.** `pnpm release image 0.2.0 --push` pushes `:0.2.0`, `:0.2` and `:latest`.
6. **Build the desktop installers.** `pnpm release desktop 0.2.0 --upload` (with `--signed` once a system is signed)
   attaches them to the release. Unlike the iPad build, they are built again, with the stable version number. The
   tag has just made this the "latest" release, which is what every stable app reads, so do it now: until the files
   are attached, those apps find no update.
7. **Promote the iPad build.** Add the release candidate's TestFlight build to the group "Occasional builds". Nothing
   is rebuilt. When the App Store comes, this is the build submitted for review.
8. **Deploy it to app.nibloft.com**, with a snapshot first.
9. **Start the next version** when its first beta is near: `pnpm release bump 0.3.0` in a pull request.

## The iPad app

- **Version and build number.** Apple accepts only numbers as the version, so every iPad build of the 0.2.0 betas and
  of 0.2.0 itself says "0.2.0". The build number rises with every upload, including builds made between releases for
  testing. The release tag records which build carries the release (`iPad-Build: 10` in the tag's message). A release
  without iPad changes gets no iPad build, so the iPad version can skip numbers (0.2.0, then 0.4.0); the build
  number keeps counting up across all of them.
- **TestFlight groups.** "Team (Expo)" is internal and receives every build by itself. "Occasional builds" receives
  only stable versions, added by hand.
- **The build route** is in [apps/mobile/docs/testflight.md](../apps/mobile/docs/testflight.md): an Xcode archive on
  the Mac, signed with the EAS-managed distribution certificate, then `eas submit`. The plan is to replace it with
  `eas build --local`, the same command on the Mac and later on GitHub's macOS runners. Neither uses paid EAS builds.
- **Xcode 27.** From April 2027 Apple only accepts uploads built with the iOS 27 SDK.
- **External testers and the App Store** need the app's source code to be downloadable by anyone, because the app is
  under the AGPL (the About screen links to it; see [NOTICE.md](../NOTICE.md#nibloft-for-ipad) and
  [mobile-source.yml](../.github/workflows/mobile-source.yml)). That has to wait until this repository is public.
- **Server first.** iPad builds talk to whichever server their user signs in to, usually app.nibloft.com on a stable
  version. A feature that needs a newer server reaches testers only once that server is deployed.

## The desktop app

The Electron app in `apps/desktop` ([DESKTOP.md](DESKTOP.md)) connects to a Nibloft server and updates itself from the
GitHub releases of this repository.

- **The same version and tag** as everything else: it shows a server's web app, so a desktop 0.4.0 is tested against
  server 0.4.0. A beta is the same code built with the beta's version string; a stable version is a new build with the
  stable version number, not the beta promoted.
- **Every release carries the desktop files**, beta or stable. The updater reads the newest release (a beta app) or the
  "latest" one (a stable app), and a release without the files means installed apps find nothing until the next one.
  Tags made before the Electron app existed (up to `v0.2.0-beta.1`) cannot get installers.
- **Building and attaching.** After `pnpm release tag <version> --push --github-release` has created the release,
  `pnpm release desktop <version> --upload [--signed]` exports the tagged commit, installs its dependencies, builds
  the installers of all three systems into `apps/desktop/release/<version>/` and attaches them to the release. It
  checks first that the release exists, is not a draft, and is a pre-release exactly when the version is a beta. The
  tag must exist locally, also with `--skip-build`. For a tag made before the Electron app existed it says so and stops.
  The build writes `build-stamp.json` into the output folder: the version and, for each system, the commit, whether
  the working tree was clean, whether it was signed and its architectures. Before uploading, the command checks the
  folder against the tag. The stamp must say this version and the tag's commit, built from a tree without changes
  (this applies to `--skip-build` too, and to `--dry-run` with it). Every manifest must be for this version and list
  exactly the expected installers, every installer must match the hash in its manifest, nothing may be missing, and no
  file of another version may be there. Installers and blockmaps are uploaded first and the manifests last, so no
  manifest is ever public before the files it names. A full build starts from an empty folder.
- **Options.** `--platform mac|win|linux|all` limits the build, and the upload, to one system. `--dry-run` prints what
  would happen. `--skip-build` skips the build and validates and uploads what the folder already holds.
- **The files** (20 for a full release): for macOS the zip and dmg of each architecture with their blockmaps and
  `latest-mac.yml`; for Windows an installer per architecture with blockmaps and `latest.yml`; for Linux an AppImage and
  a deb per architecture with `latest-linux.yml` and `latest-linux-arm64.yml`. The full list is in
  [DESKTOP.md](DESKTOP.md#building-the-installers).
- **Signing.** Today the installers are unsigned, so macOS only tells people about a new version and links to the
  release page; Windows and the Linux AppImage update themselves. Once a macOS Developer ID certificate and
  notarization are set up ([DESKTOP.md](DESKTOP.md#signing)), `--signed` makes macOS updates install by themselves.
  Windows can be signed with Azure Trusted Signing, on a Windows computer. A system whose installers must be signed
  is named in `desktopMustBeSigned` in `scripts/release/lib.mjs` (empty today): for it, `--upload` without `--signed`
  fails before building, and a build stamped unsigned is refused.
- **Visibility.** While the repository is private, GitHub shows installed apps "not found" and they stay quiet.
  Updates work once it is public.

The same steps are in a workflow, [desktop.yml](../.github/workflows/desktop.yml), for GitHub's runners. It is dormant
and has never run. Once GitHub Actions is back, use the workflow or the command for a release, not both.

## Where builds run

GitHub Actions is switched off while the repository is private, so for now everything runs on the Mac:

- **Server image**: `pnpm release image`. It builds for linux/amd64 under emulation, which is the slowest step. If
  Docker Desktop's credential helper makes `buildx` push anonymously ("failed to fetch anonymous token"), use a
  temporary `DOCKER_CONFIG` whose `config.json` has the registry login under `auths` and an empty `credsStore`.
- **iPad app**: the TestFlight route above.
- **Desktop installers**: `pnpm release desktop`, on the Mac, for all three systems: it cross-builds the Windows and
  Linux installers. Only a macOS build can be signed there; Windows signing needs a Windows computer.
- **Checks**: run locally before merging; pull requests get no CI.

Once the repository is public, GitHub's runners are free, macOS included. Then the tag push builds the image, pull
requests are checked again, and the iPad build and its source release can move into workflows. The desktop installers
already have one, [desktop.yml](../.github/workflows/desktop.yml), which builds each system on its own runner. The
commands stay the same; only where they run changes. For a given release, use the desktop workflow or
`pnpm release desktop`, not both.

The desktop workflow starts on every pushed `v*` tag, builds with the signing secrets and writes to releases, so it
is set up with care before Actions is switched on (the same list is at the top of the workflow file):

- Its build jobs (one per system) only read the repository and take the signing secrets from the `desktop-release`
  environment. Separate attach jobs, which never see the secrets or run the build, alone can write to the release.
  They check the files against the tag, with the same rules as `pnpm release desktop --upload`.
- A tag ruleset for `v*` that restricts creating, updating and deleting tags, with repository administrators as the
  only bypass: a tag starts a signed build, so only an administrator may push one.
- The environment `desktop-release`, with required reviewers (an administrator approves every release build, also one
  started by hand) and deployments limited to the tag pattern `v*`.
- The signing secrets stored as secrets of that environment, not as repository secrets.

## Hosting and the private services

- **app.nibloft.com** runs stable versions with real data. **beta.nibloft.com** runs betas with its own data. Both are
  moving to an EU cloud server; today app.nibloft.com runs on a home server.
- **Hosted services** that only nibloft.com needs (billing, the plan catalogue and prices, metered AI, setting up
  dedicated instances, hosting configuration) live in the private repository `tinkerlyn/nibloft-cloud`, under its own
  licence. They run next to the unchanged public image and talk to it through its HTTP API.
- **The boundary.** Nibloft is under the AGPL, so anything that runs inside the server belongs here, in this repository,
  as a general feature that self-hosters can use too, off or unlimited by default (limits per account, feature
  switches, usage counters, an upgrade link, the AI endpoint). Nibloft Cloud only decides the values. It never copies
  code from this repository, and this repository never depends on it.

## Rules

- **Upgrades are tested from the last stable version.** `apps/server/test/release-upgrade.test.ts` upgrades the databases
  that the released v0.2.0 and v0.3.0 servers wrote. After the next stable release, make one with that version too:
  `apps/server/test/fixtures/release-v0.3.0.ts` says how. The older ones stay as long as people may still upgrade from them.
- **A stable version is the last beta's commit**, and that beta already carries the version's changelog. Anything
  else becomes a new beta first.
- **A beta is never "latest"** on GitHub, so that no server is offered it.
- **Every release carries the desktop files**, installers and manifests, betas included (see
  [The desktop app](#the-desktop-app)). A release without them leaves installed apps with nothing to find.
- **Once signed, always signed.** When a system's installers have been signed (macOS, or Windows), every later release
  must be signed too: a signed app refuses an unsigned update, so people would be stuck on the old version. The setting
  that enforces it is `desktopMustBeSigned` in `scripts/release/lib.mjs`, empty today: `pnpm release desktop --upload`
  refuses unsigned installers for the systems named there. Add `"mac"` in the change that switches macOS signing on
  (together with cookie encryption, see [DESKTOP.md](DESKTOP.md#signing)) and `"win"` in the one that switches on Azure
  Trusted Signing.
- **Published tags never move and are never deleted.** A bad release is followed by a new version.
- **Snapshot before every update.** The server migrates its database at startup and cannot go back. After restoring a
  snapshot, start once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`, so that the iPad's sync notices the rollback
  ([DEPLOYMENT.md](DEPLOYMENT.md)).
- **Release notes are written at release time.** Pull requests don't edit CHANGELOG.md; the notes come from their
  titles and descriptions, so those should say what changes for people. NOTICE.md is different: a pull request that
  makes a significant change, or adapts Nootion code, still adds its line to the list of significant modifications
  there (AGPL section 5).
- **Keep the changelog headings** as `## [x.y.z] - YYYY-MM-DD`: "What's new" parses them.

## When something goes wrong

- **A bad beta**: fix it on `main` and cut the next beta.
- **A bad stable version**: release a patch, `0.2.1`, as a beta first. If `main` has moved on to features that are
  not ready, create `release/0.2` from the `v0.2.0` tag, cherry-pick the fix, raise the version to 0.2.1 there and tag
  from that branch. `pnpm release tag` only tags commits on `main`, so tag these with `git tag -a` and publish them
  with `gh release create` (`--prerelease` for the beta). Then bring the fix and the changelog section to `main`.
- **A broken server after an update**: deploy the previous image, restore the snapshot taken before the update, and
  start once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`.
- **A bad desktop build**: the files can be replaced. Build again and run `pnpm release desktop <version> --upload`:
  it replaces the files of the same name on the release, the manifests last, and the apps that check afterwards get
  the corrected files. It cannot help apps that already downloaded or installed the bad build: for those, release a
  new version, as for any bad release.
- **A release without desktop files** (the upload was forgotten or failed): run `pnpm release desktop <version> --upload`
  for that tag. The installers go up before the manifests, so a manifest never names a file that is not there; if
  the upload stopped halfway, run it again.
- **A GitHub release with the wrong flags**: `gh release edit <tag> --prerelease` or `--latest`.

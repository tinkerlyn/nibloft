# Releasing Nibloft

How a new version of Nibloft reaches people: the web app and server image, the iPad app and, later, the desktop app.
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

A release ships what changed since the previous one. The server image is built every time. The iPad app is built only
when it or the shared packages in `packages/` changed since the last release that included an iPad build;
`pnpm release status` says whether one is due.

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
7. **Deploy it to beta.nibloft.com**, with a snapshot first (see [Rules](#rules)).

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
6. **Promote the iPad build.** Add the release candidate's TestFlight build to the group "Occasional builds". Nothing
   is rebuilt. When the App Store comes, this is the build submitted for review.
7. **Deploy it to app.nibloft.com**, with a snapshot first.
8. **Start the next version** when its first beta is near: `pnpm release bump 0.3.0` in a pull request.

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

Today the desktop app in `apps/desktop` is a Tauri app whose unsigned installers are built by hand
([docs/DESKTOP.md](DESKTOP.md)). It is moving to Electron, for Windows, macOS and Linux. The plan for its releases:

- **The same version and tag** as everything else: it ships the server for its offline mode, so a desktop 0.4.0
  contains server 0.4.0. Its installers are attached to the GitHub release of that tag.
- **Updates** come from the GitHub releases, with a beta and a stable channel, the beta channel reading pre-releases.
  The installers must then be downloadable by anyone: a public repository, or a public bucket for the update files.
- **Signing.** macOS: a Developer ID certificate and notarization, included in the Apple Developer membership.
  Windows: Azure Trusted Signing (about $10 a month) or unsigned installers that SmartScreen warns about. Linux:
  AppImage, deb and rpm, unsigned.
- **Builds** need a Mac, a Windows and a Linux machine: GitHub's runners once the repository is public, where they are
  free. Until then only the macOS installer can be built here.

[T3 Code](https://github.com/pingdotgg/t3code) publishes an Electron app the same way (signed installers, an update
feed with stable and nightly channels) and is a good model.

## Where builds run

GitHub Actions is switched off while the repository is private, so for now everything runs on the Mac:

- **Server image**: `pnpm release image`. It builds for linux/amd64 under emulation, which is the slowest step. If
  Docker Desktop's credential helper makes `buildx` push anonymously ("failed to fetch anonymous token"), use a
  temporary `DOCKER_CONFIG` whose `config.json` has the registry login under `auths` and an empty `credsStore`.
- **iPad app**: the TestFlight route above.
- **Checks**: run locally before merging; pull requests get no CI.

Once the repository is public, GitHub's runners are free, macOS included. Then the tag push builds the image, pull
requests are checked again, and the iPad build, its source release and the desktop installers can move into workflows.
The commands stay the same; only where they run changes.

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

- **A stable version is the last beta's commit**, and that beta already carries the version's changelog. Anything
  else becomes a new beta first.
- **A beta is never "latest"** on GitHub, so that no server is offered it.
- **Published tags never move and are never deleted.** A bad release is followed by a new version.
- **Snapshot before every update.** The server migrates its database at startup and cannot go back. After restoring a
  snapshot, start once with `NIBLOFT_ROTATE_SYNC_INCARNATION=1`, so that desktop and iPad sync notice the rollback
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
- **A GitHub release with the wrong flags**: `gh release edit <tag> --prerelease` or `--latest`.

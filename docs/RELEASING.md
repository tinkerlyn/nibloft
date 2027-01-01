# Releasing Nibloft

How a new version of Nibloft reaches people: the web app and server image, the iPad app and the desktop app.
Releases are cut by hand, whenever there is something worth trying. The commands are in `scripts/release.mjs`:
`pnpm release --help` lists them, and every command that changes something takes `--dry-run`.

- [Versions and channels](#versions-and-channels)
- [Cutting a beta](#cutting-a-beta)
- [Making a version stable](#making-a-version-stable)
- [The iPad app](#the-ipad-app)
- [The desktop app](#the-desktop-app)
- [Where builds run](#where-builds-run), with [checking an image](#checking-an-image-before-pushing-it)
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
installers (see [The desktop app](#the-desktop-app)). The iPad app is built only when something that ends up in it
changed since the last release that included an iPad build. `pnpm release status` says whether one is due and names the
files that make it so: those under `apps/mobile` and `packages/` that differ from that build's commit, leaving out
documents (`*.md` and `docs/` folders), tests and their fixtures (except the few the app imports) and a `package.json`
where only the version differs. It counts a file when in doubt, so read the names. It looks only in those two folders: a
change to `pnpm-lock.yaml` or `NOTICE.md` alone (the app shows NOTICE.md) doesn't make a build due.

What servers see:

- **Update check.** Servers with `UPDATE_CHECK=true` read GitHub's latest release, which is never a beta. Servers on a
  stable version are never offered a beta; a server running `0.2.0-beta.2` is told when `0.2.0` is out.
- **What's new.** The window opens once after an update to a stable version and shows its section of
  [CHANGELOG.md](../CHANGELOG.md), read from the image: the highlights and a link to the full list. It never opens
  for a beta.
- **Version shown.** The bottom of the sidebar and the Administration page show the image's version. An image built
  from `main` without a tag shows the version being prepared followed by `-dev`.

## Cutting a beta

The image and the installers are built before the release is published. Installed apps read the newest release (beta
apps) or the "latest" one (stable apps), and between the moment a release appears and the moment its desktop files are
attached, they find nothing. Building first keeps that to the time the upload takes, under a minute.

1. **Look at what is waiting.** `git fetch origin --tags`, then `pnpm release status` shows the version in the files, the
   last tags, the commits since the last release (web and server, iPad) and whether an iPad build is due, with the
   files that make it so.
2. **First beta of a new version only: raise the version.** `pnpm release bump 0.2.0` changes every `package.json`
   (the iPad app reads its version from there too) and checks that the iPad licence notices still build. Merge it as
   an ordinary pull request.
3. **Choose the commit.** A beta meant as the release candidate needs the version's changelog first, so the order is:
   the version pull request (step 2), then the changelog pull request (steps 1 and 2 of
   [Making a version stable](#making-a-version-stable)), then this beta on the changelog's merge commit. A patch usually
   has one beta, which is the candidate. `git fetch origin --tags && git rev-parse origin/main` prints the commit. Write
   it down: it is `<commit>` in every step below, however much is merged or checked out in the meantime.
4. **Write the notes.** `pnpm release notes --to <commit> --summarize --out notes.md` lists the merged pull requests since
   the last tag, grouped into web and server and iPad, and asks Claude for up to seven highlights in plain words. Read
   them and correct anything wrong or unclear: these notes are the beta's GitHub release. For a release candidate, use
   another file name here and in step 8: the stable version still needs its own `notes.md`.
5. **Build the iPad app, if due**, from `<commit>`, by the route in
   [apps/mobile/docs/testflight.md](../apps/mobile/docs/testflight.md). Note its build number.
6. **Tag it on this computer only.** `pnpm release tag 0.2.0-beta.1 --ref <commit> --ipad-build 10` checks that the files
   say 0.2.0, that the commit is on `main` and that the iPad build number is higher than the last recorded one, and
   creates the tag. Leave out `--ipad-build` when there is no iPad build. The build commands only need the tag to exist
   here. It must not reach GitHub yet: no `git push --tags` or `--follow-tags`, from any checkout or worktree of this
   repository, since they share their tags.
7. **Build the server image and the desktop installers.** The two can run at the same time:
   - `pnpm release image 0.2.0-beta.1` builds the tagged commit with `VERSION=0.2.0-beta.1` and loads the image into
     Docker on this computer. [Check it](#checking-an-image-before-pushing-it), then
     `pnpm release image 0.2.0-beta.1 --push` pushes `:0.2.0-beta.1` and `:beta`. beta.nibloft.com follows `:beta` by
     itself, so make its snapshot (see [Rules](#rules)) before the push.
   - `pnpm release desktop 0.2.0-beta.1` builds the installers for macOS, Windows and Linux (see
     [The desktop app](#the-desktop-app)). Without `--upload`: that option needs the GitHub release, which doesn't
     exist yet.
8. **Publish the release.** Delete the local tag and make the real one, from the same commit:

   ```sh
   git tag -d v0.2.0-beta.1
   pnpm release tag 0.2.0-beta.1 --ref <commit> --ipad-build 10 --notes notes.md --push --github-release
   ```

   Leave out `--ipad-build` again when there is no iPad build. This makes the checks again, pushes the tag (with the
   iPad build number, if any) and publishes the GitHub pre-release. The local tag has to go first because the command
   refuses a tag that exists. It may be deleted only because it was never pushed.
9. **Attach the installers at once.** `pnpm release desktop 0.2.0-beta.1 --skip-build --upload`, from the checkout that
   built them in step 7: it uploads what that checkout's `apps/desktop/release/0.2.0-beta.1/` holds. It compares the
   version and the commit recorded with the build with the tag, then uploads the installers and update manifests. If the
   two tags were made from different commits, it refuses the files; that is what `--ref` prevents.
10. **Check beta.nibloft.com**, which has updated itself since step 7.

If a build shows that something is wrong, delete the local tag: the release has not happened. An image that was already
pushed has been published, though, so then the fix gets a new version. Once GitHub Actions is switched on, the pushed tag
builds the image by itself ([ci.yml](../.github/workflows/ci.yml)).

With an iPad build, testers get it through TestFlight as usual. A fix becomes the next beta, `0.2.0-beta.2`.

## Making a version stable

A stable version is a tested beta, promoted as it is: the same commit, and the same iPad build if it has one. The What's
new window reads CHANGELOG.md from the image, so the version's changelog has to be in that beta already. The last beta
of a version is therefore a release candidate, cut after the changelog is merged.

1. **Write the notes.** `pnpm release notes --from v0.1.0 --summarize --out notes.md` collects everything since the
   previous stable version. Check the highlights with care: they are what people see in What's new.
2. **Merge the changelog.** `pnpm release changelog 0.2.0 --notes notes.md --clear-unreleased` writes the highlights
   into [CHANGELOG.md](../CHANGELOG.md) under `## [0.2.0] - <date>`, with a link to the full list on the GitHub
   release. Merge it as a pull request.
3. **Cut the release candidate**: the next beta, from a `main` that contains the changelog, as in
   [Cutting a beta](#cutting-a-beta). Test it on beta.nibloft.com and, if the version has an iPad build, in TestFlight.
   `pnpm release status` now says "Ready for stable: yes". If it needs a fix, merge the fix, rewrite the section with
   `pnpm release changelog 0.2.0 --notes notes.md --replace`, merge that, and cut another beta.
4. **Finish the notes.** If more was merged before the release candidate, first regenerate them: step 1's command with
   `--to v0.2.0-beta.N`. Then write what there is to say about the iPad at the end of `notes.md`, by hand:
   - The version has an iPad build: "iPad TestFlight build 11 carries this release." That also holds when an earlier
     beta of the version has the build and the candidate has none because nothing in the app changed in between.
   - It has none, as for a patch that changes nothing in the app: for 0.3.1, "This release changes nothing in the iPad
     app and has no iPad build of its own. TestFlight build 17, which carries 0.3.0, is still the one to use."
     `pnpm release status` shows the last build (`Last iPad build`).
5. **Tag it on this computer only.** `pnpm release tag 0.2.0 --ref v0.2.0-beta.N`, where `v0.2.0-beta.N` is the release
   candidate, tags the candidate's commit, however much has been merged since. As for a beta, this tag must not reach
   GitHub yet. The command refuses a commit whose CHANGELOG.md lacks the 0.2.0 section, and a commit other than the last
   beta's unless `--allow-new-commit` is given too.

   Leave out `--ipad-build`, here and in step 7: the build that carries the release, if there is one, is the candidate's
   or an earlier beta's, and that beta's tag records it. The flag is only for a new iPad build made for the stable
   version itself, uploaded after the candidate's. The command accepts only a number higher than the last recorded one,
   so it refuses the candidate's own number. With the flag, the command adds the line about TestFlight to the GitHub
   release itself, so leave it out of `notes.md`.
6. **Build the server image and the desktop installers.** The two can run at the same time:
   - `pnpm release image 0.2.0` builds the image and loads it into Docker on this computer.
     [Check it](#checking-an-image-before-pushing-it), then `pnpm release image 0.2.0 --push` pushes `:0.2.0`, `:0.2`
     and `:latest`. From then on the image is published, a little before the release.
   - `pnpm release desktop 0.2.0` (with `--signed` once a system is signed), without `--upload`. Unlike the iPad build, the
     installers are built again, with the stable version number.
7. **Publish the release.** Delete the local tag and make the real one, from the same commit:

   ```sh
   git tag -d v0.2.0
   pnpm release tag 0.2.0 --ref v0.2.0-beta.N --notes notes.md --push --github-release
   ```

   This publishes the notes as the GitHub release, which becomes "latest", so that servers with the update check see it.
8. **Attach the installers at once.** `pnpm release desktop 0.2.0 --skip-build --upload`, from the checkout that built
   them in step 6. Every stable app now reads this release: until the files are
   attached, those apps find no update, and a check by hand says that it failed.
9. **Promote the iPad build**, if the version has one. Add its TestFlight build to the group "Occasional builds".
   Nothing is rebuilt. When the App Store comes, this is the build submitted for review. Without one, skip this step.
10. **Deploy it to app.nibloft.com**, with a snapshot first. It stays on the version its operator set until they change it.
11. **Start the next version** when its first beta is near: `pnpm release bump 0.3.0` in a pull request.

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
  [mobile-source.yml](../.github/workflows/mobile-source.yml)). This repository has been public since 18 December 2026.
  The workflow, which publishes the source of one exact build, waits for GitHub Actions.
- **Server first.** iPad builds talk to whichever server their user signs in to, usually app.nibloft.com on a stable
  version. A feature that needs a newer server reaches testers only once that server is deployed.

## The desktop app

The Electron app in `apps/desktop` ([DESKTOP.md](DESKTOP.md)) connects to a Nibloft server and updates itself from the
GitHub releases of this repository.

- **The same version and tag** as everything else: it shows a server's web app, so a desktop 0.4.0 is tested against
  server 0.4.0. A beta is the same code built with the beta's version string; a stable version is a new build with the
  stable version number, not the beta promoted.
- **Every release carries the desktop files**, beta or stable. The updater reads the newest release (a beta app) or the
  "latest" one (a stable app), and finds nothing in a release without the files until they are attached.
  Tags made before the Electron app existed (up to `v0.2.0-beta.1`) cannot get installers.
- **Building and attaching.** `pnpm release desktop <version> [--signed]` exports the tagged commit, installs its
  dependencies and builds the installers of all three systems into `apps/desktop/release/<version>/`. Once the release is
  published, `pnpm release desktop <version> --skip-build --upload` attaches them to it. Run both from the same checkout:
  the folder is inside it, and the second command uploads what the first one put there. `--upload` without `--skip-build`
  does both in one go, for a release that is already published. It checks first that the release exists, is not a
  draft, and is a pre-release exactly when the version is a beta. The tag must exist locally, also with
  `--skip-build`. For a tag made before the Electron app existed it says so and stops.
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
- **Visibility.** The repository is public, so installed apps find its releases without signing in.

The same steps are in a workflow, [desktop.yml](../.github/workflows/desktop.yml), for GitHub's runners. It is dormant
and has never run. Once GitHub Actions is back, use the workflow or the command for a release, not both.

## Where builds run

GitHub Actions is switched off, by choice, although the repository is public. For now everything runs on the Mac:

- **Server image**: `pnpm release image`. It builds for linux/amd64 under emulation. It can run at the same time as the
  desktop build. If Docker Desktop's credential helper makes `buildx` push anonymously ("failed to fetch anonymous
  token"), see [Pushing without the credential helper](#pushing-without-the-credential-helper).
- **iPad app**: the TestFlight route above.
- **Desktop installers**: `pnpm release desktop`, on the Mac, for all three systems: it cross-builds the Windows and
  Linux installers. Only a macOS build can be signed there; Windows signing needs a Windows computer.
- **Checks**: run locally before merging; pull requests get no CI.

### Checking an image before pushing it

Without `--push`, `pnpm release image <version>` only loads the image into Docker on this computer. Start it on an empty
data folder, then on a copy of each kept database of an earlier release (see [Rules](#rules)). From the root of the
checkout, with the version that was just built:

```sh
version=0.2.1
for kept in "" apps/server/test/fixtures/release-v*/; do
  data="$(mktemp -d)"
  if [ -n "$kept" ]; then
    gunzip -c "${kept}nibloft.db.gz" > "$data/nibloft.db"
    cp "${kept}nibloft.db.mobile-generation" "$data/"
    cp -R "${kept}files/." "$data/"
  fi
  echo "== ${kept:-empty data folder}"
  docker run -d --name nibloft-check --pull never --platform linux/amd64 -p 127.0.0.1:3999:3000 \
    -e APP_SECRET=release-fixture-secret -e APP_URL=http://localhost:3999 -e UPDATE_CHECK=false \
    -v "$data:/data" "ghcr.io/tinkerlyn/nibloft:$version"
  curl -fs --retry 60 --retry-delay 2 --retry-all-errors http://127.0.0.1:3999/api/health || echo 'no answer'
  echo
  docker logs nibloft-check
  docker stop nibloft-check && docker rm nibloft-check
  sqlite3 "$data/nibloft.db" 'SELECT count(*) FROM __drizzle_migrations; SELECT count(*) FROM _nibloft_mobile_migrations; PRAGMA integrity_check;'
  rm -rf "$data"
done
git show "v${version}:apps/server/migrations/meta/_journal.json" | grep -c '"tag"'
git ls-tree --name-only "v${version}" apps/server/migrations/mobile/ | grep -c '\.sql$'
```

Each start must answer `/api/health` with `"version"` as just built and log nothing at `"level":50` (an error) or above.
After it, the database must show two counts equal to the two that the last two commands print (the database's
migrations, then the iPad's), and `ok`. Then run the same `pnpm release image` command with `--push`. It builds from
Docker's cache, so as long as nothing cleared that in between, it pushes the image that was checked (only the record of
the build attached to it differs).

### Pushing without the credential helper

Give Docker a configuration folder of its own for the push. Its `config.json` holds the registry login itself, names no
credential helper, and the folder links to Docker Desktop's plugins: without them Docker doesn't know `buildx`. The token
needs `write:packages`; `$GHCR_USER` is its GitHub user and `$GHCR_TOKEN` the token.

```sh
export DOCKER_CONFIG="$(mktemp -d)"     # readable by you alone
ln -s /Applications/Docker.app/Contents/Resources/cli-plugins "$DOCKER_CONFIG/cli-plugins"
(umask 077; printf '{"auths":{"ghcr.io":{"auth":"%s"}},"credsStore":""}\n' \
  "$(printf '%s:%s' "$GHCR_USER" "$GHCR_TOKEN" | base64 | tr -d '\n')" > "$DOCKER_CONFIG/config.json")
docker buildx version                   # finds the plugin
pnpm release image <version> --push
rm -r "$DOCKER_CONFIG"; unset DOCKER_CONFIG
```

The file holds the token in readable form (base64 is no protection), so delete the folder right after the push, also when
the push failed.

### Before switching GitHub Actions on

GitHub's standard runners are free for a public repository, macOS included. With Actions on, the tag push builds the
image, pull requests are checked again, and the iPad build and its source release can move into workflows. The desktop
installers already have one, [desktop.yml](../.github/workflows/desktop.yml), which builds each system on its own runner.
The commands stay the same; only where they run changes. For a given release, use the desktop workflow or
`pnpm release desktop`, not both.

The desktop workflow starts on every pushed `v*` tag, builds with the signing secrets and writes to releases, so it
is set up with care before Actions is switched on (the top of the workflow file has the list too, with the names of the
secrets).

Already there: the tag ruleset for `v*`, which restricts creating, updating and deleting tags, with administrators as the
only bypass. A tag starts a signed build, so only an administrator may push one. `pnpm release tag --push` goes through that
bypass, and GitHub says so in its answer to the push.

Built into the workflow:

- Its build jobs (one per system) only read the repository and take the signing secrets from the `desktop-release`
  environment. Separate attach jobs, which never see the secrets or run the build, alone can write to the release.
  They check the files against the tag, with the same rules as `pnpm release desktop <version> --upload`.

Still to set up:

- The environment `desktop-release`, with required reviewers (an administrator approves every release build, also one
  started by hand) and deployments limited to the tag pattern `v*`.
- The signing secrets stored as secrets of that environment, not as repository secrets.

## Hosting and the private services

- **app.nibloft.com** runs stable versions with real data. Its operator sets the exact version, so a new release changes
  nothing there until they deploy it.
- **beta.nibloft.com** runs betas with its own data. It follows the image tag `:beta` by itself.
- **Hosted services** that only nibloft.com needs (billing, the plan catalogue and prices, metered AI, setting up
  dedicated instances, hosting configuration) live in the private repository `tinkerlyn/nibloft-cloud`, under its own
  licence. They run next to the unchanged public image and talk to it through its HTTP API.
- **The boundary.** Nibloft is under the AGPL, so anything that runs inside the server belongs here, in this repository,
  as a general feature that self-hosters can use too, off or unlimited by default (limits per account, feature
  switches, usage counters, an upgrade link, the AI endpoint). Nibloft Cloud only decides the values. It never copies
  code from this repository, and this repository never depends on it.

## Rules

- **Upgrades are tested from the last stable version.** `apps/server/test/release-upgrade.test.ts` upgrades the databases
  that the released v0.2.0, v0.3.0, v0.4.0, v0.5.0 and v0.6.0 servers wrote. After a stable release that adds a migration or
  changes how data is written, make one with that version too. A patch that does neither needs none, because the previous
  release's database still represents it (0.3.1 needed none). To tell, run
  `git diff --stat v0.3.0 v0.3.1 -- apps/server/migrations` with the two tags: it covers the database's and the iPad's
  migrations and prints nothing when the patch has none. Then read its pull requests for changes in what the server
  stores. `apps/server/test/fixtures/release-v0.6.0.ts` says how to make one. It works mostly through that server's API,
  and calls the server's own history and collaboration helpers directly for page versions and some page contents. The
  older databases stay as long as people may still upgrade from them.
- **A stable version is the last beta's commit**, and that beta already carries the version's changelog. Anything
  else becomes a new beta first.
- **A beta is never "latest"** on GitHub, so that no server is offered it.
- **Every release carries the desktop files**, installers and manifests, betas included (see
  [The desktop app](#the-desktop-app)). Until they are attached, installed apps find nothing in it.
- **Once signed, always signed.** When a system's installers have been signed (macOS, or Windows), every later release
  must be signed too: a signed app refuses an unsigned update, so people would be stuck on the old version. The setting
  that enforces it is `desktopMustBeSigned` in `scripts/release/lib.mjs`, empty today: `pnpm release desktop <version> --upload`
  refuses unsigned installers for the systems named there. Add `"mac"` in the change that switches macOS signing on
  (together with cookie encryption, see [DESKTOP.md](DESKTOP.md#signing)) and `"win"` in the one that switches on Azure
  Trusted Signing.
- **Published tags never move and are never deleted.** A bad release is followed by a new version. A tag that was only
  made locally, to build from it, is not published yet: keep it off GitHub until the release (see
  [Cutting a beta](#cutting-a-beta)).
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
  with `gh release create` (`--prerelease` for the beta). Nothing then checks the changelog: commit the 0.2.1 section on
  the branch before the release candidate, because the image reads it. Then bring the fix and the section to `main`.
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

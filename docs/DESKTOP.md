# The desktop app

Nibloft for Windows, macOS and Linux: an app that connects to a Nibloft server, hosted or self-hosted, and shows its
web app in its own window. It is built with [Electron](https://www.electronjs.org/), structured after the desktop app of
[T3 Code](https://github.com/pingdotgg/t3code) (MIT), and lives in `apps/desktop`.

- [What it does](#what-it-does)
- [Installing it](#installing-it)
- [Updates](#updates)
- [Known limits](#known-limits)
- [Where its data lives](#where-its-data-lives)
- [How it works](#how-it-works)
- [Signing in](#signing-in)
- [Running it from the code](#running-it-from-the-code)
- [Building the installers](#building-the-installers)
- [Trying updates locally](#trying-updates-locally)
- [Signing](#signing)
- [Releasing](#releasing)

## What it does

- **The web app in a window.** The interface, sign-in, single sign-on and offline mode are those of the web app in a
  browser: the app adds a window, menus and updates, not another interface. There is no "On this computer" mode and no
  desktop Sync any more, and the server no longer has the code behind them.
- **Single sign-on in the browser.** With an up-to-date server, "Sign in with …" opens the
  person's own browser: they sign in there, confirm that the desktop app may sign in, and the app comes to the front
  signed in. "Sign in with your browser" does the same without single sign-on, for passkeys, password managers and
  everything else a browser does better. Signing in with a password in the window works as before. See
  [Signing in](#signing-in).
- **A server picker.** The first window lists saved servers, each with a name. Adding one checks that the address is a
  Nibloft server by asking `/api/health`: HTTPS first, then HTTP when no scheme was typed and HTTPS failed, with a
  warning for HTTP to a computer other than this one. The last server reopens at start. *Switch Server…* in the menu
  (Ctrl+Shift+O, Cmd+Shift+O on macOS) goes back to the picker. Servers saved by the earlier Tauri app are imported
  once, the first time the new app starts.
- **Five languages.** The menus, the picker, the dialogs and the right-click menu are in English, French, German,
  Spanish and Italian, chosen by the system language.
- **Links.** Links to other sites open in the default browser. Pages of the connected server that the web app opens in
  a new tab ("Open in new tab", attachments, PDFs) get their own app window, in the same session, so they are signed
  in.
- **Window.** Its size and position are remembered. Only one instance runs: starting the app again brings its window
  to the front.
- **Permissions.** The connected server may show notifications, write to the clipboard, go full screen (for embedded
  videos) and use the location (the Map plugin). Camera and microphone are never granted, and nobody else gets
  anything.
- **Removing a server** in the picker also deletes what the app kept for it on this computer: its cookies (so it is
  signed out), offline copies, service worker and caches. If another saved server has the same address, nothing is
  deleted. Offline edits that were not yet synced to the server are lost with it.

## Installing it

Installers are attached to the [GitHub releases](https://github.com/tinkerlyn/nibloft/releases) of the repository (see
[Releasing](#releasing)). Builds are not signed yet, so each system warns the first time.

| System | File | First open |
|---|---|---|
| macOS (Apple silicon, Intel) | `Nibloft-<version>-arm64.dmg`, `Nibloft-<version>-x64.dmg` | Drag Nibloft to Applications. Gatekeeper blocks the first open: in System Settings › Privacy & Security, choose Open Anyway next to the message about Nibloft. |
| Windows (x64, arm64) | `Nibloft-<version>-x64.exe`, `Nibloft-<version>-arm64.exe` | A one-click installer for the current user, without administrator rights. SmartScreen warns: choose More info › Run anyway. |
| Linux (x86_64, arm64) | `Nibloft-x86_64.AppImage`, `Nibloft-arm64.AppImage` | Make the file executable and run it. |
| Linux, Debian and Ubuntu | `Nibloft-<version>-amd64.deb`, `Nibloft-<version>-arm64.deb` | Install it with the system's package tool. |

The macOS installer needs macOS 13 or later. The Windows and Linux installers are cross-built on a Mac and, as of this
writing, have not been run on real machines.

## Updates

The app checks for a new version 15 seconds after it starts, every hour and 15 seconds after the computer wakes up. A
check that fails is tried once more two minutes later. *Check for Updates…* in the menu checks at once. A new version is
downloaded in the background and the web app's sidebar shows "Restart to update". A server whose web app is too old to
show that gets a message box from the app instead, once per version.

The feed is the GitHub releases of `tinkerlyn/nibloft`. An app on a beta version is offered the newest release, beta or
stable. An app on a stable version is offered stable versions only.

What an installation does with a new version:

| Install | Updates |
|---|---|
| macOS, signed with a Developer ID and notarized | Downloads in the background, installs on restart |
| macOS, unsigned (today's builds) | Tells you a new version exists and offers "Open the Download Page", which opens its release page. Downloads nothing |
| Windows (per-user installer) | Installs on restart, signed or not |
| Linux AppImage | Replaces itself, restarts |
| Linux deb | Tells you and links to the release page |
| Development runs | Off |

macOS cannot install an update that is not signed like the running app, which is why an unsigned build can only point
at the release page. `NIBLOFT_DISABLE_AUTO_UPDATE=1` turns updates off in any build.

The repository is public, so a check needs no sign-in. For the minutes between a release being published and its desktop
files being attached there is nothing to update from: automatic checks stay quiet, and *Check for Updates…* says that the
app couldn't check and to try again later.

What happens is logged to `updates.log` in the app's [logs folder](#where-its-data-lives). Nothing published to update
from (a release still being uploaded, a release without desktop files) is one quiet INFO line per check, not a warning.

## Known limits

- **Google sign-in with older servers.** Google refuses sign-in in embedded browsers. An up-to-date server sends single
  sign-on to the system browser, where Google works. An older server keeps it in the window, where Google sign-in will
  probably fail; other providers are not affected.
- **Passkeys** in the window depend on the system: Windows Hello on Windows, security keys elsewhere, no Touch ID in an
  unsigned macOS build. "Sign in with your browser" uses the browser's passkeys instead (iCloud Keychain, a password
  manager, a phone).
- **Unsigned builds** are warned about by the system, see [Installing it](#installing-it).
- **Untested installers.** The Windows and Linux installers have not been run on real machines yet.

## Where its data lives

The app's data folder is `Nibloft` in the system's application data folder. A development run uses `Nibloft Dev`
instead, so it never touches an installed app's data.

| System | Data folder | Logs |
|---|---|---|
| macOS | `~/Library/Application Support/Nibloft` | `~/Library/Logs/Nibloft` |
| Windows | `%APPDATA%\Nibloft` | `%APPDATA%\Nibloft\logs` |
| Linux | `~/.config/Nibloft` | `~/.config/Nibloft/logs` |

In the data folder:

- `profiles.json`: the saved servers (name, address, last version seen, last use) and the one to reopen. No password is
  stored: a session is the window's cookie, as in a browser.
- `window-state.json`: the window's size and position.
- Chromium's own files: the cookies of signed-in sessions and the web app's offline copies.

The logs folder holds `updates.log` (about 512 KB at most; a full one becomes `updates.old.log`, so at most two
files stay). It records updates only: versions, checks and their results. Addresses and page contents stay out, and a
password in a mirror's address is removed from a line.

To remove the app's data, quit the app and delete its data folder (and the logs folder on macOS). Signing in again and
adding the servers again is then needed.

`--user-data-dir=<path>` on the command line gives any run, installed or not, a throwaway profile in that folder, logs
included. For a development run, `NIBLOFT_DESKTOP_USER_DATA=<path>` does the same.

## How it works

The code is in `apps/desktop`:

| Path | What is in it |
|---|---|
| `src/main.ts` | Start: identity and data folder, single-instance lock, permissions, wiring |
| `src/app/` | `identity.ts` (name and data folder), `shell.ts` (the picker or the connected server), `log.ts` |
| `src/window/` | The window, its saved state, the right-click menu, navigation policies, crash recovery, spell checking |
| `src/security/` | The rules for navigation, new windows and permissions |
| `src/servers/` | The server check (`probe.ts`) and the saved servers (`profiles.ts`) |
| `src/launcher/`, `launcher/` | The picker page, served from `nibloft-desktop://launcher/` |
| `src/ipc/` | Channels and the checks on who may call them |
| `src/menu/`, `src/i18n/` | The application menu; the texts in five languages |
| `src/updates/` | Update policy, state machine, scheduler, controller and dialogs |
| `src/preload.ts` | The bridge, exposed to pages |
| `build.mjs`, `scripts/` | The esbuild bundle and the scripts (see below) |
| `resources/` | Icons and macOS entitlements |
| `test/` | Tests |

**The picker** is a page of the app itself, served from the `nibloft-desktop` scheme, not a web page from the network.
Its own policy forbids it to make requests, so the check of an address runs in the main process, in a session of its
own that shares no cookies with the window, but uses the same network settings (proxies, certificates).

**The bridge.** The web app and the app talk through `window.nibloftDesktop`, described in
`packages/shared/src/desktop.ts`: the platform, the app version and the update state, with calls to check, download and
install. The web side is `apps/web/src/lib/desktop.ts` and the sidebar notice `apps/web/src/components/DesktopUpdateNotice.tsx`.
The web app detects the app by the bridge's presence. A server can be newer or older than the app showing it, so the
bridge is only types, and an older web app that does not use it still works.

**Security.** The window shows a remote site, so the app assumes that page is not trusted with the computer.

- The window is sandboxed, with context isolation, without Node integration and without the `<webview>` tag.
- The bridge is exposed only on the picker and on pages of the connected server, never on another site that the window
  passes through, such as an identity provider. Every IPC call is checked again in the main process: it must come
  from the main window's top-level frame, not a child window or an embedded frame, and that frame must be on a page
  allowed for that channel.
- Navigation, new windows and permissions are decided by pure functions in `src/security/` (and `src/origins.ts`), wired
  to Electron in `src/window/policies.ts`. In short: the connected server's pages may navigate within it; a link from
  the server to another site opens in the browser; a redirect from the server to another http(s) address is followed,
  and the site it leads to may move between its pages and send the window back; `mailto:` goes to the mail app;
  `file:`, `data:`, `javascript:` and other schemes are refused. Single sign-on now happens in the browser, but these
  redirects are still needed and were left as they are: for single sign-on in the window with older servers, for plugins that connect an account (their `/api/plugins/<id>/…` routes redirect to the provider and back),
  for attachments the server sends to its storage bucket (`FILES_S3_REDIRECT`), and for servers behind a proxy that
  signs people in first. The main window only reaches another site through a redirect during a navigation the
  server's pages or the app started, so no narrower rule could tell these apart from a sign-in.
- One kind of address is refused, unless the server is itself on this computer: this computer
  (`localhost` and its subdomains, `127.0.0.0/8`, `0.0.0.0`, `[::1]`, in any spelling the URL parser accepts, such as
  `127.1` or `[::ffff:127.0.0.1]`). The rule looks at the address as written, so a name that only resolves to this
  computer (an `/etc/hosts` entry, a public DNS name pointing at 127.0.0.1, DNS rebinding) is not covered. It covers
  the window's own page loads and redirects; frames, `fetch` and images inside a page follow Chromium's ordinary
  rules, not this one. No identity provider, plugin connection or bucket on the internet needs it, and
  the app's own sign-in listener and other programs' local servers live there. A redirect or a hop of an identity
  provider's page there is refused; the window then goes back to the server's start page (to the picker if that
  happened moments ago already, for a server whose start page leads there). A link to such an address from the
  server's pages still opens in the browser, like any other link. Private network addresses (`10.x`, `192.168.x`, …)
  are not affected: self-hosters run identity providers and buckets there. A server on this computer (development,
  or a self-hoster on the same machine) keeps every rule above unchanged.
- A window opened by a page ("Open in new tab", an attachment) is allowed only for the server's own pages, asked for
  by the server's own pages (except the start of single sign-on, the administrators' "Try signing in", which goes to
  the browser so that the settings are tried in a real browser without replacing the app's session): a request from another site, such as an embed in a note, is refused, and so is any request
  once 20 such windows are open. These windows have no bridge, and every link in them that leaves the server goes to
  the browser, even from a page that came from another site (a PDF served from a storage bucket, say).
- A link that a page hands to the browser or the mail app goes out only while the window has focus, and at most one
  per second across all windows, so that an embed cannot open tab after tab. The right-click menu's "Open link" is
  the person's own choice and is not limited.
- A page cannot stop the app from closing, quitting or switching server: a `beforeunload` prompt is ignored.
- A window showing a page of another site, such as an identity provider, is titled with that site's address, never the
  server's name, so that it cannot pass for the server in a window without an address bar.
- Permissions follow the list in [What it does](#what-it-does) and everything else is refused.
- Certificate errors are never bypassed: the picker shows the person why a server cannot be opened.
- The packaged app flips Electron fuses: it cannot run as Node, takes no Node options or inspector from the command
  line, loads only from its `app.asar` (checked against a hash on macOS), and grants `file://` no extra privileges.
  Cookie encryption is off for now: it keeps its key in the keychain, and each update of an unsigned macOS app would
  ask for keychain access again. It is switched on together with macOS signing.

`src/security/`, `src/window/policies.ts` and their tests (`test/navigation.test.ts`, `test/policies.test.ts`) are the
reference, not this summary.

## Signing in

Identity providers such as Google refuse sign-in inside an app's embedded browser. So, with a server that has it, the
app signs in through the system browser, as many desktop apps do (OAuth for native apps, RFC 8252: a loopback
redirect with PKCE):

1. The web app's "Sign in with …" (or "Sign in with your browser") calls `signInWithBrowser({ next })` on the bridge,
   and shows "Continue in your browser", with "Open the browser again" and "Cancel".
2. The app listens on `127.0.0.1`, on a port the system picks, for this one sign-in, and opens
   `<server>/oauth/authorize?client_id=nibloft-desktop&response_type=code&redirect_uri=http://127.0.0.1:<port>/callback&code_challenge=…&code_challenge_method=S256&state=…&device_name=…&platform=…&app_version=…`
   in the default browser. The address is built only from the server's saved address and values the app makes; the
   page gives nothing but `next`, which stays in the app.
3. In the browser, the person signs in as usual (password, two-factor code, passkey, single sign-on), then sees
   "Sign in to the Nibloft desktop app on this computer?" with their account and the computer's name. The page always
   asks, even when the browser was signed in already: another program on the computer could start a sign-in of its
   own and send the person the link, and only their choice tells the two apart. Continue sends the browser to the
   app's listener with a code; Cancel sends it there with a refusal.
4. The app checks the answer (the `Host` header must be `127.0.0.1:<port>`; exactly one `state`, `iss` and `code` or
   `error`; the state, compared in constant time; `iss` must be the server's address). A request without the right
   state is answered 400 and ignored, so a stray request cannot end a sign-in. It then exchanges the code with its
   verifier at `POST /api/auth/desktop/token`, from the main process, through the window's own network session: the
   server's answer sets the session cookie, as any sign-in does, directly in the window's cookie jar. The browser tab
   says "Signed in to Nibloft. You can close this tab." and the listener closes.
5. The window shows `next` (a path of the server only) and comes to the front: restored if minimised, focused; on
   Windows and Linux, where the system may refuse to give the focus, its taskbar entry flashes instead.

A sign-in ends after five minutes, with Cancel, when the window switches or leaves the server, closes, or the app
quits, and when another one starts. When a sign-in ends early, the app stops the exchange and removes any session
cookie it set.

Only the connected server's pages may start one (not the picker, not another site in the window, not a child window or
a frame), only within a few seconds of a click or key press of the person in the page (the preload reads
`navigator.userActivation`, which a page cannot fake), only while the window has the focus, and at most once every two
seconds. Starts with no click or key press in the window since the previous one wait twice as long each time, up to
five minutes, and the window takes the focus from other apps only once per click or key press in it (otherwise it
only bounces in the Dock or flashes in the taskbar). A server's approval page could complete a sign-in without the
person; these rules keep that from turning into a loop of browser tabs and focus grabs.

**How long the session lasts.** The app's session ends when the browser session that approved it would have ended,
and never later: at most 30 days after a password sign-in, and for single sign-on no later than the browser's own
session (its provider's session length, counted from the sign-in at the provider). It also keeps that browser
session's sign-in time, so approving another sign-in from the app's own session (or the iPad's from it) gives nothing
more than approving from the original browser session. The server side is described in
[API.md](API.md#desktop-app-sign-in).

**What this does not protect against.** The approval click in the browser is the only defence against a sign-in
someone else started: the computer's name on the approval page is whatever the program that started the sign-in sent.
On a computer shared by several people, another local user who can read the browser's command line (on Linux, under
`/proc`) can see the approval address while it opens, and race the app's listener with an answer of their own: they
could sign the app in to their own account, or end the sign-in. Showing a short confirmation code both in the app and
on the approval page would close these; it is not built.

**Older servers and older apps.** Nothing needs to be switched on: a server's web app that knows the bridge call comes
from a server that has the endpoints. With an older server, its web app never calls it, and single sign-on stays in
the window as before. An older app has no such call, and the web app keeps the in-window sign-in for it.

## Running it from the code

```bash
pnpm install                                   # does not download Electron
pnpm dev                                       # a server to connect to, on http://localhost:5173
pnpm --filter @nibloft/desktop desktop:dev     # fetches Electron on first use
pnpm --filter @nibloft/desktop test            # tests
```

`desktop:dev` bundles the app and starts it as "Nibloft Dev", with a data folder of its own, so it starts with no saved
servers and never reads an installed app's. In the picker, add `http://localhost:5173`. `pnpm --filter @nibloft/desktop typecheck`
checks the types.

### Trying the sign-in through the browser

`apps/server/test/oidc-fake-runner.ts` runs a fake identity provider on this computer that signs any browser in at
once as a test person (`--email`, `--port`): it prints the issuer, client ID and secret to enter in Administration ›
Single sign-on of a throwaway server (with "New accounts" set to anyone). Never point a real server at it.

Two environment variables help automated tests. A development run reads them; an installed app ignores them:

| Variable | Effect |
|---|---|
| `NIBLOFT_DESKTOP_SIGNIN_URL_FILE=<path>` | Writes the sign-in address to that file instead of opening the browser, for a test to open it in a browser of its own. |
| `NIBLOFT_DESKTOP_SIGNIN_TIMEOUT_MS=<ms>` | Waits that long instead of five minutes. |

## Building the installers

```bash
pnpm --filter @nibloft/desktop desktop:dist -- [--platform mac|win|linux|all] [--arch arm64|x64|all] \
  [--version x.y.z[-beta.N]] [--signed] [--out <dir>]
```

The result is in `apps/desktop/release/<version>/` (or `--out`), with `build-stamp.json`: the version and, for each
system, the commit, whether the working tree was clean, whether it was signed and its architectures.
`pnpm release desktop` passes the tagged commit with the internal option `--from-archive`. The platform defaults to this computer's, the
architecture to all, the version to the package's. A beta is the same code built with the beta's version string.
All three systems can be built on a Mac. A full build makes 20 files:

| System | Files |
|---|---|
| macOS | `Nibloft-<v>-arm64.zip` and `.dmg`, `Nibloft-<v>-x64.zip` and `.dmg`, a `.blockmap` for each, `latest-mac.yml` |
| Windows | `Nibloft-<v>-x64.exe`, `Nibloft-<v>-arm64.exe`, a `.blockmap` for each, `latest.yml` |
| Linux x64 | `Nibloft-x86_64.AppImage`, `Nibloft-<v>-amd64.deb`, `latest-linux.yml` |
| Linux arm64 | `Nibloft-arm64.AppImage`, `Nibloft-<v>-arm64.deb`, `latest-linux-arm64.yml` |

The `.yml` files are the update manifests that installed apps read. The AppImage's name carries no version on purpose:
the updater replaces an installed AppImage in place only when its name stays the same. The zip is what the macOS updater
downloads; the dmg is for people. Nothing is signed without `--signed`.

The folder also holds files that are never uploaded: `build-stamp.json`, electron-builder's `builder-debug.yml`, and the
unpacked apps the installers were made from (`mac`, `mac-arm64`, `win-unpacked`, `win-arm64-unpacked`, `linux-unpacked`,
`linux-arm64-unpacked`). `pnpm release desktop <version> --upload` picks the 20 files itself. The folder is not in git
and can be deleted after the upload.

## Trying updates locally

`apps/desktop/scripts/mock-update-server.mjs` serves a folder as an update feed:

```bash
node apps/desktop/scripts/mock-update-server.mjs <folder> [port] [kilobytes per second]
```

The folder is a build output, with the manifests and the files they list. The port is 3999 by default, on `127.0.0.1`
only; a speed limit makes a download last long enough to watch. An empty folder answers 404 to everything, like a
release without desktop files.

The app reads these environment variables (documented at the top of `apps/desktop/src/updates/index.ts`):

| Variable | Effect |
|---|---|
| `NIBLOFT_DESKTOP_UPDATE_URL=<url>` | Reads updates from a generic feed at that address instead of GitHub: a mirror, or the mock server. An installed app accepts only https, or http on the same computer (`localhost`, `127.x.x.x`, `[::1]`); any other address is ignored, with a warning in the log. A development run takes any http(s) address. An installed app is still bound by Squirrel.Mac's signature check on macOS and, for a signed app, by the publisher check on Windows. |
| `NIBLOFT_DESKTOP_DEV_UPDATES=1` | With the URL above, a development run checks and downloads as an installed app would. On macOS it behaves like an unsigned build and points at the release page. `signed` instead of `1` behaves like a signed build and downloads up to "downloaded". Installing cannot work in a development run on macOS. Installed apps ignore this variable. |
| `NIBLOFT_DISABLE_AUTO_UPDATE=1` | Turns updates off (also `true`, `yes`, `on`). |

For example:

```bash
NIBLOFT_DESKTOP_UPDATE_URL=http://127.0.0.1:3999/ NIBLOFT_DESKTOP_DEV_UPDATES=signed \
  pnpm --filter @nibloft/desktop desktop:dev
```

## Signing

Signing is off today and built in. `--signed` fails early and names what is missing, before the long build starts. With
`--signed`, electron-builder is told to fail rather than leave an unsigned app behind.

**macOS** needs a "Developer ID Application" certificate and an App Store Connect API key for notarization. It can only
be done on a Mac. For the owner:

1. In the Apple Developer account (as Account Holder), under Certificates, add a Developer ID Application certificate.
   Make the certificate request in Keychain Access (Certificate Assistant › Request a Certificate from a Certificate
   Authority, saved to disk). Download the `.cer` and open it.
2. Either leave the certificate in the login keychain and set `CSC_NAME="<name> (<TEAMID>)"` (the "Developer ID
   Application: " prefix may be left out or kept), or export a `.p12` and set `CSC_LINK=<path or base64>` and
   `CSC_KEY_PASSWORD`. `CSC_LINK` must be a file path or base64, not a web address, and `openssl` must be installed:
   the build reads the `.p12` with it to check the certificate. The build refuses a certificate that is not a
   "Developer ID Application" one (an "Apple Development" certificate is not enough) and signs with that identity only.
3. In App Store Connect, under Users and Access › Integrations › App Store Connect API › Team Keys, create a key with
   Developer access. Download `AuthKey_<KEYID>.p8` (it can be downloaded once only) and set `APPLE_API_KEY=<path to the
   .p8>`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.
4. In the same change that switches signing on, add `"mac"` to `desktopMustBeSigned` in `scripts/release/lib.mjs` and
   set `enableCookieEncryption: true` in the fuses of `apps/desktop/scripts/build-desktop.mjs`. Then build and upload:
   `pnpm release desktop <version> --signed --upload`.
5. Check the result: `codesign -dv --verbose=2 Nibloft.app` shows `Authority=Developer ID Application`, and
   `spctl -a -vvv -t install Nibloft.app` says `source=Notarized Developer ID`.

A signed macOS app updates itself. **Once a system's installers are signed they must stay signed:** a signed app
refuses an unsigned update. `desktopMustBeSigned` in `scripts/release/lib.mjs` enforces this: it names the systems
whose unsigned installers `pnpm release desktop <version> --upload` refuses. It is empty today.

**Windows** is unsigned for now. Azure Trusted Signing can be switched on with `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
`AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`,
`AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME` and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`, all set, on a Windows
computer only. With `--signed` and none of them set, the Windows installers are built unsigned without an error. Add
`"win"` to `desktopMustBeSigned` in the change that sets Azure Trusted Signing up.

**Linux** installers are not signed.

## Releasing

The desktop app has the same version number and the same tags as everything else, and each release carries its
installers: see [The desktop app](RELEASING.md#the-desktop-app) in the release guide. They are built before the release is
published, with `pnpm release desktop <version> [--signed]`, which only needs the tag to exist locally. Right after the
release is published, `pnpm release desktop <version> --skip-build --upload` attaches them. The order of all steps is in
[Cutting a beta](RELEASING.md#cutting-a-beta) and [Making a version stable](RELEASING.md#making-a-version-stable).
`--upload` refuses a folder whose `build-stamp.json` does not match the tag's version and commit, or that was
built from a tree with changes. Tags made before the Electron app existed (up to `v0.2.0-beta.1`) cannot get installers; the
command says so.

A dormant workflow, [desktop.yml](../.github/workflows/desktop.yml), does the same on GitHub's macOS, Windows and Linux
runners once GitHub Actions is switched back on. It has never run. Once Actions is back, use the workflow or the
command for a release, not both. Its build jobs only read the repository and take the signing secrets from a
`desktop-release` environment; separate attach jobs alone can write to the release. How to set that up is in
[RELEASING.md](RELEASING.md#where-builds-run).

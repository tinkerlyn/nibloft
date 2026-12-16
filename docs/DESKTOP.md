# The desktop app

Nibloft for Windows, macOS and Linux, in `apps/desktop`. It is a [Tauri 2](https://tauri.app) app: a small native
program in Rust that shows the system's own web view (WebView2 on Windows, WebKit on macOS and Linux), so an
installer weighs a few megabytes.

- [What it does today](#what-it-does-today)
- [How it works](#how-it-works)
- [Running it from the code](#running-it-from-the-code)
- [Building the installers](#building-the-installers)
- [Signing](#signing)
- [What comes next](#what-comes-next)

## What it does today

- **Connect to a server.** The first window asks for the address of a Nibloft server (`notes.example.org`,
  `http://192.168.1.20:3000`). The app checks that a Nibloft server answers there (`/api/health`) before saving it.
  Without `https://` or `http://`, it tries HTTPS first, then HTTP; a server without HTTPS outside this computer gets
  a warning before connecting.
- **On this computer.** *Open* under "On this computer" starts Nibloft on the computer itself, with no server and no
  connection needed, and signs in at once (no account to create, no password). It is the same Nibloft as on a server,
  run in the background by the app; quitting the app stops it.
- **Sync with a server.** On this computer, *Sync* (bottom of the sidebar) links spaces of a Nibloft server: type its
  address, sign in there and pick the spaces. They come to the computer, work without a connection, and changes made
  on either side are merged every few seconds when the server can be reached, attached files and comments included.
  Who has access to a space is still managed on the server.
- **Several servers.** Each one is kept with a name; *Nibloft > Switch server…* (Ctrl/Cmd+Shift+O) goes back to the
  list. The last server opens by itself at start.
- **Like the browser, in its own window.** The interface is the server's own web app: sign-in (password, SSO, 2FA,
  passkeys where the system's web view offers them, as on Windows), updates of the server and the offline mode work as in a browser. Sessions are kept between launches.
- **Native touches.** Menus in French or English (from the system's language), copy and paste shortcuts on macOS,
  zoom (Ctrl/Cmd + = / - / 0), reload, one window only (launching again brings it to the front), size and position
  remembered, links that open a new tab go to the default browser.

## How it works

```
apps/desktop/
  launcher/           The server picker: plain HTML, CSS and JavaScript, no build step.
  src-tauri/
    src/lib.rs        The window, the commands the picker calls, links to the browser.
    src/profiles.rs   The saved servers (profiles.json in the app's config folder).
    src/probe.rs      Checking an address before saving it.
    src/menu.rs       The menu bar.
    capabilities/     What the picker may call.
    tauri.conf.json   Name, identifier, icons, installers. The version is read from apps/desktop/package.json.
```

The window first shows `launcher/`, then loads the chosen server's address.

**On this computer**, the app runs Nibloft's own server (`apps/server`) with a Node binary it ships, in the
background (`src/local.rs`):

- It listens on `127.0.0.1` only, on a port chosen at the first launch and kept: the web app's session and offline
  data belong to that address.
- Its data (database and files) lives in `local/data` in the app's data folder (`%APPDATA%\app.nibloft.desktop`,
  `~/Library/Application Support/app.nibloft.desktop`, `~/.local/share/app.nibloft.desktop`), next to its log
  (`local/server.log`) and its settings (`local/settings.json`: the port, and the `APP_SECRET` drawn at the first
  launch).
- Signing in needs no password: at each launch the app passes a random token to its server over a private pipe
  and verifies that the server is listening before requesting a one-time ticket over loopback.
  The web view opens `/api/desktop/session?ticket=…` to sign in, creating the computer's account on the first
  launch. In desktop mode, `/api/setup` also requires the
  token. Regular servers keep their first-run setup page. See `apps/server/src/routes/desktop.ts`.
- Quitting asks the server to close its database (`/api/desktop/quit`); if the app crashes, the server notices that
  its parent is gone and stops within 5 seconds.

### Sync

Any Nibloft records, in `sync_changes`, every change made to the pages, database columns, views, attached files,
comment threads and comments of a space (SQLite triggers, `migrations/0034_sync.sql` and `0035_sync_comments.sql`),
with the time of each field and each cell; what existed before is recorded once by the migration. Two routes give and take
them, for the members of the space: `GET /api/sync/:space/changes?since=…` and `POST /api/sync/:space/push`
(`apps/server/src/routes/sync.ts`). Merging (`apps/server/src/sync.ts`) keeps the latest change of each field or cell,
and merges the text of pages as the live editor does (Yjs), so that two people writing in the same page both keep
what they wrote. A change is never sent back to where it came from. Files are uploaded before the push that adds
them (`PUT /api/sync/:space/attachments/:id`) and downloaded from `/api/attachments/:id`. A push can only add, change
or delete the pusher's own comments.

The people named by the changes come with them: the computer gets a disabled account, which can't sign in, for each
author it doesn't know, and the account the space was linked with on the server is taken as the computer's own.

The computer's Nibloft links a space through the server's OAuth, as Claude's connectors do
(`apps/server/src/desktop-sync.ts`): it registers as an app, opens the server's consent page, and gets back a token
limited to the spaces picked there (stored encrypted with `APP_SECRET`). The space is created on the computer with the
same id, then synced every 20 seconds, and 4 seconds after a change made on the computer. *Stop syncing* forgets the
token on both sides and keeps the space, as it is, on the computer.

`scripts/prepare-local-server.mjs` gathers what is shipped, before each build: the server with its production
dependencies and the web app in `local-server/`, and Node (checked against its published checksum) in
`src-tauri/binaries/`. The script runs before `tauri build` and `tauri dev`. The installer includes Nibloft’s
licence and attribution, generated notices for the bundled dependencies and the licence from the bundled Node
distribution. The built-in picker can call six
desktop commands through a local-only capability (`src-tauri/capabilities/default.json`). Pages loaded from a
server have no IPC permissions, including for the app's saved server list and local server controls.

Saved servers live in `profiles.json`, in `%APPDATA%\app.nibloft.desktop` (Windows),
`~/Library/Application Support/app.nibloft.desktop` (macOS) or `~/.config/app.nibloft.desktop` (Linux). No password
is stored there: the session is the web view's cookie, as in a browser.

## Running it from the code

Rust (stable, 1.90 or newer) and, on Linux, the WebKitGTK libraries:

```sh
# Debian, Ubuntu
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev
```

Windows needs WebView2 (already there on Windows 10 and 11) and the Visual Studio C++ build tools; macOS needs the
Xcode command line tools. See [Tauri's prerequisites](https://tauri.app/start/prerequisites/).

```sh
pnpm install
pnpm --filter @nibloft/desktop desktop:dev     # the app, with a server to connect to (pnpm dev runs one on :5173)
cd apps/desktop/src-tauri && cargo test        # tests of the Rust side
```

### Checking drag and drop on Windows

Use the desktop app and a disposable space. Synthetic page events bypass WebView2's native drop handler.

1. In an editable page, drag a block by its handle below another block. Check that it moves once. Move a page
   in the sidebar and check that its new location survives a reload.
2. Save a small local `note.md` containing a heading and a paragraph. Drag it from Explorer into the editor and
   check for one attachment. Drop it into the file import dialog instead and confirm the import. Check that
   it creates a page with the paragraph.
3. Switch servers, then launch the app again while it's open. Repeat the block move in the existing window.
   With viewer access, check that dropping the file into a read-only page adds no attachment.

## Building the installers

`pnpm --filter @nibloft/desktop desktop:build` builds the installers of the current system in
`apps/desktop/src-tauri/target/release/bundle/`.

For the three systems at once, start the [Desktop workflow](../.github/workflows/desktop.yml) by hand: Actions ›
Desktop › Run workflow. It runs the Rust checks, then builds the installers on GitHub Actions and keeps them as the
run's artifacts (no release is made). Nothing else starts it: macOS and Windows runners cost many more Actions minutes
on a private repository.

| System  | Files                                    |
| ------- | ---------------------------------------- |
| Windows | `.exe` (installs for the user), `.msi`   |
| macOS   | `.dmg`, one for Apple chips, one for Intel |
| Linux   | `.AppImage`, `.deb`, `.rpm`              |

## Signing

The installers are not signed. Windows shows a SmartScreen warning ("More info > Run anyway") and macOS refuses to
open the app at first (right-click > Open, or System Settings > Privacy & Security > Open Anyway).

Nootion's workflow signed them (an Apple Developer ID for macOS, SignPath for Windows); Nibloft dropped that for now.
`apps/desktop/scripts/prepare-local-server.mjs` still signs the local server's native modules when
`APPLE_SIGNING_IDENTITY` is set, so macOS signing can come back by adding the certificate to the workflow
([Entitlements.plist](../apps/desktop/src-tauri/Entitlements.plist) is kept: Node compiles JavaScript as it runs).

## What comes next

See the plan: system notifications for reminders, a global shortcut for quick capture and automatic
updates.

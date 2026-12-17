# The desktop app

**Work in progress.**

The Tauri desktop app was removed in December 2026. The desktop app is being rebuilt with Electron, for Windows,
macOS and Linux. It is not available in this state of the repository.

The new app will connect to a Nibloft server and show its web app, with built-in updates. The old "On this computer"
mode and desktop Sync are not part of it.

The server's code for them (`apps/server/src/routes/desktop.ts` and `desktop-sync.ts`) is still there for now and is
unused.

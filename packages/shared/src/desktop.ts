// What the desktop app (apps/desktop) gives the web app of the server it shows. Types only: the desktop app and the web
// app are built and released separately, and a server can be newer or older than the app showing it.
//
// The bridge is `window.nibloftDesktop`, set only on the pages of the server the app is connected to (and on the app's
// own server picker). The web app detects the desktop app with `window.nibloftDesktop !== undefined`.

/**
 * Where the app's own update stands.
 * - `disabled`: this build can't update itself (a development run, or a package the system's package manager updates).
 *   `message` says why.
 * - `idle`: nothing checked yet. `checking`, then `up-to-date` or `available`.
 * - `manual`: a new version exists but must be installed by hand (`downloadUrl`).
 * - `downloading` (`downloadPercent`), then `downloaded`: ready to install on restart.
 * - `error`: the last check or download failed, `message` says how.
 */
export type DesktopUpdateStatus = "disabled" | "idle" | "checking" | "up-to-date" | "available" | "manual" | "downloading" | "downloaded" | "error";

/** "beta" for an app on a beta version, which is offered the next beta or stable version; "latest" otherwise. */
export type DesktopUpdateChannel = "latest" | "beta";

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  channel: DesktopUpdateChannel;
  currentVersion: string;
  /** Set from "available" on. */
  availableVersion: string | null;
  /** 0-100 while "downloading". */
  downloadPercent: number | null;
  /** Why updates are disabled, or the last error, in plain words in the system's language. */
  message: string | null;
  /** Where to get the installer by hand ("manual"). */
  downloadUrl: string | null;
  /** Milliseconds since the epoch of the last finished check. */
  checkedAt: number | null;
}

export interface NibloftDesktopBridge {
  readonly platform: "darwin" | "win32" | "linux";
  /** The desktop app's version, which may differ from the server's. */
  readonly appVersion: string;
  getUpdateState(): Promise<DesktopUpdateState>;
  /** Called with every change of the update state. Returns the function that stops listening. */
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void;
  checkForUpdate(): Promise<DesktopUpdateState>;
  downloadUpdate(): Promise<DesktopUpdateState>;
  /** Quits and installs a downloaded update. */
  installUpdate(): Promise<void>;
}

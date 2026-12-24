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

/**
 * How a sign-in through the system browser ended (`signInWithBrowser`).
 * - `cancelled`: the person cancelled it in the window, switched server, or started another one.
 * - `timeout`: nothing came back from the browser within five minutes.
 * - `busy`: refused for now: the window didn't have the focus, or another start came just before.
 * - `denied`: the person chose Cancel on the approval page in the browser.
 * - `failed`: anything else (the server refused the code, the server can't be reached).
 */
export type DesktopBrowserSignInResult = { ok: true } | { ok: false; code: "cancelled" | "timeout" | "busy" | "denied" | "failed" };

export interface NibloftDesktopBridge {
  readonly platform: "darwin" | "win32" | "linux";
  /** The desktop app's version, which may differ from the server's. */
  readonly appVersion: string;
  /** The connected server's cross-site account management link opens in the system browser. */
  readonly externalAccountManagement?: true;
  getUpdateState(): Promise<DesktopUpdateState>;
  /** Called with every change of the update state. Returns the function that stops listening. */
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void;
  checkForUpdate(): Promise<DesktopUpdateState>;
  downloadUpdate(): Promise<DesktopUpdateState>;
  /** Quits and installs a downloaded update. */
  installUpdate(): Promise<void>;
  /**
   * Signs the window in through the system browser: the browser opens the server's sign-in and approval page, and once
   * the person approves, the app signs the window in and shows `next` (a path of the server, "/" by default). Only on
   * the server's pages, in apps that have it (test with `typeof bridge.signInWithBrowser === "function"`); the
   * promise settles when the sign-in ends, after the window has started loading `next` on success.
   */
  signInWithBrowser?(opts: { next?: string }): Promise<DesktopBrowserSignInResult>;
  /** Stops a sign-in started with `signInWithBrowser`, which then settles with `cancelled`. */
  cancelBrowserSignIn?(): void;
}

// The native message boxes about updates, as data: which one fits a state, its words and what each button does.
// `index.ts` shows them with Electron's `dialog`. Used by the menu's "Check for Updates…" and by the one-time notice
// when a version is ready and no page shows it (`prompt.ts`).

import type { DesktopUpdateState } from "@nibloft/shared/desktop";

import { format } from "../i18n/language.js";
import type { MainStrings } from "../i18n/main.js";

export type DialogAction = "none" | "restart" | "open-download-page";

export interface UpdateDialog {
  /** Which situation, for tests and the log. */
  kind: "disabled" | "checking" | "up-to-date" | "found" | "downloading" | "ready" | "manual" | "check-failed" | "install-failed";
  type: "info" | "warning";
  message: string;
  detail: string;
  buttons: { label: string; action: DialogAction }[];
  /** The button Return presses; the cancel button is always the last one. */
  defaultId: number;
}

const ok = (s: MainStrings) => [{ label: s.ok, action: "none" as const }];

/**
 * The dialog for `state`, as the menu shows it once its check (if any) is done. `found`: this check just found the
 * version, which is now downloading: say so, rather than show a download at 0%.
 */
export function updateDialog(state: DesktopUpdateState, strings: MainStrings, appName: string, found = false): UpdateDialog {
  const s = strings;
  const values = { app: appName, version: state.availableVersion ?? "", percent: String(state.downloadPercent ?? 0) };
  const t = (text: string) => format(text, values);
  switch (state.status) {
    case "disabled":
      return { kind: "disabled", type: "info", message: t(s.updatesOffTitle), detail: state.message ?? "", buttons: ok(s), defaultId: 0 };
    case "downloaded":
      return {
        kind: "ready",
        type: "info",
        message: t(s.updateReadyTitle),
        detail: t(s.updateReadyDetail),
        buttons: [
          { label: s.restartNow, action: "restart" },
          { label: s.later, action: "none" },
        ],
        defaultId: 0,
      };
    case "manual":
      return {
        kind: "manual",
        type: "info",
        message: t(s.updateFoundTitle),
        detail: state.message ?? t(s.updatesManual),
        buttons: [
          { label: s.openDownloadPage, action: "open-download-page" },
          { label: s.later, action: "none" },
        ],
        defaultId: 0,
      };
    case "available":
    case "downloading":
      if (found || state.status === "available") {
        return { kind: "found", type: "info", message: t(s.updateFoundTitle), detail: t(s.updateFoundDetail), buttons: ok(s), defaultId: 0 };
      }
      return { kind: "downloading", type: "info", message: t(s.updateDownloadingTitle), detail: t(s.updateDownloadingDetail), buttons: ok(s), defaultId: 0 };
    case "up-to-date":
      return {
        kind: "up-to-date",
        type: "info",
        message: s.upToDateTitle,
        detail: format(s.upToDateDetail, { app: appName, version: state.currentVersion }),
        buttons: ok(s),
        defaultId: 0,
      };
    case "error":
      return {
        kind: "check-failed",
        type: "warning",
        message: t(s.checkFailedTitle),
        detail: state.message ?? t(s.updateErrorOther),
        buttons: ok(s),
        defaultId: 0,
      };
    case "checking":
    case "idle":
      // "idle" only if the check was skipped for a reason the state doesn't show (the app is quitting): say "later".
      return { kind: "checking", type: "info", message: t(s.checkingTitle), detail: s.checkingDetail, buttons: ok(s), defaultId: 0 };
  }
}

/** Right after "Restart Now" failed to install the version (Squirrel.Mac refused it, the installer didn't start). */
export function installFailedDialog(state: DesktopUpdateState, strings: MainStrings, appName: string): UpdateDialog {
  return {
    kind: "install-failed",
    type: "warning",
    message: format(strings.updateReadyTitle, { app: appName, version: state.availableVersion ?? "" }),
    detail: state.message ?? format(strings.updateInstallFailed, { app: appName }),
    buttons: [
      { label: strings.restartNow, action: "restart" },
      { label: strings.later, action: "none" },
    ],
    defaultId: 1,
  };
}

/**
 * What the menu does before showing a dialog: check first (or wait for the check already running), unless the state
 * already says all there is to say. A version waiting by hand or for a restart is shown as it is: the hourly checks
 * still look for a newer one.
 */
export function menuNeedsCheck(state: DesktopUpdateState): boolean {
  return !["disabled", "downloaded", "manual", "downloading"].includes(state.status);
}

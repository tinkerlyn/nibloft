// The update state as a pure reducer: every event of a check, a download or an install goes through `reduce`, and
// `index.ts` broadcasts `model.state` (the `DesktopUpdateState` pages get) whenever it changes.
//
// Two things are kept next to the state the pages see:
// - `downloadedVersion`: a version downloaded and ready. A later check doesn't lose it: the state stays "downloaded"
//   while it runs. Downloading a newer version does: electron-updater empties its download folder first, so the
//   older file is gone, and a failed download of the newer one can't come back to "downloaded".
// - `beforeCheck`: the state before the current check, to come back to when a check nobody asked for fails (a quiet
//   failure). Coming back to what was known is more honest than "up-to-date", which nobody verified, and leaves no
//   error on screen for a problem the person can't act on: the repository not public yet, a release without desktop
//   files or with its installers still uploading, no network. The next check tries again.

import type { DesktopUpdateChannel, DesktopUpdateState } from "@nibloft/shared/desktop";

export interface UpdateModel {
  state: DesktopUpdateState;
  downloadedVersion: string | null;
  beforeCheck: DesktopUpdateState | null;
}

export type UpdateEvent =
  | { type: "check-started" }
  | { type: "not-available"; at: number }
  /** A newer version; `manual` when this copy can only point at the release page. */
  | { type: "available"; version: string; at: number; manual?: { downloadUrl: string; message: string } }
  | { type: "download-started"; version: string }
  | { type: "download-progress"; percent: number }
  | { type: "downloaded"; version: string }
  /** `message` null: a quiet failure (see above). Otherwise the sentence shown with status "error". */
  | { type: "failed"; message: string | null }
  | { type: "install-failed"; message: string };

export function initialModel(input: { version: string; channel: DesktopUpdateChannel; disabledMessage: string | null }): UpdateModel {
  return {
    state: {
      status: input.disabledMessage === null ? "idle" : "disabled",
      channel: input.channel,
      currentVersion: input.version,
      availableVersion: null,
      downloadPercent: null,
      message: input.disabledMessage,
      downloadUrl: null,
      checkedAt: null,
    },
    downloadedVersion: null,
    beforeCheck: null,
  };
}

/** Statuses a quiet failure can come back to; anything in between (checking, downloading, error) means "idle". */
const RESTING = new Set<DesktopUpdateState["status"]>(["idle", "up-to-date", "available", "manual", "downloaded"]);

export function reduce(model: UpdateModel, event: UpdateEvent): UpdateModel {
  const { state, downloadedVersion } = model;
  // A disabled updater has nothing to say beyond why.
  if (state.status === "disabled") return model;
  switch (event.type) {
    case "check-started":
      return {
        ...model,
        beforeCheck: state,
        // A version waiting for a restart, or for a download by hand, stays on screen while a check looks for newer.
        state: state.status === "downloaded" || state.status === "manual" ? state : { ...state, status: "checking", message: null },
      };

    case "not-available":
      if (downloadedVersion !== null) {
        return { ...model, beforeCheck: null, state: { ...state, status: "downloaded", availableVersion: downloadedVersion, checkedAt: event.at } };
      }
      return {
        ...model,
        beforeCheck: null,
        state: { ...state, status: "up-to-date", availableVersion: null, downloadPercent: null, message: null, downloadUrl: null, checkedAt: event.at },
      };

    case "available": {
      const base = { ...state, availableVersion: event.version, checkedAt: event.at };
      if (event.manual) {
        return {
          ...model,
          beforeCheck: null,
          state: { ...base, status: "manual", downloadPercent: null, message: event.manual.message, downloadUrl: event.manual.downloadUrl },
        };
      }
      if (event.version === downloadedVersion) {
        return { ...model, beforeCheck: null, state: { ...base, status: "downloaded", downloadPercent: 100, message: null, downloadUrl: null } };
      }
      // `beforeCheck` stays until the download ends: a quiet download failure comes back to it too.
      return { ...model, state: { ...base, status: "available", downloadPercent: null, message: null, downloadUrl: null } };
    }

    case "download-started": {
      const downloading = { ...state, status: "downloading" as const, downloadPercent: 0, message: null };
      if (downloadedVersion === null || event.version === downloadedVersion) return { ...model, state: downloading };
      // The version downloaded before is deleted now (electron-updater's `cleanCacheDirForPendingUpdate`): forget it,
      // also as the state a quiet failure would come back to.
      const beforeCheck = model.beforeCheck?.status === "downloaded" ? null : model.beforeCheck;
      return { ...model, downloadedVersion: null, beforeCheck, state: downloading };
    }

    case "download-progress":
      if (state.status !== "downloading") return model;
      return { ...model, state: { ...state, downloadPercent: Math.max(0, Math.min(100, Math.floor(event.percent))) } };

    case "downloaded":
      return {
        ...model,
        downloadedVersion: event.version,
        beforeCheck: null,
        state: { ...state, status: "downloaded", availableVersion: event.version, downloadPercent: 100, message: null, downloadUrl: null },
      };

    case "failed": {
      if (event.message === null) {
        const before = model.beforeCheck ?? state;
        const resting = RESTING.has(before.status) ? before : { ...before, status: "idle" as const, downloadPercent: null, message: null };
        return { ...model, beforeCheck: null, state: resting };
      }
      // Asked for and failed: say so, unless a downloaded version is still there to install.
      if (downloadedVersion !== null) {
        return {
          ...model,
          beforeCheck: null,
          state: { ...state, status: "downloaded", availableVersion: downloadedVersion, downloadPercent: 100, message: event.message },
        };
      }
      return { ...model, beforeCheck: null, state: { ...state, status: "error", downloadPercent: null, message: event.message } };
    }

    case "install-failed":
      if (downloadedVersion === null) return model;
      return { ...model, state: { ...state, status: "downloaded", availableVersion: downloadedVersion, downloadPercent: 100, message: event.message } };
  }
}

/** Whether two states differ, to broadcast only real changes. */
export function sameState(a: DesktopUpdateState, b: DesktopUpdateState): boolean {
  return (Object.keys(a) as (keyof DesktopUpdateState)[]).every((key) => a[key] === b[key]);
}

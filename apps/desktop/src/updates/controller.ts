// Checks, downloads and installs, on top of `UpdaterPort`, and keeps the state (`updateMachine.ts`). No Electron here:
// `index.ts` gives it the real updater, the tests a fake one.
//
// - One check at a time. A check asked for while another runs waits for it, and makes its failure visible.
// - When a check finds a version: in "auto" mode it downloads it at once, in the background; in "manual" mode it
//   points at the release page and never downloads.
// - A check or download nobody asked for (the scheduler's) fails quietly: logged, nothing on screen (see
//   `updateMachine.ts`). One asked for (the menu, the web app's notice) says plainly that it couldn't check.

import type { DesktopUpdateState } from "@nibloft/shared/desktop";

import type { Logger } from "../app/log.js";
import { format } from "../i18n/language.js";
import type { MainStrings } from "../i18n/main.js";
import { classifyUpdateError, describeError, type UpdateErrorKind } from "./errors.js";
import { channelOf, releasePageUrl, type DisabledReason, type UpdateMode } from "./policy.js";
import type { CheckOutcome } from "./scheduler.js";
import { initialModel, reduce, sameState, type UpdateEvent, type UpdateModel } from "./updateMachine.js";
import type { UpdaterPort } from "./updater.js";

export interface ControllerDeps {
  mode: UpdateMode;
  appVersion: string;
  appName: string;
  strings: MainStrings;
  /** Null when the mode is "disabled". */
  updater: UpdaterPort | null;
  log: Logger;
  now(): number;
  /** Called with every change of the state. */
  onState(state: DesktopUpdateState): void;
}

export function disabledMessage(reason: DisabledReason, strings: MainStrings, appName: string): string {
  const text = {
    development: strings.updatesOffDevelopment,
    "turned-off": strings.updatesOffByEnvironment,
    "no-feed": strings.updatesOffNoFeed,
    "linux-package": strings.updatesOffLinux,
  }[reason];
  return format(text, { app: appName });
}

export function errorMessage(kind: UpdateErrorKind, strings: MainStrings, appName: string): string {
  const text = { offline: strings.updateErrorOffline, "not-found": strings.updateErrorNotFound, other: strings.updateErrorOther }[kind];
  return format(text, { app: appName });
}

/**
 * The longest a check may take. electron-updater's own request timeout waits for a `socket` event that Electron's `net`
 * requests never emit, so a request that stalls (a proxy that accepts and never answers) would hold the check, and
 * every later one that waits for it, for as long as the app runs.
 */
export const CHECK_TIMEOUT_MS = 60_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`No answer within ${ms / 1000} s`), { code: "ETIMEDOUT" })), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class UpdateController {
  private readonly deps: ControllerDeps;
  private model: UpdateModel;
  private inFlight: Promise<CheckOutcome> | null = null;
  /** Someone asked for the running check: its failure is shown. */
  private visible = false;
  private downloading = false;
  private installing = false;
  /** The app is quitting for an update: nothing starts any more. */
  quitting = false;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
    const { mode, appVersion, strings, appName } = deps;
    this.model = initialModel({
      version: appVersion,
      channel: channelOf(appVersion),
      disabledMessage: mode.mode === "disabled" ? disabledMessage(mode.reason, strings, appName) : null,
    });
    deps.updater?.onProgress((percent) => this.dispatch({ type: "download-progress", percent }));
    deps.updater?.onDownloaded((version) => {
      deps.log.info(`downloaded ${version}`);
      this.dispatch({ type: "downloaded", version });
    });
  }

  get state(): DesktopUpdateState {
    return { ...this.model.state };
  }

  /** `userInitiated`: the menu or the web app asked, so a failure is shown rather than kept quiet. */
  check({ userInitiated }: { userInitiated: boolean }): Promise<CheckOutcome> {
    if (!this.deps.updater || this.quitting || this.downloading || this.installing) return Promise.resolve("skipped");
    if (userInitiated) this.visible = true;
    if (this.inFlight) return this.inFlight;
    this.visible = userInitiated;
    this.inFlight = this.runCheck(this.deps.updater).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Downloads the version found by the last check again, after a failed download. Auto mode only. */
  async download({ userInitiated }: { userInitiated: boolean }): Promise<void> {
    const { updater, mode } = this.deps;
    const { status, availableVersion } = this.model.state;
    if (!updater || mode.mode !== "auto" || this.quitting || this.downloading || this.inFlight) return;
    if (!availableVersion || (status !== "available" && status !== "error")) return;
    await this.runDownload(updater, availableVersion, userInitiated);
  }

  /**
   * Quits and installs. Only from "downloaded"; a failure leaves the state there with a message. Resolves to whether the
   * app is now quitting to install.
   */
  async install(): Promise<boolean> {
    const { updater, log } = this.deps;
    if (!updater || this.installing || this.quitting || this.model.state.status !== "downloaded") return false;
    this.installing = true;
    log.info(`installing ${this.model.downloadedVersion}`);
    try {
      await updater.prepareInstall();
      this.quitting = true;
      await updater.quitAndInstall();
      return true;
    } catch (error) {
      this.quitting = false;
      log.error(`install failed: ${describeError(error)}`);
      this.dispatch({ type: "install-failed", message: format(this.deps.strings.updateInstallFailed, { app: this.deps.appName }) });
      return false;
    } finally {
      this.installing = false;
    }
  }

  private async runCheck(updater: UpdaterPort): Promise<CheckOutcome> {
    const { log, mode } = this.deps;
    this.dispatch({ type: "check-started" });
    let result: Awaited<ReturnType<UpdaterPort["check"]>>;
    try {
      result = await withTimeout(updater.check(), CHECK_TIMEOUT_MS);
      if (!result) throw new Error("The updater is inactive");
    } catch (error) {
      this.fail("check", error, this.visible);
      return "failed";
    }
    const at = this.deps.now();
    if (!result.isUpdateAvailable) {
      log.info(`no newer version (newest: ${result.version})`);
      this.dispatch({ type: "not-available", at });
      return "ok";
    }
    log.info(`found ${result.version}`);
    if (mode.mode === "manual") {
      const manual = { downloadUrl: releasePageUrl(result.version), message: format(this.deps.strings.updatesManual, { app: this.deps.appName }) };
      this.dispatch({ type: "available", version: result.version, at, manual });
      return "ok";
    }
    this.dispatch({ type: "available", version: result.version, at });
    if (this.model.state.status === "available") void this.runDownload(updater, result.version, this.visible);
    return "ok";
  }

  private async runDownload(updater: UpdaterPort, version: string, userInitiated: boolean): Promise<void> {
    this.downloading = true;
    this.deps.log.info(`downloading ${version}`);
    this.dispatch({ type: "download-started", version });
    try {
      await updater.download();
    } catch (error) {
      this.fail("download", error, userInitiated);
    } finally {
      this.downloading = false;
    }
  }

  private fail(phase: "check" | "download", error: unknown, visible: boolean): void {
    const kind = classifyUpdateError(error);
    const line = `${phase} failed (${kind}${visible ? "" : ", quiet"}): ${describeError(error)}`;
    // Nothing published to update from is expected (a private repository, a release still uploading): one quiet line.
    if (kind === "other") this.deps.log.error(line);
    else if (kind === "offline") this.deps.log.warn(line);
    else this.deps.log.info(line);
    this.dispatch({ type: "failed", message: visible ? errorMessage(kind, this.deps.strings, this.deps.appName) : null });
  }

  private dispatch(event: UpdateEvent): void {
    const previous = this.model.state;
    this.model = reduce(this.model, event);
    const next = this.model.state;
    if (sameState(previous, next)) return;
    if (previous.status !== next.status)
      this.deps.log.info(`state ${previous.status} → ${next.status}${next.availableVersion ? ` (${next.availableVersion})` : ""}`);
    this.deps.onState(this.state);
  }
}

import type { DesktopUpdateState } from "@nibloft/shared/desktop";
import { describe, expect, it, vi } from "vitest";

import type { Logger } from "../src/app/log.js";
import { MAIN_STRINGS } from "../src/i18n/main.js";
import { CHECK_TIMEOUT_MS, UpdateController } from "../src/updates/controller.js";
import type { UpdateMode } from "../src/updates/policy.js";
import type { UpdaterPort } from "../src/updates/updater.js";

const notFound = Object.assign(new Error("Cannot find latest-mac.yml"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" });

/** A fake electron-updater: checks answer what the test says, downloads finish when the test says. */
function fakeUpdater() {
  let progress: (p: number) => void = () => {};
  let downloaded: (v: string) => void = () => {};
  let finishDownload: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  const port = {
    check: vi.fn<UpdaterPort["check"]>(async () => ({ isUpdateAvailable: false, version: "0.2.0" })),
    download: vi.fn<UpdaterPort["download"]>(() => new Promise<void>((resolve, reject) => (finishDownload = { resolve, reject }))),
    prepareInstall: vi.fn<UpdaterPort["prepareInstall"]>(async () => {}),
    quitAndInstall: vi.fn<UpdaterPort["quitAndInstall"]>(async () => {}),
    onProgress: (l: (p: number) => void) => void (progress = l),
    onDownloaded: (l: (v: string) => void) => void (downloaded = l),
  } satisfies UpdaterPort;
  return {
    port,
    progress: (p: number) => progress(p),
    completeDownload(version: string) {
      downloaded(version);
      finishDownload?.resolve();
    },
    failDownload: (error: unknown) => finishDownload?.reject(error),
  };
}

function setup(mode: UpdateMode = { mode: "auto" }) {
  const fake = fakeUpdater();
  const states: DesktopUpdateState[] = [];
  const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const controller = new UpdateController({
    mode,
    appVersion: "0.2.0",
    appName: "Nibloft",
    strings: MAIN_STRINGS.en,
    updater: mode.mode === "disabled" ? null : fake.port,
    log,
    now: () => 1000,
    onState: (s) => states.push(s),
  });
  return { controller, fake, states, log, statuses: () => states.map((s) => s.status) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("update controller", () => {
  it("checks, downloads in the background, and is ready", async () => {
    const { controller, fake, statuses } = setup();
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.0" });
    expect(await controller.check({ userInitiated: false })).toBe("ok");
    expect(fake.port.download).toHaveBeenCalledOnce();
    fake.progress(50);
    fake.completeDownload("0.3.0");
    await tick();
    expect(statuses()).toEqual(["checking", "available", "downloading", "downloading", "downloaded"]);
    expect(controller.state).toMatchObject({ status: "downloaded", availableVersion: "0.3.0", downloadPercent: 100 });
  });

  it("keeps a background check that finds nothing published quiet", async () => {
    const { controller, fake, statuses, log } = setup();
    fake.port.check.mockRejectedValueOnce(notFound);
    expect(await controller.check({ userInitiated: false })).toBe("failed");
    expect(statuses()).toEqual(["checking", "idle"]);
    expect(controller.state.message).toBeNull();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("check failed (not-found, quiet)"));
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("gives up on a check that gets no answer, so that later checks still run", async () => {
    vi.useFakeTimers();
    try {
      const { controller, fake, log } = setup();
      fake.port.check.mockImplementationOnce(() => new Promise(() => {}));
      const stalled = controller.check({ userInitiated: false });
      await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS - 1);
      expect(controller.state.status).toBe("checking");
      await vi.advanceTimersByTimeAsync(1);
      expect(await stalled).toBe("failed");
      expect(controller.state.status).toBe("idle");
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("check failed (offline, quiet)"));
      // The next check isn't held by the stalled one.
      expect(await controller.check({ userInitiated: false })).toBe("ok");
      expect(fake.port.check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't offer a downloaded version again once a newer one started downloading", async () => {
    const { controller, fake } = setup();
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.0" });
    await controller.check({ userInitiated: false });
    fake.completeDownload("0.3.0");
    await tick();
    expect(controller.state.status).toBe("downloaded");
    // The hourly check finds a newer version; starting its download deletes the first one's file.
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.1" });
    await controller.check({ userInitiated: false });
    expect(controller.state).toMatchObject({ status: "downloading", availableVersion: "0.3.1" });
    fake.failDownload(new Error("net::ERR_CONNECTION_RESET"));
    await tick();
    expect(controller.state.status).toBe("idle");
    expect(await controller.install()).toBe(false);
    expect(fake.port.prepareInstall).not.toHaveBeenCalled();
  });

  it("keeps a background download whose file isn't there yet quiet", async () => {
    const { controller, fake } = setup();
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.0" });
    await controller.check({ userInitiated: false });
    fake.failDownload(Object.assign(new Error("404 Not Found"), { statusCode: 404 }));
    await tick();
    expect(controller.state).toMatchObject({ status: "idle", message: null, availableVersion: null });
  });

  it("says plainly when a check asked for fails", async () => {
    const { controller, fake } = setup();
    fake.port.check.mockRejectedValueOnce(new Error("net::ERR_INTERNET_DISCONNECTED"));
    await controller.check({ userInitiated: true });
    expect(controller.state).toMatchObject({
      status: "error",
      message: "Nibloft couldn't reach the update server. Check your internet connection and try again.",
    });
  });

  it("runs one check at a time; joining a background check makes its failure visible", async () => {
    const { controller, fake } = setup();
    let fail: (e: unknown) => void = () => {};
    fake.port.check.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const background = controller.check({ userInitiated: false });
    const menu = controller.check({ userInitiated: true });
    expect(fake.port.check).toHaveBeenCalledOnce();
    fail(notFound);
    expect(await background).toBe("failed");
    expect(await menu).toBe("failed");
    expect(controller.state).toMatchObject({ status: "error", message: "No update information is available right now. Try again later." });
  });

  it("doesn't check while a download runs", async () => {
    const { controller, fake } = setup();
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.0" });
    await controller.check({ userInitiated: false });
    expect(await controller.check({ userInitiated: true })).toBe("skipped");
    expect(fake.port.check).toHaveBeenCalledOnce();
  });

  it("in manual mode, points at the release page and never downloads", async () => {
    const { controller, fake } = setup({ mode: "manual" });
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.0" });
    await controller.check({ userInitiated: false });
    expect(fake.port.download).not.toHaveBeenCalled();
    expect(controller.state).toMatchObject({
      status: "manual",
      availableVersion: "0.3.0",
      downloadUrl: "https://github.com/tinkerlyn/nibloft/releases/tag/v0.3.0",
    });
    expect(controller.state.message).toContain("download the new version");
    await controller.download({ userInitiated: true });
    await controller.install();
    expect(fake.port.download).not.toHaveBeenCalled();
    expect(fake.port.quitAndInstall).not.toHaveBeenCalled();
  });

  it("when disabled, says why and does nothing", async () => {
    const { controller } = setup({ mode: "disabled", reason: "development" });
    expect(controller.state).toMatchObject({ status: "disabled", message: "This is a development copy of Nibloft: it doesn't update itself." });
    expect(await controller.check({ userInitiated: true })).toBe("skipped");
  });

  it("installs only a downloaded version, after preparing it", async () => {
    const { controller, fake } = setup();
    expect(await controller.install()).toBe(false);
    expect(fake.port.prepareInstall).not.toHaveBeenCalled();
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.0" });
    await controller.check({ userInitiated: false });
    fake.completeDownload("0.3.0");
    await tick();
    expect(await controller.install()).toBe(true);
    expect(fake.port.prepareInstall).toHaveBeenCalledOnce();
    expect(fake.port.quitAndInstall).toHaveBeenCalledOnce();
    expect(fake.port.prepareInstall.mock.invocationCallOrder[0]).toBeLessThan(fake.port.quitAndInstall.mock.invocationCallOrder[0]);
    expect(controller.quitting).toBe(true);
    expect(await controller.check({ userInitiated: true })).toBe("skipped");
  });

  it("stays ready with a message when installing fails", async () => {
    const { controller, fake, log } = setup();
    fake.port.check.mockResolvedValueOnce({ isUpdateAvailable: true, version: "0.3.0" });
    await controller.check({ userInitiated: false });
    fake.completeDownload("0.3.0");
    await tick();
    fake.port.prepareInstall.mockRejectedValueOnce(new Error("Code signature did not match"));
    expect(await controller.install()).toBe(false);
    expect(fake.port.quitAndInstall).not.toHaveBeenCalled();
    expect(controller.quitting).toBe(false);
    expect(controller.state).toMatchObject({ status: "downloaded", message: expect.stringContaining("couldn't be installed") });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining("Code signature did not match"));
  });
});

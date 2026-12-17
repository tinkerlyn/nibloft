import { describe, expect, it } from "vitest";

import { initialModel, reduce, sameState, type UpdateEvent, type UpdateModel } from "../src/updates/updateMachine.js";

const start = () => initialModel({ version: "0.2.0", channel: "latest", disabledMessage: null });
const run = (model: UpdateModel, ...events: UpdateEvent[]) => events.reduce(reduce, model);

describe("update state", () => {
  it("starts idle, or disabled with the reason", () => {
    expect(start().state).toEqual({
      status: "idle",
      channel: "latest",
      currentVersion: "0.2.0",
      availableVersion: null,
      downloadPercent: null,
      message: null,
      downloadUrl: null,
      checkedAt: null,
    });
    const off = initialModel({ version: "0.3.0-beta.1", channel: "beta", disabledMessage: "Development copy." });
    expect(off.state).toMatchObject({ status: "disabled", channel: "beta", message: "Development copy." });
    // Nothing moves a disabled updater.
    expect(run(off, { type: "check-started" }, { type: "available", version: "1.0.0", at: 1 })).toBe(off);
  });

  it("goes checking → up-to-date", () => {
    const checking = run(start(), { type: "check-started" });
    expect(checking.state.status).toBe("checking");
    expect(run(checking, { type: "not-available", at: 42 }).state).toMatchObject({ status: "up-to-date", checkedAt: 42, availableVersion: null });
  });

  it("goes checking → available → downloading → downloaded", () => {
    let m = run(start(), { type: "check-started" }, { type: "available", version: "0.3.0", at: 5 });
    expect(m.state).toMatchObject({ status: "available", availableVersion: "0.3.0", checkedAt: 5 });
    m = run(m, { type: "download-started", version: "0.3.0" });
    expect(m.state).toMatchObject({ status: "downloading", downloadPercent: 0 });
    m = run(m, { type: "download-progress", percent: 41.7 });
    expect(m.state.downloadPercent).toBe(41);
    m = run(m, { type: "download-progress", percent: 250 });
    expect(m.state.downloadPercent).toBe(100);
    m = run(m, { type: "downloaded", version: "0.3.0" });
    expect(m.state).toMatchObject({ status: "downloaded", availableVersion: "0.3.0", downloadPercent: 100 });
    expect(m.downloadedVersion).toBe("0.3.0");
  });

  it("ignores progress outside a download", () => {
    const m = start();
    expect(run(m, { type: "download-progress", percent: 10 })).toBe(m);
  });

  it("points at the release page in manual mode", () => {
    const m = run(
      start(),
      { type: "check-started" },
      { type: "available", version: "0.3.0", at: 1, manual: { downloadUrl: "https://example.org/v0.3.0", message: "Download it." } },
    );
    expect(m.state).toMatchObject({ status: "manual", availableVersion: "0.3.0", downloadUrl: "https://example.org/v0.3.0", message: "Download it." });
    // A later check leaves it on screen while it runs.
    expect(run(m, { type: "check-started" }).state.status).toBe("manual");
  });

  it("comes back to what it knew when a background check fails, without a message", () => {
    const upToDate = run(start(), { type: "check-started" }, { type: "not-available", at: 1 });
    expect(run(upToDate, { type: "check-started" }, { type: "failed", message: null }).state).toEqual(upToDate.state);
    // Never checked successfully: idle, not "up-to-date", which nobody verified.
    expect(run(start(), { type: "check-started" }, { type: "failed", message: null }).state).toEqual(start().state);
  });

  it("comes back to before the check when a background download fails", () => {
    const upToDate = run(start(), { type: "check-started" }, { type: "not-available", at: 1 });
    const failed = run(
      upToDate,
      { type: "check-started" },
      { type: "available", version: "0.3.0", at: 2 },
      { type: "download-started", version: "0.3.0" },
      { type: "failed", message: null },
    );
    expect(failed.state).toEqual(upToDate.state);
  });

  it("doesn't let a quiet failure come back to an error shown earlier", () => {
    const error = run(start(), { type: "check-started" }, { type: "failed", message: "Offline." });
    expect(error.state).toMatchObject({ status: "error", message: "Offline." });
    expect(run(error, { type: "check-started" }, { type: "failed", message: null }).state).toMatchObject({ status: "idle", message: null });
  });

  it("says plainly when a check someone asked for fails", () => {
    const m = run(start(), { type: "check-started" }, { type: "failed", message: "Couldn't reach the server." });
    expect(m.state).toMatchObject({ status: "error", message: "Couldn't reach the server.", downloadPercent: null });
  });

  it("keeps a downloaded version through later checks", () => {
    const ready = run(
      start(),
      { type: "check-started" },
      { type: "available", version: "0.3.0", at: 1 },
      { type: "download-started", version: "0.3.0" },
      { type: "downloaded", version: "0.3.0" },
    );
    expect(run(ready, { type: "check-started" }).state.status).toBe("downloaded");
    expect(run(ready, { type: "check-started" }, { type: "not-available", at: 9 }).state).toMatchObject({
      status: "downloaded",
      availableVersion: "0.3.0",
      checkedAt: 9,
    });
    expect(run(ready, { type: "check-started" }, { type: "available", version: "0.3.0", at: 9 }).state.status).toBe("downloaded");
    expect(run(ready, { type: "check-started" }, { type: "failed", message: "Offline." }).state).toMatchObject({ status: "downloaded", message: "Offline." });
    // Downloading the same version again (a restart lost the state) keeps it.
    expect(run(ready, { type: "download-started", version: "0.3.0" }).downloadedVersion).toBe("0.3.0");
  });

  it("forgets a downloaded version once a newer one starts downloading, which deletes its file", () => {
    const ready = run(
      start(),
      { type: "check-started" },
      { type: "available", version: "0.3.0", at: 1 },
      { type: "download-started", version: "0.3.0" },
      { type: "downloaded", version: "0.3.0" },
    );
    const newer = run(ready, { type: "check-started" }, { type: "available", version: "0.3.1", at: 9 }, { type: "download-started", version: "0.3.1" });
    expect(newer.state).toMatchObject({ status: "downloading", availableVersion: "0.3.1" });
    expect(newer.downloadedVersion).toBeNull();
    // The newer download fails: never back to "downloaded" for a file that is gone, quietly or not.
    const quiet = run(newer, { type: "failed", message: null });
    expect(quiet.state).toMatchObject({ status: "idle", downloadPercent: null, message: null });
    expect(run(newer, { type: "failed", message: "Offline." }).state).toMatchObject({ status: "error", message: "Offline." });
    // Restart has nothing to install, and a later check doesn't bring the old version back.
    expect(run(quiet, { type: "install-failed", message: "x" }).state.status).toBe("idle");
    expect(run(quiet, { type: "check-started" }, { type: "not-available", at: 10 }).state.status).toBe("up-to-date");
    expect(run(quiet, { type: "check-started" }, { type: "failed", message: null }).state.status).toBe("idle");
    // It succeeds: the newer one is ready.
    expect(run(newer, { type: "downloaded", version: "0.3.1" })).toMatchObject({ downloadedVersion: "0.3.1", state: { status: "downloaded" } });
  });

  it("stays downloaded with a message when the install fails", () => {
    const ready = run(start(), { type: "download-started", version: "0.3.0" }, { type: "downloaded", version: "0.3.0" });
    expect(run(ready, { type: "install-failed", message: "Try again." }).state).toMatchObject({ status: "downloaded", message: "Try again." });
    // Nothing to install, nothing changes.
    expect(run(start(), { type: "install-failed", message: "x" })).toEqual(start());
  });

  it("compares states field by field", () => {
    expect(sameState(start().state, start().state)).toBe(true);
    expect(sameState(start().state, { ...start().state, checkedAt: 1 })).toBe(false);
  });
});

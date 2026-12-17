import type { DesktopUpdateState } from "@nibloft/shared/desktop";
import { describe, expect, it } from "vitest";

import { LANGUAGES } from "../src/i18n/language.js";
import { MAIN_STRINGS } from "../src/i18n/main.js";
import { installFailedDialog, menuNeedsCheck, updateDialog } from "../src/updates/dialogs.js";
import { decidePrompt, PAGE_SETTLE_MS, type PromptInput } from "../src/updates/prompt.js";

const base: DesktopUpdateState = {
  status: "idle",
  channel: "latest",
  currentVersion: "0.3.0",
  availableVersion: null,
  downloadPercent: null,
  message: null,
  downloadUrl: null,
  checkedAt: null,
};
const en = MAIN_STRINGS.en;
const dialog = (state: Partial<DesktopUpdateState>, found = false) => updateDialog({ ...base, ...state }, en, "Nibloft", found);
const labels = (d: ReturnType<typeof dialog>) => d.buttons.map((b) => `${b.label}=${b.action}`);

describe("update dialogs", () => {
  it("says the version is the newest", () => {
    const d = dialog({ status: "up-to-date" });
    expect(d).toMatchObject({ kind: "up-to-date", message: "You're up to date", detail: "Nibloft 0.3.0 is the newest version." });
    expect(labels(d)).toEqual(["OK=none"]);
  });

  it("says a version found by the check is downloading", () => {
    expect(dialog({ status: "downloading", availableVersion: "0.4.0", downloadPercent: 0 }, true)).toMatchObject({
      kind: "found",
      message: "Nibloft 0.4.0 is available",
      detail: "It is downloading in the background. Once it is ready, restart Nibloft to install it.",
    });
    // Found earlier, not downloading (its download failed): the same words, the menu starts it again.
    expect(dialog({ status: "available", availableVersion: "0.4.0" }).kind).toBe("found");
  });

  it("gives the percentage of a download under way", () => {
    expect(dialog({ status: "downloading", availableVersion: "0.4.0", downloadPercent: 37 })).toMatchObject({
      kind: "downloading",
      message: "Nibloft 0.4.0 is downloading",
      detail: "37% done. Once it is ready, restart Nibloft to install it.",
    });
  });

  it("offers to restart when the version is ready", () => {
    const d = dialog({ status: "downloaded", availableVersion: "0.4.0", downloadPercent: 100 });
    expect(d).toMatchObject({ kind: "ready", message: "Nibloft 0.4.0 is ready to install", defaultId: 0 });
    expect(labels(d)).toEqual(["Restart Now=restart", "Later=none"]);
  });

  it("says so when installing failed, and can try again", () => {
    const message = "The update couldn't be installed. Try again, or download the new version from its release page.";
    const d = installFailedDialog({ ...base, status: "downloaded", availableVersion: "0.4.0", downloadPercent: 100, message }, en, "Nibloft");
    expect(d).toMatchObject({ kind: "install-failed", type: "warning", message: "Nibloft 0.4.0 is ready to install", detail: message, defaultId: 1 });
    expect(labels(d)).toEqual(["Restart Now=restart", "Later=none"]);
  });

  it("offers the download page when the app can't install it", () => {
    const d = dialog({ status: "manual", availableVersion: "0.4.0", downloadUrl: "https://x", message: "Download it yourself." });
    expect(d).toMatchObject({ kind: "manual", message: "Nibloft 0.4.0 is available", detail: "Download it yourself." });
    expect(labels(d)).toEqual(["Open the Download Page=open-download-page", "Later=none"]);
  });

  it("says plainly that it couldn't check", () => {
    const d = dialog({ status: "error", message: "Nibloft couldn't reach the update server. Check your internet connection and try again." });
    expect(d).toMatchObject({ kind: "check-failed", type: "warning", message: "Nibloft couldn't check for updates" });
    expect(d.detail).toContain("internet connection");
  });

  it("says why updates are off", () => {
    expect(dialog({ status: "disabled", message: "This is a development copy of Nibloft: it doesn't update itself." })).toMatchObject({
      kind: "disabled",
      message: "Nibloft can't update itself",
      detail: "This is a development copy of Nibloft: it doesn't update itself.",
    });
  });

  it("says a check is still running", () => {
    expect(dialog({ status: "checking" }).kind).toBe("checking");
  });

  it("is worded in every language, with no placeholder left", () => {
    const states: Partial<DesktopUpdateState>[] = [
      { status: "up-to-date" },
      { status: "downloading", availableVersion: "1.0.0", downloadPercent: 5 },
      { status: "downloaded", availableVersion: "1.0.0" },
      { status: "manual", availableVersion: "1.0.0" },
      { status: "error" },
      { status: "checking" },
    ];
    for (const lang of LANGUAGES) {
      for (const state of states) {
        const d = updateDialog({ ...base, ...state }, MAIN_STRINGS[lang], "Nibloft");
        for (const text of [d.message, d.detail, ...d.buttons.map((b) => b.label)]) {
          expect(text, `${lang} ${state.status}`).not.toMatch(/[{}]/);
          expect(text.trim(), `${lang} ${state.status}`).not.toBe("");
        }
      }
    }
  });

  it("checks from the menu unless the state already says it all", () => {
    for (const status of ["idle", "up-to-date", "available", "error", "checking"] as const) expect(menuNeedsCheck({ ...base, status }), status).toBe(true);
    for (const status of ["disabled", "downloaded", "manual", "downloading"] as const) expect(menuNeedsCheck({ ...base, status }), status).toBe(false);
  });
});

describe("who tells about a ready update", () => {
  const ready: DesktopUpdateState = { ...base, status: "downloaded", availableVersion: "0.4.0", downloadPercent: 100 };
  const input = (over: Partial<PromptInput> = {}): PromptInput => ({
    state: ready,
    page: "server",
    listeners: 0,
    pageAgeMs: 60_000,
    shown: new Set(),
    ...over,
  });

  it("is the app, when a server's page doesn't listen", () => {
    expect(decidePrompt(input())).toEqual({ show: "ready", version: "0.4.0" });
    expect(decidePrompt(input({ state: { ...ready, status: "manual", downloadUrl: "https://x" } }))).toEqual({ show: "manual", version: "0.4.0" });
  });

  it("is the page, when it listens", () => {
    expect(decidePrompt(input({ listeners: 1 }))).toBeNull();
  });

  it("gives a page that just loaded time to start listening", () => {
    expect(decidePrompt(input({ pageAgeMs: 1_000 }))).toEqual({ waitMs: PAGE_SETTLE_MS - 1_000 });
  });

  it("never interrupts the picker or a sign-in page, and needs a window", () => {
    expect(decidePrompt(input({ page: "launcher" }))).toBeNull();
    expect(decidePrompt(input({ page: "web" }))).toBeNull();
    expect(decidePrompt(input({ page: null }))).toBeNull();
  });

  it("tells once per version", () => {
    expect(decidePrompt(input({ shown: new Set(["0.4.0"]) }))).toBeNull();
    expect(decidePrompt(input({ shown: new Set(["0.3.9"]) }))).toEqual({ show: "ready", version: "0.4.0" });
  });

  it("has nothing to tell otherwise", () => {
    for (const status of ["idle", "checking", "up-to-date", "available", "downloading", "error", "disabled"] as const) {
      expect(decidePrompt(input({ state: { ...ready, status } })), status).toBeNull();
    }
  });
});

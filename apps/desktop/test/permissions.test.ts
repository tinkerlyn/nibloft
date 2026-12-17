import { describe, expect, it } from "vitest";

import { LAUNCHER_ORIGIN } from "../src/origins.js";
import { decidePermission, type PermissionInput } from "../src/security/permissions.js";

const server = "https://notes.example.org";
const ask = (input: Partial<PermissionInput> & { permission: string }) =>
  decidePermission({ requestingOrigin: server, topOrigin: server, isMainFrame: true, server, ...input });

describe("permissions", () => {
  it("gives the server what the web app uses", () => {
    expect(ask({ permission: "notifications" })).toBe(true);
    expect(ask({ permission: "clipboard-sanitized-write" })).toBe(true);
    expect(ask({ permission: "fullscreen" })).toBe(true);
    expect(ask({ permission: "geolocation" })).toBe(true);
  });

  it("lets the server's service worker check notifications, without a page", () => {
    expect(ask({ permission: "notifications", topOrigin: null })).toBe(true);
  });

  it("lets a video embedded in a server page go full screen", () => {
    expect(ask({ permission: "fullscreen", requestingOrigin: "https://www.youtube-nocookie.com", isMainFrame: false })).toBe(true);
  });

  it("gives embeds nothing else", () => {
    for (const permission of ["notifications", "clipboard-sanitized-write", "geolocation"]) {
      expect(ask({ permission, requestingOrigin: "https://www.youtube-nocookie.com", isMainFrame: false })).toBe(false);
    }
    expect(ask({ permission: "geolocation", isMainFrame: false })).toBe(false);
  });

  it("refuses what the web app doesn't use", () => {
    for (const permission of [
      "media",
      "clipboard-read",
      "midi",
      "midiSysex",
      "hid",
      "serial",
      "usb",
      "pointerLock",
      "keyboardLock",
      "window-management",
      "storage-access",
      "openExternal",
      "display-capture",
      "unknown",
    ]) {
      expect(ask({ permission })).toBe(false);
    }
  });

  it("gives other sites and the picker nothing", () => {
    const idp = "https://login.example.com";
    expect(ask({ permission: "notifications", requestingOrigin: idp, topOrigin: idp })).toBe(false);
    expect(ask({ permission: "fullscreen", requestingOrigin: idp, topOrigin: idp })).toBe(false);
    expect(ask({ permission: "notifications", requestingOrigin: LAUNCHER_ORIGIN, topOrigin: LAUNCHER_ORIGIN })).toBe(false);
    expect(ask({ permission: "notifications", server: null })).toBe(false);
    // The server's origin inside another site's page doesn't count either.
    expect(ask({ permission: "notifications", topOrigin: idp })).toBe(false);
  });
});

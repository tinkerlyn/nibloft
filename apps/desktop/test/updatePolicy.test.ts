import { describe, expect, it } from "vitest";

import { classifyUpdateError, describeError } from "../src/updates/errors.js";
import {
  channelOf,
  decideMode,
  envFlag,
  feedUrlFromEnv,
  linuxInstall,
  parseBuildInfo,
  releasePageUrl,
  withoutCredentials,
  type ModeInput,
} from "../src/updates/policy.js";

const packaged: ModeInput = {
  isPackaged: true,
  platform: "win32",
  disabledByEnv: false,
  devOverride: false,
  hasFeed: true,
  signed: false,
  linux: "other",
};

describe("update mode", () => {
  it("is off in development, unless the override is set", () => {
    expect(decideMode({ ...packaged, isPackaged: false })).toEqual({ mode: "disabled", reason: "development" });
    expect(decideMode({ ...packaged, isPackaged: false, devOverride: true })).toEqual({ mode: "auto" });
  });

  it("checks the rules in order: development, the environment, the feed, then the platform", () => {
    // Development wins over everything else.
    expect(decideMode({ ...packaged, isPackaged: false, disabledByEnv: true, hasFeed: false })).toMatchObject({ reason: "development" });
    expect(decideMode({ ...packaged, disabledByEnv: true, hasFeed: false })).toMatchObject({ reason: "turned-off" });
    expect(decideMode({ ...packaged, hasFeed: false, platform: "darwin" })).toMatchObject({ reason: "no-feed" });
  });

  it("on macOS, downloads only when signed, and points at the release page otherwise", () => {
    expect(decideMode({ ...packaged, platform: "darwin", signed: true })).toEqual({ mode: "auto" });
    expect(decideMode({ ...packaged, platform: "darwin", signed: false })).toEqual({ mode: "manual" });
  });

  it("on Linux, updates an AppImage, points a deb at the release page, and leaves other installs alone", () => {
    expect(decideMode({ ...packaged, platform: "linux", linux: "appimage" })).toEqual({ mode: "auto" });
    expect(decideMode({ ...packaged, platform: "linux", linux: "deb" })).toEqual({ mode: "manual" });
    expect(decideMode({ ...packaged, platform: "linux", linux: "other" })).toEqual({ mode: "disabled", reason: "linux-package" });
  });

  it("on Windows, updates itself signed or not", () => {
    expect(decideMode({ ...packaged, signed: false })).toEqual({ mode: "auto" });
    expect(decideMode({ ...packaged, signed: true })).toEqual({ mode: "auto" });
  });

  it("knows an AppImage by APPIMAGE before the package-type file, which a deb build can leave in it", () => {
    expect(linuxInstall("/home/a/Nibloft.AppImage", "deb\n")).toBe("appimage");
    expect(linuxInstall(undefined, "deb\n")).toBe("deb");
    expect(linuxInstall("", "deb")).toBe("deb");
    expect(linuxInstall(undefined, "rpm")).toBe("other");
    expect(linuxInstall(undefined, null)).toBe("other");
  });

  it("treats a missing or unreadable build-info.json as unsigned", () => {
    expect(parseBuildInfo('{"signed":true}')).toEqual({ signed: true });
    expect(parseBuildInfo('{"signed":false}')).toEqual({ signed: false });
    expect(parseBuildInfo('{"signed":"yes"}')).toEqual({ signed: false });
    expect(parseBuildInfo("null")).toEqual({ signed: false });
    expect(parseBuildInfo("{")).toEqual({ signed: false });
    expect(parseBuildInfo(null)).toEqual({ signed: false });
  });

  it("reads yes from the environment", () => {
    for (const value of ["1", "true", "TRUE", " yes ", "on"]) expect(envFlag(value), value).toBe(true);
    for (const value of [undefined, "", "0", "false", "no", "signed"]) expect(envFlag(value), String(value)).toBe(false);
  });
});

describe("channel", () => {
  it("is beta for a beta version, latest otherwise", () => {
    expect(channelOf("0.3.0")).toBe("latest");
    expect(channelOf("0.3.0-beta.1")).toBe("beta");
  });

  it("points at the GitHub release page of a version", () => {
    expect(releasePageUrl("0.3.0")).toBe("https://github.com/tinkerlyn/nibloft/releases/tag/v0.3.0");
    expect(releasePageUrl("0.3.0-beta.2")).toBe("https://github.com/tinkerlyn/nibloft/releases/tag/v0.3.0-beta.2");
  });
});

// Shaped like what electron-updater 6.8 and builder-util-runtime 9.7 throw.
const newError = (message: string, code: string) => Object.assign(new Error(message), { code });
const httpError = (statusCode: number) =>
  Object.assign(new Error(`${statusCode} Not Found\nHeaders: {}`), { name: "HttpError", statusCode, code: `HTTP_ERROR_${statusCode}` });

describe("update errors", () => {
  it("calls 'not found' a private repository, no releases, or a release without (all) its files", () => {
    // releases.atom of a private repository.
    expect(classifyUpdateError(httpError(404))).toBe("not-found");
    expect(classifyUpdateError(newError("No published versions on GitHub", "ERR_XML_MISSED_ELEMENT"))).toBe("not-found");
    expect(
      classifyUpdateError(newError("Cannot find latest-mac.yml in the latest release artifacts (…): HttpError: 404", "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND")),
    ).toBe("not-found");
    expect(classifyUpdateError(newError("Unable to find latest version on GitHub (…): HttpError: 404 ", "ERR_UPDATER_LATEST_VERSION_NOT_FOUND"))).toBe(
      "not-found",
    );
    expect(classifyUpdateError(newError("ZIP file not provided: []", "ERR_UPDATER_ZIP_FILE_NOT_FOUND"))).toBe("not-found");
    expect(classifyUpdateError(newError("No files provided", "ERR_UPDATER_NO_FILES_PROVIDED"))).toBe("not-found");
  });

  it("calls 'offline' a network that is down or a server that doesn't answer, even wrapped", () => {
    expect(classifyUpdateError(new Error("net::ERR_INTERNET_DISCONNECTED"))).toBe("offline");
    expect(classifyUpdateError(new Error("net::ERR_NAME_NOT_RESOLVED"))).toBe("offline");
    expect(classifyUpdateError(new Error("net::ERR_CONNECTION_REFUSED"))).toBe("offline");
    expect(classifyUpdateError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }))).toBe("offline");
    expect(
      classifyUpdateError(
        newError(
          "Unable to find latest version on GitHub (…), please ensure a production release exists: Error: net::ERR_NETWORK_CHANGED",
          "ERR_UPDATER_LATEST_VERSION_NOT_FOUND",
        ),
      ),
    ).toBe("offline");
  });

  it("calls everything else 'other'", () => {
    expect(classifyUpdateError(httpError(403))).toBe("other");
    expect(classifyUpdateError(httpError(500))).toBe("other");
    expect(classifyUpdateError(newError("sha512 checksum mismatch", "ERR_CHECKSUM_MISMATCH"))).toBe("other");
    expect(classifyUpdateError(newError("New version 0.3.0 is not signed by the application owner", "ERR_UPDATER_INVALID_SIGNATURE"))).toBe("other");
    expect(classifyUpdateError("weird")).toBe("other");
    expect(classifyUpdateError(null)).toBe("other");
  });

  it("logs one line, without the response headers", () => {
    expect(describeError(httpError(404))).toBe("HTTP_ERROR_404: 404 Not Found");
    expect(describeError("plain")).toBe("plain");
  });
});

describe("feed address from the environment", () => {
  it("takes https anywhere, and plain http only on this computer once installed", () => {
    expect(feedUrlFromEnv(undefined, true)).toEqual({ url: null, refused: false });
    expect(feedUrlFromEnv("  ", true)).toEqual({ url: null, refused: false });
    expect(feedUrlFromEnv("https://mirror.example.org/nibloft", true)).toEqual({ url: "https://mirror.example.org/nibloft", refused: false });
    for (const local of ["http://127.0.0.1:48762/", "http://localhost:8080/feed", "http://[::1]:9000/"]) {
      expect(feedUrlFromEnv(local, true).url).toBe(local);
    }
    for (const remote of [
      "http://mirror.example.org/",
      "http://192.168.1.10/",
      "http://127.0.0.1.example.org/",
      "ftp://x.example/",
      "file:///tmp/feed",
      "nonsense",
    ]) {
      expect(feedUrlFromEnv(remote, true)).toEqual({ url: null, refused: true });
    }
    // A development run takes any http(s).
    expect(feedUrlFromEnv("http://192.168.1.10/", false).url).toBe("http://192.168.1.10/");
    expect(feedUrlFromEnv("file:///tmp/feed", false).refused).toBe(true);
  });

  it("keeps passwords in addresses out of the log", () => {
    expect(withoutCredentials('Download block maps (old: "https://user:s3cret@mirror.example.org/a.blockmap", new: https://u@x.example/b)')).toBe(
      'Download block maps (old: "https://mirror.example.org/a.blockmap", new: https://x.example/b)',
    );
    expect(withoutCredentials("feed http://127.0.0.1:48762/ and mail a@example.org")).toBe("feed http://127.0.0.1:48762/ and mail a@example.org");
    expect(describeError(new Error("Cannot download https://a:b@mirror.example.org/x.zip\nheaders"))).toBe("Cannot download https://mirror.example.org/x.zip");
  });
});

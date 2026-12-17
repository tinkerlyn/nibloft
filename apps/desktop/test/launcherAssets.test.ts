import path from "node:path";

import { describe, expect, it } from "vitest";

import { LAUNCHER_CSP, resolveLauncherAsset } from "../src/launcher/assets.js";

const root = path.resolve("/app/launcher");
const get = (url: string, method = "GET") => resolveLauncherAsset(root, method, url);

describe("picker files", () => {
  it("serves the page and its files with their types", () => {
    expect(get("nibloft-desktop://launcher/")).toEqual({ status: 200, file: path.join(root, "index.html"), contentType: "text/html; charset=utf-8" });
    expect(get("nibloft-desktop://launcher/index.html?choose=1#x")).toMatchObject({ status: 200, file: path.join(root, "index.html") });
    expect(get("nibloft-desktop://launcher/launcher.js")).toMatchObject({ status: 200, contentType: "text/javascript; charset=utf-8" });
    expect(get("nibloft-desktop://launcher/launcher.css")).toMatchObject({ status: 200, contentType: "text/css; charset=utf-8" });
    expect(get("nibloft-desktop://launcher/logo.svg", "HEAD")).toMatchObject({ status: 200, contentType: "image/svg+xml" });
  });

  it("only reads", () => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) expect(get("nibloft-desktop://launcher/index.html", method)).toEqual({ status: 405 });
  });

  it("never leaves its folder", () => {
    for (const url of [
      "nibloft-desktop://launcher/../package.json",
      "nibloft-desktop://launcher/%2e%2e/package.json",
      "nibloft-desktop://launcher/%2E%2E%2Fpackage.json",
      "nibloft-desktop://launcher/..%2f..%2fetc%2fpasswd",
    ]) {
      expect(get(url).status, url).toBe(404);
    }
    expect(get("nibloft-desktop://launcher/..%5c..%5cwindows%5cwin.ini")).toEqual({ status: 400 });
    expect(get("nibloft-desktop://launcher/index.html%00.js")).toEqual({ status: 400 });
    expect(get("nibloft-desktop://launcher/%E0%A4%A")).toEqual({ status: 400 });
  });

  it("answers for its own host and kinds of files only", () => {
    expect(get("nibloft-desktop://other/index.html")).toEqual({ status: 404 });
    expect(get("nibloft-desktop://user:pw@launcher/index.html")).toEqual({ status: 404 });
    expect(get("https://launcher/index.html")).toEqual({ status: 404 });
    expect(get("nibloft-desktop://launcher/notes.txt")).toEqual({ status: 404 });
    expect(get("nibloft-desktop://launcher/scripts")).toEqual({ status: 404 });
    expect(get("not a url")).toEqual({ status: 400 });
  });

  it("allows no inline script and no requests elsewhere", () => {
    expect(LAUNCHER_CSP).toContain("default-src 'self'");
    expect(LAUNCHER_CSP).not.toContain("unsafe-inline");
    expect(LAUNCHER_CSP).not.toContain("unsafe-eval");
    expect(LAUNCHER_CSP).toContain("frame-ancestors 'none'");
  });
});

import { describe, expect, it } from "vitest";
import { buildSource } from "../scripts/build-source.cjs";
import fixture from "../src/about/fixture.json";
import { noticeKey, noticeSections, parseNotices, sourceLinks } from "../src/about/model";

describe("About source offers", () => {
  const {
    build: { commit },
    instance: fixtureInstance,
  } = fixture;
  const env = { NIBLOFT_APP_SOURCE_URL: "https://github.com/tinkerlyn/nibloft.git", NIBLOFT_APP_SOURCE_SHA: commit };

  it("uses a full commit or an explicit source archive for the app", () => {
    expect(buildSource(env)).toEqual({ url: `https://github.com/tinkerlyn/nibloft/tree/${commit}`, commit });
    expect(buildSource({ ...env, NIBLOFT_APP_SOURCE_ARCHIVE_URL: "https://archive.example.org/app.tar.gz" })).toEqual({
      url: "https://archive.example.org/app.tar.gz",
      commit,
    });
    expect(buildSource({})).toEqual({ url: "https://github.com/tinkerlyn/nibloft", commit: null });
    expect(() => buildSource({ NIBLOFT_APP_SOURCE_ARCHIVE_URL: "https://archive.example.org/app.tar.gz" })).toThrow(/requires NIBLOFT_APP_SOURCE_SHA/);
    expect(() => buildSource({ NIBLOFT_APP_SOURCE_SHA: "0123" })).toThrow(/full Git commit SHA/);
    expect(() => buildSource({ NIBLOFT_APP_SOURCE_ARCHIVE_URL: "file:///tmp/source" })).toThrow(/HTTP/);
  });

  it("uses the current instance descriptor independently, even if both URLs match", () => {
    const { url } = buildSource(env);
    expect(sourceLinks(url, fixtureInstance)).toEqual({
      app: url,
      server: { address: fixtureInstance.issuer, url: fixtureInstance.sourceCodeUrl },
    });
    expect(sourceLinks(url).server).toBeUndefined();
    expect(sourceLinks(undefined, fixtureInstance)).toEqual({
      app: undefined,
      server: { address: fixtureInstance.issuer, url: fixtureInstance.sourceCodeUrl },
    });
    expect(sourceLinks(url, { ...fixtureInstance, sourceCodeUrl: url }).server?.url).toBe(url);
    expect(sourceLinks(url, { ...fixtureInstance, sourceCodeUrl: "javascript:alert(1)" }).server).toBeUndefined();
  });
});

describe("bundled notices", () => {
  it("parses and groups components with stable version-specific keys", () => {
    const first = { kind: "npm", name: "library", version: "1.0.0", notices: [{ file: "LICENSE", text: "First licence" }] };
    const second = { ...first, kind: "pod" };
    const third = { ...first, version: "2.0.0" };
    const bundled = parseNotices(JSON.stringify({ schemaVersion: 1, app: { source: "https://example.org" }, components: [first, second, third] }));
    expect(noticeSections(bundled.components)).toEqual([
      { key: "npm", data: [first, third] },
      { key: "pod", data: [second] },
    ]);
    expect(new Set(bundled.components.map(noticeKey)).size).toBe(3);
    expect(() => parseNotices('{"schemaVersion":2}')).toThrow(/Invalid bundled notices/);
  });
});

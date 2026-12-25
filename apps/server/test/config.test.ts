import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("configuration", () => {
  it("needs a secret of its own in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow("APP_SECRET must be set");
    expect(() => loadConfig({ NODE_ENV: "production", APP_SECRET: "short" })).toThrow("at least 16");
    // The value of docker-compose.yml, left as it is.
    expect(() => loadConfig({ NODE_ENV: "production", APP_SECRET: "replace-me-with-a-long-random-string" })).toThrow("example value");
    expect(loadConfig({ NODE_ENV: "production", APP_SECRET: "0123456789abcdef0123456789abcdef" }).isProduction).toBe(true);
    // Development works without one.
    expect(loadConfig({}).appSecret).toBe("dev-secret-do-not-use-in-production");
  });

  it("doesn't look for releases unless asked, and never at Nootion's", () => {
    expect(loadConfig({}).updateCheck).toBe(false);
    expect(loadConfig({ UPDATE_CHECK: "false" }).updateCheck).toBe(false);
    expect(loadConfig({ UPDATE_CHECK: "true" }).updateCheck).toBe(true);
    expect(loadConfig({ UPDATE_CHECK: " ON " }).updateCheck).toBe(true);
    expect(loadConfig({}).updateCheckUrl).toBe("https://api.github.com/repos/tinkerlyn/nibloft/releases/latest");
    expect(loadConfig({}).updateCheckUrl).not.toMatch(/btronquo|nootion/i);
  });

  it("limits offline use of native apps only when asked, and refuses to start on anything but true or false", () => {
    expect(loadConfig({}).deviceOfflineAuthorization).toBe(false);
    expect(loadConfig({ DEVICE_OFFLINE_AUTHORIZATION: "false" }).deviceOfflineAuthorization).toBe(false);
    expect(loadConfig({ DEVICE_OFFLINE_AUTHORIZATION: "true" })).toMatchObject({ deviceOfflineAuthorization: true, browserOfflineAuthorization: false });
    for (const value of ["", "TRUE", "1", "yes", " true"]) {
      expect(() => loadConfig({ DEVICE_OFFLINE_AUTHORIZATION: value })).toThrow("DEVICE_OFFLINE_AUTHORIZATION must be true or false.");
    }
  });

  it("listens on HOST, every IPv4 address by default", () => {
    expect(loadConfig({ HOST: "::" }).host).toBe("::");
    expect(loadConfig({}).host).toBe("0.0.0.0");
  });

  it("accepts only a bare HTTPS origin for the push relay (MOBILE_PUSH_RELAY_ORIGIN)", () => {
    expect(loadConfig({}).mobilePushRelayOrigin).toBeUndefined();
    expect(loadConfig({ MOBILE_PUSH_RELAY_ORIGIN: " https://relay.example.test/ " }).mobilePushRelayOrigin).toBe("https://relay.example.test");
    // Device capabilities travel to this origin, so plain HTTP and anything beyond an origin are refused.
    for (const value of [
      "http://relay.example.test",
      "https://relay.example.test/path",
      "https://user@relay.example.test",
      "https://relay.example.test?x=1",
      "https://relay.example.test#x",
      "relay.example.test",
    ]) {
      expect(() => loadConfig({ MOBILE_PUSH_RELAY_ORIGIN: value }), value).toThrow("MOBILE_PUSH_RELAY_ORIGIN must be an HTTPS origin");
    }
  });

  it("links to the source code (SOURCE_CODE_URL)", () => {
    expect(loadConfig({}).sourceCodeUrl).toBe("https://github.com/tinkerlyn/nibloft");
    expect(loadConfig({ SOURCE_CODE_URL: " https://git.example.com/nibloft " }).sourceCodeUrl).toBe("https://git.example.com/nibloft");
    expect(() => loadConfig({ SOURCE_CODE_URL: "javascript:alert(1)" })).toThrow("SOURCE_CODE_URL");
  });
});

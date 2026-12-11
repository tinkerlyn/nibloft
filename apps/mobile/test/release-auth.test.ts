import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkReleaseAuth, checkReleaseProjectAuth, customSchemeSetting } from "../scripts/release-auth.cjs";

it("allows only an explicit free-team install to build Release with the custom scheme on", () => {
  const enabled = { [customSchemeSetting]: "true" };
  const personal = { ...enabled, NIBLOFT_IOS_FREE_TEAM_BUILD: "true", ACTION: "build" };
  expect(checkReleaseAuth({})).toBe("false");
  expect(() => checkReleaseAuth(enabled, true)).toThrow(/Set EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/);
  expect(checkReleaseAuth(personal, true)).toBe("true");
  expect(() => checkReleaseAuth({ ...personal, ACTION: "install" }, true)).toThrow(/Set EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/);
  expect(() => checkReleaseAuth({ ...personal, NIBLOFT_APP_SOURCE_ARCHIVE_URL: "https://example.test/source" }, true)).toThrow(
    /Set EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/,
  );
});

it("uses Expo's production env file unless the shell sets a value", () => {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-release-auth-"));
  try {
    vi.stubEnv(customSchemeSetting, undefined);
    vi.stubEnv("EXPO_NO_DOTENV", undefined);
    writeFileSync(join(dir, ".env"), `${customSchemeSetting}=false\n`);
    writeFileSync(join(dir, ".env.production.local"), `${customSchemeSetting}=true\n`);
    expect(() => checkReleaseProjectAuth(dir)).toThrow(/Set EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/);
    vi.stubEnv(customSchemeSetting, "false");
    expect(checkReleaseProjectAuth(dir)).toBe("false");
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
});

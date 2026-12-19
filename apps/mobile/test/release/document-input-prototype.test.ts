import { afterEach, expect, it, vi } from "vitest";

const load = async (env: Record<string, string>) => {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("../../app.config")).default;
};

afterEach(() => vi.unstubAllEnvs());

it("leaves the Document input prototype out of the config unless the measuring switch is on", async () => {
  expect((await load({ NIBLOFT_IOS_BUNDLE_ID: "dev.nibloft.ipad" })).extra).not.toHaveProperty("documentInputPrototype");
  expect((await load({ NIBLOFT_IOS_BUNDLE_ID: "dev.nibloft.ipad", NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE: "true" })).extra).toMatchObject({
    documentInputPrototype: true,
  });
});

it("refuses the measuring switch for the App Store bundle identifier", async () => {
  await expect(load({ NIBLOFT_IOS_BUNDLE_ID: "com.nibloft.app", NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE: "true" })).rejects.toThrow(
    /NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE is for measuring builds/,
  );
});

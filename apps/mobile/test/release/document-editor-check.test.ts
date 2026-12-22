import { afterEach, expect, it, vi } from "vitest";

const load = async (env: Record<string, string>) => {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("../../app.config")).default;
};

afterEach(() => vi.unstubAllEnvs());

it("leaves the Document editor check out of the config unless its switch is on", async () => {
  expect((await load({ NIBLOFT_IOS_BUNDLE_ID: "dev.nibloft.ipad" })).extra).not.toHaveProperty("documentEditorCheck");
  expect((await load({ NIBLOFT_IOS_BUNDLE_ID: "dev.nibloft.ipad", NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK: "1" })).extra).not.toHaveProperty("documentEditorCheck");
  expect((await load({ NIBLOFT_IOS_BUNDLE_ID: "dev.nibloft.ipad.editor-check", NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK: "true" })).extra).toMatchObject({
    documentEditorCheck: true,
  });
});

it("refuses the editor check switch for the App Store bundle identifier", async () => {
  await expect(load({ NIBLOFT_IOS_BUNDLE_ID: "com.nibloft.app", NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK: "true" })).rejects.toThrow(
    /NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK is for checking builds/,
  );
});

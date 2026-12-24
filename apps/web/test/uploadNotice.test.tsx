import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { UploadRecoveryActions } from "../src/editor/UploadRecovery";
import { EMPTY_UPLOAD_STATE, type UploadRecovery } from "../src/editor/upload-recovery";

vi.mock("react", async (original) => ({ ...(await original<object>()), useSyncExternalStore: (_: unknown, read: () => unknown) => read() }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({}));
vi.mock("../src/components/YourStorage", () => ({ YourStorage: () => null }));
vi.mock("../src/editor/upload", () => ({}));

const refused = (progress: boolean) => {
  const state = { ...EMPTY_UPLOAD_STATE, count: 1, names: ["plan.png"], canRetry: true, canDiscard: true, quota: true };
  const recovery = { getSnapshot: () => state, subscribe: () => () => {} } as unknown as UploadRecovery;
  return renderToStaticMarkup(<UploadRecoveryActions recovery={recovery} progress={progress} />);
};

it("keeps the notice of a page in view, however far below its beginning the image was added", () => {
  expect(refused(true)).toContain("plan.png");
  expect(refused(true)).toMatch(/^<div class="sticky /);
  // Under a cell, a cover or a video it is where the file was chosen.
  expect(refused(false)).not.toContain("sticky");
});

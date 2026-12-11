import { onTestFinished, vi } from "vitest";
import { CATALOG_DIGEST_INTERVAL_MS } from "../../../server/src/mobile/changes/writes.ts";

export function advanceCatalogWindow() {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS);
  onTestFinished(() => {
    clock.mockRestore();
  });
}

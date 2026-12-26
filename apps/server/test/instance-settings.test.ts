import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { DEFAULT_INSTANCE_SETTINGS } from "@nibloft/shared";
import { instanceSettings } from "../src/db/schema.js";
import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";
import { makeApp } from "./helpers.js";

it("keeps the other settings when a stored one can't be read, and says so once", async () => {
  const app = await makeApp();
  const chosen = { ...DEFAULT_INSTANCE_SETTINGS, allowGuests: false, appName: "Example", pageTypes: { file: true, notebook: false, whiteboard: false } };
  saveInstanceSettings(app.db, chosen);
  app.db
    .update(instanceSettings)
    .set({ config: { ...chosen, weekStart: "someday", auditRetentionDays: -1 } as never })
    .where(eq(instanceSettings.id, "default"))
    .run();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (let i = 0; i < 2; i++) expect(getInstanceSettings(app.db)).toEqual(chosen);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([message]) => /"(\w+)"/.exec(String(message))![1]).sort()).toEqual(["auditRetentionDays", "weekStart"]);
  } finally {
    warn.mockRestore();
    await app.close();
  }
});

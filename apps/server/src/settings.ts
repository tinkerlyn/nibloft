import { eq } from "drizzle-orm";
import { DEFAULT_INSTANCE_SETTINGS, instanceSettingsInput, setAppName, setWeekStart, type InstanceSettings } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { instanceSettings } from "./db/schema.js";

const ROW = "default";

/** The server-wide choices of administrators; the defaults until they change one. */
export function getInstanceSettings(db: DbLike): InstanceSettings {
  const row = db.select().from(instanceSettings).where(eq(instanceSettings.id, ROW)).get();
  const parsed = instanceSettingsInput.safeParse(row?.config ?? {});
  return parsed.success ? parsed.data : DEFAULT_INSTANCE_SETTINGS;
}

export function saveInstanceSettings(db: DbLike, input: InstanceSettings): InstanceSettings {
  db.insert(instanceSettings)
    .values({ id: ROW, config: input })
    .onConflictDoUpdate({ target: instanceSettings.id, set: { config: input, updatedAt: new Date() } })
    .run();
  const saved = getInstanceSettings(db);
  // Texts say the instance's name from now on (see setAppName).
  setAppName(saved.appName);
  // Date filters ("this week") count from the chosen first day.
  setWeekStart(saved.weekStart);
  return saved;
}

/** Hands the saved name to t(), and the first day of the week to the date filters, when the server starts. */
export function loadAppName(db: DbLike): void {
  const settings = getInstanceSettings(db);
  setAppName(settings.appName);
  setWeekStart(settings.weekStart);
}

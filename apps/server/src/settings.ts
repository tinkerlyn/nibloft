import { eq } from "drizzle-orm";
import { instanceSettingsInput, setAppName, setWeekStart, type InstanceSettings } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { instanceSettings } from "./db/schema.js";

const ROW = "default";

/** Fields already reported as unreadable: settings are read on nearly every request. */
const reported = new Set<string>();

/**
 * The server-wide choices of administrators; the defaults until they change one. A stored field that can't be read
 * falls back to its own default: the other choices (no guests, say) stay as they were made.
 */
export function getInstanceSettings(db: DbLike): InstanceSettings {
  const row = db.select().from(instanceSettings).where(eq(instanceSettings.id, ROW)).get();
  const stored: object = row?.config ?? {};
  const parsed = instanceSettingsInput.safeParse(stored);
  if (parsed.success) return parsed.data;
  const unreadable = new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "")));
  for (const field of unreadable) {
    if (reported.has(field)) continue;
    reported.add(field);
    console.warn(`Instance settings: the stored "${field}" can't be read, its default is used until an administrator sets it again.`);
  }
  return instanceSettingsInput.parse(Object.fromEntries(Object.entries(stored).filter(([field]) => !unreadable.has(field))));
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

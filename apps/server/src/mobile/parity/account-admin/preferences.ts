import { ACCOUNT_EMAIL_KINDS, EMAIL_DEFAULTS, readerPreferenceValues, type AccountEmailKind, type MobileCommand, type MobileCommandTarget } from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import type { DbLike } from "../../../db/index.js";
import { users } from "../../../db/schema.js";
import { writeReaderSettings } from "../../../annotations.js";
import { unauthorized } from "../../../http.js";
import { canonicalPayloadHash } from "../../../page-creation.js";
import { toPublicUser } from "../../../users.js";
import { setWatchPrefs, watchPrefs } from "../../../watching.js";
import type { CommandContext } from "../../commands/handlers.js";
import { invalidCommand, type createRevisions } from "../../commands/revisions.js";

const TARGET = "preferences";

type Clock = { field: string; clock: number; mobile_order: number | null };
type Value = MobileCommandTarget["fields"][string]["value"];
type PreferenceCommand = Extract<MobileCommand, { type: "preferences.set" }>;

function readClocks(db: DbLike, userId: string) {
  return new Map(
    db
      .all<Clock>(
        sql`
    SELECT field, clock, mobile_order FROM mobile_preference_clocks WHERE user_id = ${userId}
  `,
      )
      .map((row) => [row.field, row]),
  );
}

export function preferencesTarget(db: DbLike, userId: string, revisions: ReturnType<typeof createRevisions>) {
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  if (!user || user.disabled) throw unauthorized();
  const { locale, dateOrder, sidebarHidden } = toPublicUser(user);
  const fields: Record<string, Value> = { locale, dateOrder, sidebarHidden };
  for (const key of ACCOUNT_EMAIL_KINDS) fields[`email.${key}`] = user.emailPrefs[key] ?? EMAIL_DEFAULTS[key];
  for (const [reason, on] of Object.entries(watchPrefs(db, userId))) fields[`watch.${reason}`] = on;
  Object.assign(fields, readerPreferenceValues(user.readerSettings));
  const clocks = readClocks(db, userId);
  const cells = new Map(
    Object.entries(fields).map(([field, value]) => {
      const entry = clocks.get(field);
      return [field, { value, hash: canonicalPayloadHash(value), clock: entry?.mobile_order ?? entry?.clock ?? 0 }];
    }),
  );
  const clock = Math.max(...Array.from(cells.values(), (cell) => cell.clock));
  return { ...revisions.project(TARGET, user.createdAt.getTime(), clock, cells), clocks };
}

export function writeEmailPreferences(db: DbLike, userId: string, input: Partial<Record<AccountEmailKind, boolean>>) {
  const stored = db.select({ prefs: users.emailPrefs }).from(users).where(eq(users.id, userId)).get()?.prefs ?? {};
  db.update(users)
    .set({ emailPrefs: { ...stored, ...input } })
    .where(eq(users.id, userId))
    .run();
}

/**
 * A browser edit of a synced preference that the database trigger does not see (reader settings, and what somebody watches
 * by themselves, live in JSON columns of their own). Same rule as the trigger: the clock moves past both now and its last value, and the iPad's order is
 * forgotten.
 */
export function advancePreferenceClocks(db: DbLike, userId: string, fields: readonly string[]) {
  for (const field of fields) {
    db.run(sql`
      INSERT INTO mobile_preference_clocks (user_id, field, clock) VALUES (${userId}, ${field}, CAST(unixepoch('subsec') * 1000 AS INTEGER))
      ON CONFLICT (user_id, field) DO UPDATE SET clock = max(excluded.clock, clock + 1), mobile_order = NULL
    `);
  }
}

export function normalizeSidebar(hidden: string[]) {
  return [...new Set(hidden)];
}

export const preferenceCommands = {
  "preferences.set": ({ tx, actor, revisions, dependency }: CommandContext, command: PreferenceCommand): MobileCommandTarget => {
    const { locale, dateOrder, sidebarHidden, email, watch, reader } = command.payload;
    const values = {
      ...(locale === undefined ? {} : { locale }),
      ...(dateOrder === undefined ? {} : { dateOrder }),
      ...(sidebarHidden === undefined ? {} : { sidebarHidden: normalizeSidebar(sidebarHidden) }),
    };
    const { colorLabels, ...settings } = reader ?? {};
    const fields = [
      ...Object.keys(values),
      ...Object.keys(email ?? {}).map((key) => `email.${key}`),
      ...Object.keys(watch ?? {}).map((reason) => `watch.${reason}`),
      ...Object.keys(settings).map((key) => `reader.${key}`),
      ...Object.keys(colorLabels ?? {}).map((color) => `reader.colorLabels.${color}`),
    ];
    if (!fields.length) throw invalidCommand();
    const before = preferencesTarget(tx, actor.userId, revisions);
    const orders = revisions.compareFields(before, command, revisions.bases(command, dependency), fields);
    if (Object.keys(values).length) tx.update(users).set(values).where(eq(users.id, actor.userId)).run();
    if (email) writeEmailPreferences(tx, actor.userId, email);
    if (watch) setWatchPrefs(tx, actor.userId, watch);
    if (reader && !writeReaderSettings(tx, actor.userId, reader)) throw invalidCommand("The reader settings are too large.");
    const now = tx.get<{ now: number }>(sql`SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now`)!.now;
    for (const [field, order] of orders) {
      const clock = Math.min(order, Math.max(now, (before.clocks.get(field)?.clock ?? 0) + 1));
      tx.run(sql`
        INSERT INTO mobile_preference_clocks (user_id, field, clock, mobile_order) VALUES (${actor.userId}, ${field}, ${clock}, ${order})
        ON CONFLICT (user_id, field) DO UPDATE SET clock = excluded.clock, mobile_order = excluded.mobile_order
      `);
    }
    return preferencesTarget(tx, actor.userId, revisions).snapshot(fields);
  },
};

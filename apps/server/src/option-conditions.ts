import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { columnsBehindOptions, hasOptions, t, type DatabaseProperty, type optionInput, type SelectOption } from "@nibloft/shared";
import { fromOlderOptions, withUnsentOptions, type OptionBefore } from "@nibloft/shared/narrow-database";
import { canControl } from "@nibloft/shared/show-when";
import type { ShowWhen } from "@nibloft/shared/presentation";
import { and, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { canReadAs, listProperties, liveRowOf, readableColumns } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, pages } from "./db/schema.js";
import { HttpError } from "./http.js";
import { pageReader } from "./permissions.js";
import { assertChoosablePeople } from "./person-cells.js";

/**
 * What the options of a column are offered for ("offered when Project is App"), as somebody saves it. See
 * docs/TRACKER_CONTRACTS.md, "Options for some rows only".
 */

/**
 * Refuses values that a condition on this column can't name: what the column doesn't have, or what the person can't read, both
 * in the same words. `property`: with the options that person is sent.
 */
export function checkConditionValues(db: DbLike, userId: string, databaseId: string, property: DatabaseProperty, ids: string[], refuse: () => Error) {
  if (property.type === "checkbox") {
    if (ids.some((value) => value !== "true" && value !== "false")) throw refuse();
  } else if (property.type === "person") {
    for (let i = 0; i < ids.length; i += 100) assertChoosablePeople(db, userId, databaseId, [property], { [property.id]: ids.slice(i, i + 100) }, null);
  } else if (property.type === "relation") {
    const target = property.config.databaseId;
    const live = target
      ? db
          .select({ id: pages.id })
          .from(pages)
          .where(and(inArray(pages.id, ids), liveRowOf(target)))
          .all()
      : [];
    const readable = pageReader(db, userId, ids);
    if (live.length !== ids.length || !ids.every(readable)) throw refuse();
  } else if (ids.some((value) => !property.config.options?.some((option) => option.id === value))) throw refuse();
}

const refuseCondition = () => new HttpError(400, "bad_option_condition", t("error.optionCondition"));

/**
 * The options of a column to store, from those somebody saved. What they weren't sent stays (`withUnsentOptions`). Only what a
 * condition newly names is judged, against the conditions they were sent: a project or column deleted since stays in it, and the
 * column must still save.
 *
 * `had`: the options as they had them when they made this list (`fromOlderOptions`). They may be sent more by now, because a
 * project was shared with them or came back, and leaving out what they never saw is no wish to delete it. Without it, a list
 * can't take away an option that is offered for some rows only, nor a value it is offered for: that answer asks to load again.
 */
export function optionsToStore(
  db: DbLike,
  userId: string,
  databaseId: string,
  properties: DatabaseProperty[],
  prop: Pick<DatabaseProperty, "id"> & Partial<Pick<DatabaseProperty, "config">>,
  given: readonly z.infer<typeof optionInput>[],
  had?: readonly OptionBefore[],
): SelectOption[] {
  const stored = prop.config?.options ?? [];
  if (!stored.some(({ when }) => when) && !given.some(({ when }) => when)) {
    if (!had) return given.map(({ when: _, ...option }) => option);
    return atMost500(withUnsentOptions(stored, fromOlderOptions(stored, given, had).sent, given));
  }
  const canRead = canReadAs(db, userId);
  const readable = readableColumns(db, databaseId, properties, canRead);
  const now = readable.find((p) => p.id === prop.id)?.config.options ?? [];
  if (!had && takesAway(now, given)) throw new HttpError(409, "options_changed", t("error.optionsChanged"));
  const { sent, saved } = had ? fromOlderOptions(now, given, had) : { sent: now, saved: given };
  const options = atMost500(withUnsentOptions(stored, sent, saved));

  // As they were sent and saved it: what else is stored gets the answer that something made up gets.
  const known = new Set(sent.flatMap(({ when }) => (when ? [when.propertyId, ...when.isAnyOf.map((id) => `${when.propertyId} ${id}`)] : [])));
  const added = new Map<string, Set<string>>();
  for (const { when } of saved) {
    if (!when) continue;
    const ids = added.get(when.propertyId) ?? new Set();
    if (!known.has(when.propertyId)) added.set(when.propertyId, ids);
    for (const id of when.isAnyOf) if (!known.has(`${when.propertyId} ${id}`)) added.set(when.propertyId, ids.add(id));
  }
  for (const [id, values] of added) {
    const column = readable.find((p) => p.id === id);
    // Options that depend on each other in a circle would each wait for the other to be chosen.
    if (!column || !canControl(column.type) || id === prop.id || columnsBehindOptions(properties, id).has(prop.id)) throw refuseCondition();
    const ids = [...values];
    checkConditionValues(db, userId, databaseId, column, ids, refuseCondition);
    if (!ids.every((value) => (column.type !== "relation" && column.type !== "person") || canRead.knows(column, value, databaseId))) throw refuseCondition();
  }
  return options;
}

/** With what was kept, a list can grow longer than a column may have. */
function atMost500(options: SelectOption[]) {
  if (options.length > 500) throw refuseCondition();
  return options;
}

/** Whether a list leaves out something that depends on what its author may read. Only what they are sent is compared. */
function takesAway(sent: readonly SelectOption[], saved: readonly z.infer<typeof optionInput>[]) {
  const list = new Map(saved.map((option) => [option.id, option]));
  return sent.some(({ id, when }) => {
    const next = list.get(id);
    if (!when || !next) return !!when;
    return next.when?.propertyId === when.propertyId && !when.isAnyOf.every((value) => next.when!.isAnyOf.includes(value));
  });
}

/** Before a column is made with an id its client chose: limits that name a deleted column of that id don't become its own. */
export function releaseOldLimits(tx: DbLike, databaseId: string, propertyId: string) {
  const nowhere = randomUUID();
  for (const { id, config } of listProperties(tx, databaseId)) {
    if (!config.options?.some(({ when }) => when?.propertyId === propertyId)) continue;
    const options = config.options.map((option) =>
      option.when?.propertyId === propertyId ? { ...option, when: { ...option.when, propertyId: nowhere } } : option,
    );
    tx.update(databaseProperties)
      .set({ config: { ...config, options } })
      .where(eq(databaseProperties.id, id))
      .run();
  }
}

/**
 * After a column with options that others depend on was changed, got another type or was deleted (`is`: null). Whether somebody
 * may know of an option that depends on another one hangs on that one, and can't be found out once it is gone. So a limit that
 * ends is taken off, unless the options it names were limited themselves: then theirs takes its place, and nobody learns of an
 * option they couldn't see before. A row or person that a condition names can still be asked about, so relations need nothing.
 */
export function settleOptions(tx: DbLike, databaseId: string, was: DatabaseProperty, is: DatabaseProperty | null) {
  const controls = !!is && canControl(is.type);
  if (was.type === "relation" || !canControl(was.type) || (was.type === "person" && is?.type === "person")) return;
  const before = new Map(was.config.options?.map((option) => [option.id, option]));
  const left = controls && hasOptions(is.type) ? new Set(is.config.options?.map(({ id }) => id)) : null;
  // The ids of people mean nothing to a column of another kind, nor to what that one becomes later: as if this one had been deleted.
  const nowhere = randomUUID();
  const settled = (when: ShowWhen): ShowWhen | undefined => {
    if (was.type === "person") return { ...when, propertyId: nowhere };
    const limits = when.isAnyOf.map((id) => before.get(id)?.when);
    if (left) {
      const isAnyOf = when.isAnyOf.filter((id, at) => left.has(id) || !limits[at]);
      if (isAnyOf.length) return isAnyOf.length === when.isAnyOf.length ? when : { ...when, isAnyOf };
    }
    const [first] = limits;
    if (!first || limits.includes(undefined)) return undefined;
    const named = limits.flatMap((limit) => (limit!.propertyId === first.propertyId ? limit!.isAnyOf : []));
    return { ...first, isAnyOf: [...new Set(named)].slice(0, 500) };
  };
  for (const { id, config } of listProperties(tx, databaseId)) {
    if (id === was.id || !config.options?.some(({ when }) => when?.propertyId === was.id)) continue;
    const options = config.options.map(({ when, ...option }): SelectOption => {
      const next = when?.propertyId === was.id ? settled(when) : when;
      return { ...option, ...(next && { when: next }) };
    });
    if (!isDeepStrictEqual(options, config.options))
      tx.update(databaseProperties)
        .set({ config: { ...config, options } })
        .where(eq(databaseProperties.id, id))
        .run();
  }
}

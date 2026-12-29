import { columnsBehindOptions, t, type DatabaseProperty, type optionInput, type SelectOption } from "@nibloft/shared";
import { withUnsentOptions } from "@nibloft/shared/narrow-database";
import { canControl } from "@nibloft/shared/show-when";
import { and, inArray } from "drizzle-orm";
import type { z } from "zod";
import { canReadAs, liveRowOf, readableColumns } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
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
 * condition newly names is judged: a project or column deleted since stays in it, and the column must still save.
 */
export function optionsToStore(
  db: DbLike,
  userId: string,
  databaseId: string,
  properties: DatabaseProperty[],
  prop: Pick<DatabaseProperty, "id"> & Partial<Pick<DatabaseProperty, "config">>,
  saved: readonly z.infer<typeof optionInput>[],
): SelectOption[] {
  const stored = prop.config?.options ?? [];
  if (!stored.some(({ when }) => when) && !saved.some(({ when }) => when)) return saved.map(({ when: _, ...option }) => option);
  const canRead = canReadAs(db, userId);
  const readable = readableColumns(db, databaseId, properties, canRead);
  const options = withUnsentOptions(stored, readable.find((p) => p.id === prop.id)?.config.options ?? [], saved);
  if (options.length > 500) throw refuseCondition();

  const known = new Set(stored.flatMap(({ when }) => (when ? [when.propertyId, ...when.isAnyOf.map((id) => `${when.propertyId} ${id}`)] : [])));
  const added = new Map<string, Set<string>>();
  for (const { when } of options) {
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
    if (!ids.every((value) => (column.type !== "relation" && column.type !== "person") || canRead.knows(column, value))) throw refuseCondition();
  }
  return options;
}

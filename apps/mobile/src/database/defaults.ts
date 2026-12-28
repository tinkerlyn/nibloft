import { COMPUTED_TYPES, dateFromString, dayIn, newRowValues, valueSchema, type CellValue } from "../reuse/database";
import type { RowCreate, ViewInfo } from "./model";
import type { ProjectedProperty } from "./schema/projection";
import type { PluginCatalog } from "../plugins/fallback/catalog";
import { canWritePluginCell } from "../plugins/registry";
import { boardSubGroupProperty, canMoveCards, viewGroupProperty } from "./model/board";

/** The limits of `rowInput.links` in `@nibloft/shared`. */
const MAX_LINKS = 20;
const MAX_LINK_TEXT = 500;

export function rowDefaults(
  info: ViewInfo,
  accountId: string,
  weekStartsOn: 0 | 1,
  group?: string,
  plugins?: PluginCatalog,
  /** Board: the row of columns (sub-group) the new card is added to. */
  lane?: string,
): Pick<RowCreate, "values" | "links" | "pageType"> {
  // A view ordered by the server (or not at all) cannot tell which values keep a new row in it.
  if (info.ordering !== "local" || !info.view) return {};
  const { config, type } = info.view;
  const properties = info.schema.properties;
  const prop = type === "board" ? viewGroupProperty(type, properties, config) : properties.find(({ id }) => id === config.groupBy);
  const at = new Date(info.evaluatedAt);
  const now = info.timeZone ? dateFromString(dayIn(at, info.timeZone)) : at;
  // The groups of a relation are its rows, named by their titles.
  const related = prop?.type === "relation" ? Object.fromEntries(info.groups.map(({ key, label }) => [key, { title: label }])) : undefined;
  const prefill = newRowValues(
    { properties, rows: [], me: accountId, page: info.schema.linked?.pageId, related, weekStartsOn, timeZone: info.timeZone },
    config,
    prop && group !== undefined ? { prop, key: group } : undefined,
    now,
  );
  // As on the web, a card added to a row of columns takes its value when cards can move between those rows.
  const sub = type === "board" && lane !== undefined && canMoveCards(prop) ? boardSubGroupProperty(properties, config) : undefined;
  if (sub && canMoveCards(sub)) {
    Object.assign(prefill.values, newRowValues({ properties, rows: [], me: accountId, weekStartsOn, timeZone: info.timeZone }, {}, { prop: sub, key: lane! }, now).values);
  }
  const values: Record<string, CellValue> = {};
  for (const [id, value] of Object.entries(prefill.values)) {
    const property = properties.find((item) => item.id === id);
    // The cells of a column whose new type waits to be sent can't be filled in yet.
    if (!property || (property as ProjectedProperty).pending || COMPUTED_TYPES.includes(property.type)) continue;
    if (property.type === "plugin" && !canWritePluginCell(property, value, plugins)) continue;
    const parsed = valueSchema(property.type).safeParse(value);
    if (!parsed.success) continue;
    const optionIds = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
    if (
      ["select", "status", "multi_select"].includes(property.type) &&
      optionIds.some((id) => id !== null && !property.config.options?.some((option) => option.id === id))
    )
      continue;
    values[id] = parsed.data;
  }
  const pageType = prefill.pageType === "notebook" || prefill.pageType === "whiteboard" ? prefill.pageType : undefined;
  // A view may hold more relation filters than a new row may link (`rowInput.links`): leave that relation unlinked
  // rather than have the whole row refused.
  const links = Object.fromEntries(
    Object.entries(prefill.links).filter(([, texts]) => texts.length <= MAX_LINKS && texts.every((text) => text.length <= MAX_LINK_TEXT)),
  );
  return { values, pageType, ...(Object.keys(links).length && { links }) };
}

import { COMPUTED_TYPES, dateFromString, dayIn, newRowValues, valueSchema, type CellValue } from "../reuse/database";
import type { RowCreate, ViewInfo } from "./model";
import type { PluginCatalog } from "../plugins/fallback/catalog";
import { canWritePluginCell } from "../plugins/registry";

export function rowDefaults(
  info: ViewInfo,
  accountId: string,
  weekStartsOn: 0 | 1,
  group?: string,
  plugins?: PluginCatalog,
): Pick<RowCreate, "values" | "pageType"> {
  if (info.ordering === "disabled" || !info.view) return {};
  const { config } = info.view;
  const properties = info.schema.properties;
  const prop = properties.find(({ id }) => id === config.groupBy);
  const at = new Date(info.evaluatedAt);
  const now = info.timeZone ? dateFromString(dayIn(at, info.timeZone)) : at;
  const prefill = newRowValues(
    { properties, rows: [], me: accountId, weekStartsOn, timeZone: info.timeZone },
    config,
    prop && group !== undefined ? { prop, key: group } : undefined,
    now,
  );
  const values: Record<string, CellValue> = {};
  for (const [id, value] of Object.entries(prefill.values)) {
    const property = properties.find((item) => item.id === id);
    if (!property || COMPUTED_TYPES.includes(property.type)) continue;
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
  return { values, pageType };
}

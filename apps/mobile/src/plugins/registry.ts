import type { DatabaseProperty } from "../reuse/database";
import type { PluginCatalog } from "./fallback/catalog";
import { validRatingWrite } from "./rating/value";

type NativePlugin = {
  cell?: { type: string; kind: "rating"; accepts: (value: unknown) => boolean };
};

const implementations: ReadonlyMap<string, NativePlugin> = new Map([
  ["rating", { cell: { type: "stars", kind: "rating", accepts: validRatingWrite } }],
  ["timer", {}],
]);

export function nativePlugin(id: string) {
  return implementations.get(id);
}

export function propertyPlugin(prop: DatabaseProperty, catalog: PluginCatalog | undefined) {
  if (prop.type !== "plugin") return;
  const spec = prop.config.plugin;
  const plugin = catalog?.find(({ id }) => id === spec?.id);
  const implementation = spec && nativePlugin(spec.id);
  const cell = implementation?.cell?.type === spec?.type ? implementation?.cell : undefined;
  return { name: pluginName(spec?.id, catalog), cell, enabled: plugin?.enabled };
}

export function canWritePluginCell(prop: DatabaseProperty, value: unknown, catalog: PluginCatalog | undefined) {
  const plugin = propertyPlugin(prop, catalog);
  return plugin?.enabled === true && plugin.cell?.accepts(value) === true;
}

export function pluginName(id: string | undefined, catalog: PluginCatalog | undefined) {
  return plainPluginValue(catalog?.find((plugin) => plugin.id === id)?.name) || id;
}

export function plainPluginValue(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) return;
  const characters = Array.from(value);
  return characters.length > 160 ? characters.slice(0, 160).join("") + "…" : value;
}

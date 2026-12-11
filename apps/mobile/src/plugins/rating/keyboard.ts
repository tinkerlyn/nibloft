import type { GridKey } from "../../database/table/keyboard";
import type { DatabaseProperty } from "../../reuse/database";
import type { PluginCatalog } from "../fallback/catalog";
import { propertyPlugin } from "../registry";

export function ratingGridAction(
  key: GridKey,
  adjusting: boolean,
  property: DatabaseProperty,
  catalog: PluginCatalog | undefined,
  editable: boolean,
  projected: boolean,
) {
  const plugin = propertyPlugin(property, catalog);
  if (!editable || projected || plugin?.cell?.kind !== "rating" || plugin.enabled !== true) return;
  if (!adjusting) return key === "return" ? "enter" : undefined;
  if (key === "return" || key === "escape") return "exit";
  if (key === "up" || key === "right") return 1;
  if (key === "down" || key === "left") return -1;
}

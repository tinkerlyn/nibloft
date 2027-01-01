import { t, type DatabaseProperty, type DatabaseRow } from "@nibloft/shared";
import { branchName } from "@nibloft/shared/pull-keys";
import { rowKeyText } from "@nibloft/shared/row-keys";
import type { PRODUCT_MANAGEMENT } from "@nibloft/shared/trackers";
import { toast } from "../components/Toasts";
import { copyText } from "../lib/browser";
import { featureOn } from "../lib/features";

// Only its type, as the module says all that a tracker is and the menus of every page would load it.
const TRACKERS_IN: typeof PRODUCT_MANAGEMENT = "product_management";

/** "Copy branch name" in the menus of an item, where product management is on. Null: it has no key that a pull request could name it by. */
export function copyBranchName(
  workspaceId: string | undefined,
  properties: readonly DatabaseProperty[],
  row: Pick<DatabaseRow, "title" | "values" | "keys">,
  allowed?: () => boolean,
): (() => Promise<void>) | null {
  if (!workspaceId || !featureOn(TRACKERS_IN, workspaceId)) return null;
  const column = properties.find(({ type }) => type === "unique_id");
  const key = column && rowKeyText(column.config, row.values[column.id], row.keys?.[column.id]);
  const name = key ? branchName(key, row.title) : null;
  if (!name) return null;
  return async () => {
    if (await copyText(name, allowed)) toast({ text: t("github.branch.copied", { name }) });
  };
}

import { Cell } from "../database/cells/core/Cell";
import { markLabel } from "../database/cells/core/value";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { MessageKey } from "../reuse/database";
import type { ComponentProps } from "react";
import { PluginCell } from "./fallback/PluginCell";
import { RatingCell } from "./rating/RatingCell";
import type { RatingCommit } from "./rating/save";
import { propertyPlugin } from "./registry";
import { usePluginCatalog } from "./usePluginCatalog";

type Props = ComponentProps<typeof Cell> & {
  rowId: string;
  writeReason?: MessageKey;
  commit?: RatingCommit;
};

export function DatabaseCell({ rowId, writeReason, commit, ...props }: Props) {
  if (props.prop.type !== "plugin") return <Cell {...props} />;
  return <PluginDatabaseCell {...props} rowId={rowId} writeReason={writeReason} commit={commit} />;
}

function PluginDatabaseCell({ rowId, writeReason, commit, ...props }: Props) {
  const { t } = useAccountPresentation();
  const plugins = usePluginCatalog();
  const plugin = propertyPlugin(props.prop, plugins);
  if (!plugin) return <Cell {...props} />;
  if (plugin.cell?.kind === "rating" && plugin.enabled !== false && !props.mark) {
    return (
      <RatingCell
        key={rowId + ":" + props.prop.id}
        label={[props.prop.name, props.rowTitle || t("common.untitled")].join(", ")}
        hint={t(writeReason ?? "mobilePlugins.propertyReadOnly")}
        value={props.value}
        selected={props.selected}
        onFocus={props.onFocus}
        commit={plugin.enabled === true && !writeReason ? commit : undefined}
      />
    );
  }
  return (
    <PluginCell
      plugin={plugin.name}
      property={props.prop.name}
      pageId={rowId}
      row={[props.rowTitle || t("common.untitled"), props.mark && t(markLabel(props.mark))].filter(Boolean).join(", ")}
      value={props.value}
      selected={props.selected}
      onFocus={props.onFocus}
      onMenu={props.onMenu}
    />
  );
}

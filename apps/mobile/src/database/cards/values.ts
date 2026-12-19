import type { AccountConnection } from "../../connection/types";
import { optionChip, type OptionColor } from "../../design/tokens";
import { plainPluginValue } from "../../plugins/registry";
import type { DatabaseProperty, MessageKey } from "../../reuse/database";
import { cellValue, formatCell, markLabel, type CellFormat } from "../cells/core/value";
import { showValue } from "../gallery/layout";
import type { WindowRow } from "../table/window";

export type CardValue = { prop: DatabaseProperty; text: string; chip?: (typeof optionChip)[OptionColor]; mark?: string };

/**
 * The property values a card shows under its title (gallery, board): the view's visible properties that hold a value,
 * as plain text, with the option colour of a select or status.
 */
export function cardValues(
  item: WindowRow,
  properties: readonly DatabaseProperty[],
  format: CellFormat,
  account: Pick<AccountConnection, "identity" | "displayName"> | undefined,
  t: (key: MessageKey) => string,
): CardValue[] {
  return properties
    .filter((prop) => showValue(item.row, prop))
    .map((prop) => {
      const value = cellValue(item.row, prop);
      const mark = item.row.marks[prop.id];
      const text = prop.type === "plugin" ? (plainPluginValue(value) ?? "") : formatCell(prop, value, format, account);
      const option = (prop.type === "select" || prop.type === "status") && prop.config.options?.find(({ id }) => id === value);
      return { prop, text, chip: option ? optionChip[option.color ?? "gray"] : undefined, mark: mark && t(markLabel(mark)) };
    });
}

/** What VoiceOver reads for a card: how to open it, then each value with its property's name. */
export function cardLabel(opening: string, values: readonly CardValue[]) {
  return [opening, ...values.map(({ prop, text, mark }) => [prop.name, text, mark].filter(Boolean).join(", "))].join(", ");
}

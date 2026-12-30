import type { AccountConnection } from "../../connection/types";
import { optionChip, type OptionColor } from "../../design/tokens";
import { plainPluginValue } from "../../plugins/registry";
import type { DatabaseProperty, MessageKey } from "../../reuse/database";
import { cellKey, cellValue, formatCell, markLabel, type CellFormat } from "../cells/core/value";
import { showValue } from "../gallery/layout";
import { optionMark } from "../statusMark";
import type { WindowRow } from "../table/window";

/** `sign`: before the text, that of a status's category. */
export type CardValue = { prop: DatabaseProperty; text: string; spoken?: string; chip?: (typeof optionChip)[OptionColor]; sign?: string; mark?: string };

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
      const text = prop.type === "plugin" ? (plainPluginValue(value) ?? "") : formatCell(prop, value, format, account, cellKey(item.row, prop));
      const spoken = prop.type === "plugin" ? text : formatCell(prop, value, { ...format, spoken: true }, account, cellKey(item.row, prop));
      const option = (prop.type === "select" || prop.type === "status") && prop.config.options?.find(({ id }) => id === value);
      return { prop, text, ...(spoken !== text && { spoken }), chip: option ? optionChip[option.color ?? "gray"] : undefined, sign: optionMark(prop, option), mark: mark && t(markLabel(mark)) };
    });
}

/** What VoiceOver reads for a card: how to open it, then each value with its property's name. */
export function cardLabel(opening: string, values: readonly CardValue[], /** Beside its title: that the row is blocked. */ note?: string) {
  return [opening, ...(note ? [note] : []), ...values.map(({ prop, text, spoken, mark }) => [prop.name, spoken ?? text, mark].filter(Boolean).join(", "))].join(", ");
}

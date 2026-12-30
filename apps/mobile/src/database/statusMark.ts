import { statusGroupOf, type DatabaseProperty, type SelectOption, type StatusGroup } from "../reuse/database";

type Grouped = Pick<SelectOption, "group">;

// The double circle, as the dotted one is drawn small and low on iPadOS.
const signs: Record<StatusGroup, string> = { backlog: "◎", todo: "○", in_progress: "◐", done: "●", cancelled: "✕" };

/** The sign of a status's category, before its name: the dot of the web. */
export const statusMark = (status: Grouped) => signs[statusGroupOf(status)] + "\u00a0";

/** The same for an option of any column: only those of a status column have a category. */
export const optionMark = (prop: Pick<DatabaseProperty, "type"> | undefined, option: Grouped | false | "" | undefined): string =>
  option && prop?.type === "status" ? statusMark(option) : "";

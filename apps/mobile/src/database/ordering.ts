import { ORDER_STEPS, placeAt, type DatabaseProperty, type OrderStep, type RowPlace } from "../reuse/database";
import type { MessageKey } from "../reuse/i18n";
import { writeReason } from "./cells/core/value";
import type { ViewInfo, ViewRow } from "./model";

/*
 * Rows put in order by hand, in boards, lists and tables, as on the web (apps/web/src/database/ordering.tsx). There is one
 * order for all the views without a sort: what is sent is the row's place beside one that the person sees.
 */

/** The columns a view sorts its rows by. Without any, it shows the manual order. */
export function sortedBy(info: Pick<ViewInfo, "schema" | "view">): DatabaseProperty[] {
  return (info.view?.config.sorts ?? []).flatMap(({ propertyId }) => info.schema.properties.find(({ id }) => id === propertyId) ?? []);
}
export const sortNames = (sorts: readonly DatabaseProperty[]) => sorts.map(({ name }) => name).join(", ");

/** Whether a drop decides a row's place, and not only its group. */
export const canOrder = (info: ViewInfo) => !writeReason(info) && info.canReorder && info.ordering === "local" && !sortedBy(info).length;

export const STEP_LABELS = { top: "order.top", up: "order.up", down: "order.down", bottom: "order.bottom" } as const satisfies Record<OrderStep, MessageKey>;
export const STEP_SYMBOLS = { top: "arrow.up.to.line", up: "arrow.up", down: "arrow.down", bottom: "arrow.down.to.line" } as const satisfies Record<
  OrderStep,
  string
>;

/** The steps that lead somewhere for a row, from its place among those of its group. */
export function stepsFor(info: ViewInfo, row: Pick<ViewRow, "position" | "context">): OrderStep[] {
  const { position, context } = row;
  // A row that is only shown for its sub-items has their place.
  if (!position || context || !canOrder(info)) return [];
  const { index, count } = position;
  return ORDER_STEPS.filter((step) => (step === "top" || step === "up" ? index > 0 : index < count - 1));
}

/** Where a row was dropped among the cards of a column, or the rows of a group. */
export type Gap = {
  /** The rows there now, by their place; those that aren't loaded are missing. */
  rows: (index: number) => string | undefined;
  /** The gap: before the row at this place. */
  index: number;
};

/**
 * The place for a row dropped in a gap of the rows on screen, and which one it then is among them (`to`). `at`: its place
 * now, when it is one of them. None when it stays where it is. `missing`: the row it would go beside isn't loaded.
 */
export function placeInGap({ rows, index }: Gap, at: number | undefined, moves: boolean): { place?: RowPlace; to: number } | "missing" | undefined {
  const inside = at !== undefined && at >= 0;
  const to = inside && at < index ? index - 1 : index;
  if (!moves && inside && to === at) return;
  // The rows without the one that is moved. `placeAt` reads the one above the gap, or the first.
  const beside = Math.max(0, to - 1);
  const id = rows(inside && beside >= at ? beside + 1 : beside);
  if (id === undefined) return to > 0 ? "missing" : { to };
  const others: { id: string }[] = [];
  others[beside] = { id };
  return { place: placeAt(others, to), to };
}

/** What a view with sub-items or a table does: the row goes beside the one the finger is over, on the side it is nearer to. */
export function placeBeside(rowId: string, target: ViewRow, before: boolean): RowPlace | undefined {
  const beside = target.position?.placedAs ?? target.row.id;
  if (beside === rowId) return;
  return before ? { before: beside } : { after: beside };
}

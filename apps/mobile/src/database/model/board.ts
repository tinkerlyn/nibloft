import { canGroupBy, canMoveBetweenGroups, moveToGroup, type CellValue, type DatabaseProperty, type ViewConfig } from "../../reuse/database";

/**
 * The property a board splits its cards by: the chosen one, or else the first status, select, multi-select, person or
 * checkbox property. Adapted from `boardGroupProp` in apps/web/src/database/BoardView.tsx.
 */
export function boardGroupProperty(properties: readonly DatabaseProperty[], config: Pick<ViewConfig, "groupBy">): DatabaseProperty | undefined {
  const chosen = properties.find((p) => p.id === config.groupBy && canGroupBy(p.type));
  return (
    chosen ??
    properties.find((p) => p.type === "status") ??
    properties.find((p) => p.type === "select") ??
    properties.find((p) => ["multi_select", "person", "checkbox"].includes(p.type))
  );
}

/** The property that splits a board's cards into rows of columns (sub-groups). Never the columns' own property. */
export function boardSubGroupProperty(
  properties: readonly DatabaseProperty[],
  config: Pick<ViewConfig, "groupBy" | "subGroupBy">,
): DatabaseProperty | undefined {
  const group = boardGroupProperty(properties, config);
  return properties.find((p) => p.id === config.subGroupBy && p.id !== group?.id && canGroupBy(p.type));
}

/** The property that groups a view's rows: a board's columns, or the "Group by" property of the other views. */
export function viewGroupProperty(
  type: string | undefined,
  properties: readonly DatabaseProperty[],
  config: Pick<ViewConfig, "groupBy">,
): DatabaseProperty | undefined {
  if (type === "board") return boardGroupProperty(properties, config);
  return properties.find((p) => p.id === config.groupBy && canGroupBy(p.type));
}

const CELL = "\u0001board\u0001";

/** The window key of the cards that are in both a row of columns (`lane`) and a column. */
export function boardCellKey(lane: string, column: string) {
  return CELL + JSON.stringify([lane, column]);
}

export function isBoardCellKey(key: string) {
  return key.startsWith(CELL);
}

/** Whether cards can be dropped into this property's groups, as on the web. */
export const canMoveCards = (prop: DatabaseProperty | undefined): prop is DatabaseProperty => !!prop && canMoveBetweenGroups(prop.type);

/**
 * The cell writes that move a card from one column (and row of columns) to another: the same values the web's board
 * writes. Nothing when the card stays where it is.
 */
export function cardMoveWrites(
  card: { values: Record<string, CellValue | undefined> },
  column: { prop: DatabaseProperty; from: string; to: string },
  lane?: { prop: DatabaseProperty; from: string; to: string },
): { prop: DatabaseProperty; value: CellValue; previous: CellValue }[] {
  const writes: { prop: DatabaseProperty; value: CellValue; previous: CellValue }[] = [];
  if (!canMoveCards(column.prop)) return writes;
  for (const move of [column, lane]) {
    if (!move || move.from === move.to || !canMoveCards(move.prop)) continue;
    const previous = card.values[move.prop.id] ?? null;
    writes.push({ prop: move.prop, previous, value: moveToGroup(move.prop, previous, move.from, move.to) });
  }
  return writes;
}

import type { ViewGroup, ViewInfo } from "./types";
import {
  boardGroupProp,
  canGroupBy,
  isLinkChange,
  moveInputs,
  takesDroppedRows,
  writtenCell,
  type CellValue,
  type DatabaseProperty,
  type GroupAxis,
  type LinkChange,
  type ViewConfig,
} from "../../reuse/database";

/** The property a board splits its cards by, as on the web. */
export const boardGroupProperty = (properties: readonly DatabaseProperty[], config: Pick<ViewConfig, "groupBy">): DatabaseProperty | undefined =>
  boardGroupProp({ properties: properties as DatabaseProperty[] }, { config });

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

/** The rows of columns a board shows: those with cards, and the empty ones of a related database if its setting says so. */
export function boardLanes({ subGroups, relatedGroups }: Pick<ViewInfo, "subGroups" | "relatedGroups">): ViewGroup[] {
  const chosen = relatedGroups?.subGroupBy;
  const empty = !!chosen && chosen.chosen !== "used";
  return subGroups.filter(({ key, count }) => count > 0 || (empty && key !== ""));
}

/** Whether a board takes cards in the columns (or rows of columns) of this property, as on the web. */
export function takesCards(info: Pick<ViewInfo, "relatedGroups">, axis: GroupAxis, prop: DatabaseProperty | undefined): prop is DatabaseProperty {
  return canMoveCards(prop) && info.relatedGroups?.[axis]?.writable !== false;
}

/** Whether cards can be dropped into this property's groups, as on the web. */
export const canMoveCards = (prop: DatabaseProperty | undefined): prop is DatabaseProperty => !!prop && takesDroppedRows(prop.type);

export type CardWrite = { prop: DatabaseProperty; value: CellValue; previous: CellValue; links?: LinkChange };

/**
 * The cell writes that move a card from one column (and row of columns) to another: the same values the web's board
 * writes. Nothing when the card stays where it is. Every drag, menu and VoiceOver action that changes a group gets its
 * cells here. Of a relation, `links` is what is sent: the one link the card leaves and the one it gets, so that links the
 * board can't show stay, such as one to a sprint in the trash.
 */
export function cardMoveWrites(
  card: { values: Record<string, CellValue | undefined> },
  column: { prop: DatabaseProperty; from: string; to: string },
  lane?: { prop: DatabaseProperty; from: string; to: string },
  /** All columns of the database: which option of a category the card gets can depend on another one. */
  properties: readonly DatabaseProperty[] = [],
): CardWrite[] {
  if (column.from !== column.to && !canMoveCards(column.prop)) return [];
  const moves = [column, lane].flatMap((move) => (move && move.from !== move.to && canMoveCards(move.prop) ? [move] : []));
  const inputs = moveInputs(properties as DatabaseProperty[], card, moves);
  return moves.map(({ prop }) => {
    const previous = card.values[prop.id] ?? null;
    const input = inputs[prop.id]!;
    return { prop, previous, value: writtenCell(previous, input), ...(isLinkChange(input) && { links: input }) };
  });
}

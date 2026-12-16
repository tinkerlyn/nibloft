import type { SidebarModel, SidebarRow } from "./model";

type Order = { ids: string[]; bodyStart: number; footerStart: number; start: number; remove: number; reset: boolean };
export type SidebarUpdate = { rows: SidebarRow[]; order?: Order };

function sameRow(row: SidebarRow, other: SidebarRow) {
  return (
    row.kind === other.kind &&
    row.depth === other.depth &&
    row.title === other.title &&
    row.icon === other.icon &&
    row.symbol === other.symbol &&
    row.pageType === other.pageType &&
    row.expanded === other.expanded &&
    row.hasChildren === other.hasChildren &&
    row.untitled === other.untitled &&
    row.moveEarlier === other.moveEarlier &&
    row.moveLater === other.moveLater &&
    row.parentRow === other.parentRow &&
    row.note === other.note &&
    row.brandName === other.brandName &&
    row.brandIcon === other.brandIcon &&
    row.brandCredit === other.brandCredit &&
    row.drag === other.drag &&
    row.drop === other.drop &&
    row.nest === other.nest &&
    row.actions.length === other.actions.length &&
    row.actions.every(({ id, title, reason, destructive, group }, index) => {
      const previous = other.actions[index]!;
      return id === previous.id && title === previous.title && reason === previous.reason && destructive === previous.destructive && group === previous.group;
    })
  );
}

export function sidebarUpdate(previous: SidebarModel | undefined, model: SidebarModel): SidebarUpdate | undefined {
  if (previous === model) return;
  const before = new Map(previous?.rows.map((row) => [row.id, row]));
  const rows = model.rows.filter((row) => {
    const old = before.get(row.id);
    return !old || !sameRow(row, old);
  });
  const { bodyStart, footerStart } = model;
  const old = previous?.rows ?? [];
  let start = 0;
  while (start < old.length && old[start]?.id === model.rows[start]?.id) start++;
  let oldEnd = old.length;
  let newEnd = model.rows.length;
  while (oldEnd > start && newEnd > start && old[oldEnd - 1]?.id === model.rows[newEnd - 1]?.id) {
    oldEnd--;
    newEnd--;
  }
  const orderChanged = previous?.bodyStart !== bodyStart || previous.footerStart !== footerStart || start !== oldEnd || start !== newEnd;
  if (!rows.length && !orderChanged) return;
  const order = orderChanged
    ? { ids: model.rows.slice(start, newEnd).map(({ id }) => id), bodyStart, footerStart, start, remove: oldEnd - start, reset: !previous }
    : undefined;
  return { rows, order };
}

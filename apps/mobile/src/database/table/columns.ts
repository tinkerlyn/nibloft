import type { DatabaseProperty, ViewColumn } from "../../reuse/database";

export function tableColumns(properties: readonly DatabaseProperty[], saved: readonly ViewColumn[] = [], width: number, scale: number) {
  const remaining = new Map(properties.map((prop) => [prop.id, prop]));
  const ordered: { prop: DatabaseProperty; width?: number }[] = [];
  for (const column of saved) {
    const prop = remaining.get(column.propertyId);
    if (!prop) continue;
    remaining.delete(prop.id);
    if (!column.hidden || prop.type === "title") ordered.push({ prop, width: column.width });
  }
  for (const prop of remaining.values()) ordered.push({ prop });
  ordered.sort((a, b) => Number(b.prop.type === "title") - Number(a.prop.type === "title"));

  let x = 0;
  return ordered.map(({ prop, width: savedWidth }, index) => {
    const pinned = index === 0 && prop.type === "title";
    const natural = Math.max(savedWidth ?? (pinned ? 216 : 150), 90 * scale);
    const cellWidth = pinned ? Math.min(natural, Math.max(108, Math.floor(width * 0.53))) : natural;
    const column = { prop, x, width: cellWidth, index, pinned };
    x += cellWidth;
    return column;
  });
}

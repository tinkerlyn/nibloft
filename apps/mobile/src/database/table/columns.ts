import { hitTarget } from "../../design/tokens";
import { orderedColumns, type DatabaseProperty, type ViewColumn } from "../../reuse/database";

// A nested title still needs room for disclosure, open and More, plus the column hairline.
export const minimumTitleWidth = 3 * hitTarget.min + 1;

export function tableColumns(properties: readonly DatabaseProperty[], saved: readonly ViewColumn[] = [], width: number, scale: number) {
  const ordered = orderedColumns(properties, saved).filter(({ prop, col }) => !col.hidden || prop.type === "title");
  // Reserve more room for content at accessibility text sizes.
  const minimum = (scale >= 1.6 ? 90 : 60) * scale;
  let x = 0;
  return ordered.map(({ prop, col: { width: savedWidth } }, index) => {
    const pinned = index === 0 && prop.type === "title";
    const natural = Math.max(savedWidth ?? (pinned ? 216 : 150), minimum);
    const cellWidth = pinned ? Math.max(minimumTitleWidth, Math.min(natural, Math.floor(width * 0.53))) : natural;
    const column = { prop, x, width: cellWidth, index, pinned };
    x += cellWidth;
    return column;
  });
}

import { t } from "@nibloft/shared";
import {
  activityCellKey,
  activityLine,
  activityParts,
  activityValues,
  type ActivityCell,
  type ActivityEntry,
  type ActivityValue,
} from "@nibloft/shared/activity";

const value = (one: ActivityValue): string => {
  switch (one.type) {
    case "text":
      return one.text;
    case "number":
      return String(one.number);
    case "date":
      return [one.start, one.end].filter(Boolean).join("–");
    case "checkbox":
      return t(one.checked ? "itemActivity.checked" : "itemActivity.unchecked");
    case "option":
      return one.option.name;
    case "person":
      return one.name ?? t("itemActivity.deletedAccount");
    case "file":
      return one.name;
    case "row":
      return one.id === null ? t("itemActivity.deletedItem") : one.title;
  }
};

/** An entry as people read it, in English, with the lines below it. As the apps write it, without their looks. */
export function told(entry: ActivityEntry): string {
  const line = activityLine(entry);
  const sentence = (say: Parameters<typeof activityParts>[0], cell?: ActivityCell) =>
    activityParts(say)
      .map((part) => {
        if (typeof part === "string") return part;
        if (part.slot === "who") return line.who && ("person" in line.who ? line.who.person.name : t(line.who.text, { name: line.who.name ?? "" }));
        if (part.slot === "column") return cell!.name;
        const { values, more } = activityValues(cell!, part.slot);
        return [...values.map(value), ...(more ? [t("itemActivity.more", { count: more })] : [])].join(", ");
      })
      .join("");
  const first = [
    sentence((slots) => t(line.key, { ...slots, count: line.count ?? 0 }), line.cell),
    ...line.ways.map(({ text, name = "" }) => t(text, { name })),
  ];
  return [first.join(" · "), ...line.cells.map((cell) => `  ${sentence((slots) => t(activityCellKey(cell), slots), cell)}`)].join("\n");
}

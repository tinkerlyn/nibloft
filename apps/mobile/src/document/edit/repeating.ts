import type { Block } from "../../reuse/document";
import { dayString, nextTaskDay, parseTaskRepeat, storedDay } from "../../reuse/tasks";

/**
 * The day a to-do that is checked now unchecks by itself, worked out as in the web's editor (`uncheckDay` in
 * apps/web/src/editor/taskRepeat.ts): the next day of its rule after today, or after the first date in its own line if that
 * is later. Today is this device's day, as in the list of to-dos. Null when there is no such day; undefined for a to-do that
 * does not repeat.
 */
export function uncheckDay(item: Block, now = new Date()): string | null | undefined {
  const repeat = item.kind === "block" ? parseTaskRepeat(item.attrs.repeat) : null;
  if (!repeat || item.kind !== "block") return undefined;
  const today = dayString(now);
  const [line] = item.children;
  const inline = line?.kind === "text-block" ? line.inline : [];
  const days = inline.map((part) => (part.kind === "inline-atom" && part.name === "dateMention" ? storedDay(part.attrs.date) : null));
  const date = days.find((day) => day !== null);
  return nextTaskDay(repeat, date && date > today ? date : today);
}

import { readLinkCards, type LinkCardsBlock } from "../document/read/model";
import type { ProseMirrorNode } from "../reuse/discovery";
import {
  calendarDateProp,
  calendarSources,
  localDay,
  rowDays,
  shiftDate,
  type CalendarSource,
  type DatabaseProperty,
  type DatabaseRow,
  type DateValue,
} from "../reuse/database";
import type { TaskRow } from "../tasks/model";

/** One block of the Home page as the iPad shows it, in the page's order. */
export type HomeBlock =
  | LinkCardsBlock
  | { kind: "recentPages"; key: string }
  | { kind: "favoritesList"; key: string }
  | { kind: "tasksList"; key: string; limit: number }
  | { kind: "upcomingEvents"; key: string; sources: CalendarSource[]; days: number }
  | { kind: "databaseRows"; key: string; databaseId: string | null; viewId: string | null; limit: number }
  | { kind: "text"; key: string; style: TextStyle; text: string; depth: number; checked?: boolean; number?: number }
  | { kind: "divider"; key: string }
  | { kind: "other"; key: string; name: string; text: string };

export type TextStyle = "paragraph" | "heading1" | "heading2" | "heading3" | "quote" | "bullet" | "ordered" | "task" | "code";

/**
 * Widgets of a new home page. The server creates the same blocks (apps/server/src/home.ts `DEFAULT_HOME`); the iPad
 * shows them when the page's body hasn't been downloaded yet.
 */
export const DEFAULT_HOME_BLOCKS: readonly HomeBlock[] = [
  { kind: "recentPages", key: "default:0" },
  { kind: "tasksList", key: "default:1", limit: 5 },
  { kind: "upcomingEvents", key: "default:2", sources: [], days: 14 },
  { kind: "favoritesList", key: "default:3" },
];

const number = (value: unknown, fallback: number) => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const id = (value: unknown) => (typeof value === "string" && value ? value : null);
const json = (value: unknown) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return [];
  }
};

/** The plain text of a node: its text runs, with hard breaks as new lines. */
export function plainText(node: ProseMirrorNode): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  return (node.content ?? []).map(plainText).join("");
}

function textBlocks(node: ProseMirrorNode, key: string, depth: number, out: HomeBlock[]) {
  const content = node.content ?? [];
  switch (node.type) {
    case "paragraph": {
      const text = plainText(node);
      if (text.trim()) out.push({ kind: "text", key, style: "paragraph", text, depth });
      return;
    }
    case "heading": {
      const level = number(node.attrs?.level, 1);
      out.push({ kind: "text", key, style: level <= 1 ? "heading1" : level === 2 ? "heading2" : "heading3", text: plainText(node), depth });
      return;
    }
    case "codeBlock":
      out.push({ kind: "text", key, style: "code", text: plainText(node), depth });
      return;
    case "blockquote":
      content.forEach((child, index) => {
        const text = plainText(child);
        if (text.trim()) out.push({ kind: "text", key: `${key}.${index}`, style: "quote", text, depth });
      });
      return;
    case "horizontalRule":
      out.push({ kind: "divider", key });
      return;
    case "bulletList":
    case "orderedList":
    case "taskList": {
      const start = number(node.attrs?.start, 1);
      content.forEach((item, index) => {
        const [first, ...rest] = item.content ?? [];
        const style: TextStyle = node.type === "bulletList" ? "bullet" : node.type === "orderedList" ? "ordered" : "task";
        out.push({
          kind: "text",
          key: `${key}.${index}`,
          style,
          text: first ? plainText(first) : "",
          depth,
          ...(style === "task" && { checked: item.attrs?.checked === true || item.attrs?.checked === "true" }),
          ...(style === "ordered" && { number: start + index }),
        });
        rest.forEach((child, nested) => textBlocks(child, `${key}.${index}.${nested}`, depth + 1, out));
      });
      return;
    }
    default:
      out.push({ kind: "other", key, name: node.type, text: plainText(node).trim() });
  }
}

/** The Home page's blocks, in order; the default widgets when its body isn't on the device. */
export function homeBlocks(doc: ProseMirrorNode | undefined, issuer?: string): readonly HomeBlock[] {
  if (!doc) return DEFAULT_HOME_BLOCKS;
  const out: HomeBlock[] = [];
  (doc.content ?? []).forEach((node, index) => {
    const key = String(index);
    const attrs = node.attrs ?? {};
    switch (node.type) {
      case "linkCards":
        out.push(readLinkCards(attrs.cards, key, issuer));
        return;
      case "recentPages":
      case "favoritesList":
        out.push({ kind: node.type, key });
        return;
      case "tasksList":
        out.push({ kind: "tasksList", key, limit: number(attrs.limit, 5) });
        return;
      case "upcomingEvents":
        out.push({ kind: "upcomingEvents", key, sources: calendarSources(json(attrs.sources)), days: number(attrs.days, 14) });
        return;
      case "databaseRows":
        out.push({ kind: "databaseRows", key, databaseId: id(attrs.databaseId), viewId: id(attrs.viewId), limit: number(attrs.limit, 5) });
        return;
      default:
        textBlocks(node, key, 0, out);
    }
  });
  return out;
}

/** The Tasks widget: the first to-dos still to do, the dated ones first and soonest first (web `TasksListView`). */
export function homeTasks(rows: readonly TaskRow[], limit: number) {
  const open = rows.filter((row) => !row.value.checked);
  // A stable sort keeps the Tasks page's order among equal dates, as the web does.
  const sorted = [...open].sort(({ value: a }, { value: b }) => {
    if (!a.date || !b.date) return a.date ? -1 : b.date ? 1 : 0;
    return a.date.localeCompare(b.date);
  });
  return { shown: sorted.slice(0, limit), more: Math.max(0, sorted.length - limit) };
}

export type UpcomingEvent = { key: string; day: string; time: string | null; row: DatabaseRow; color: CalendarSource["color"]; database: string };
export type UpcomingSource = { source: CalendarSource; databaseId: string; title: string; properties: DatabaseProperty[]; rows: readonly DatabaseRow[] };

/** Dated rows of the widget's databases in the next days, soonest first, at most 30 (web `UpcomingEventsView`). */
export function upcomingEvents(sources: readonly UpcomingSource[], today: string, days: number, formatTime: (iso: string) => string): UpcomingEvent[] {
  const last = shiftDate(today, days);
  const list: UpcomingEvent[] = [];
  for (const { source, databaseId, title, properties, rows } of sources) {
    const prop = calendarDateProp(properties, source.propertyId);
    if (!prop) continue;
    for (const row of rows) {
      const day = rowDays(prop, row).find((candidate) => candidate >= today && candidate <= last);
      if (!day) continue;
      const value = row.values[prop.id] as DateValue | string | null | undefined;
      const start = typeof value === "string" ? value : (value?.start ?? "");
      const time = start.length > 10 && start.slice(0, 10) === day ? formatTime(start) : null;
      list.push({ key: `${databaseId}:${row.id}`, day, time, row, color: source.color, database: title });
    }
  }
  return list.sort((a, b) => a.day.localeCompare(b.day) || (a.time ?? "").localeCompare(b.time ?? "")).slice(0, 30);
}

export const today = (at = new Date()) => localDay(at);

/** "Good morning" to "Good evening", by the time of day (web `PagePage` greeting). */
export function greetingKey(hour: number) {
  return hour >= 5 && hour < 12 ? "home.morning" : hour >= 12 && hour < 18 ? "home.afternoon" : "home.evening";
}

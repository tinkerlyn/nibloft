import { isViewCommand, viewIntent } from "../database/view-config/command";
import { setMeaning, type PropertyConfig } from "../reuse/database";
import type { MobileCatalogEntry, MobileCommandTarget } from "../reuse/contracts";
import { sortedAssignees } from "../tasks/model";
import type { JournalCommand } from "./types";

export type FieldValue = MobileCommandTarget["fields"][string]["value"];
export type FieldValues = Record<string, FieldValue>;
export type EditComparison = Record<string, { intent: FieldValue; current?: FieldValue; base?: FieldValue }>;

export function equalValue(a: FieldValue | undefined, b: FieldValue | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => equalValue(value, b[i]));
  }
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => equalValue(a[key], b[key]));
}

const live = (value: FieldValue | undefined, gone: readonly string[]) =>
  value === null || Array.isArray(value) ? (value ?? []).filter((entry) => !gone.includes(entry as string)) : value;

/** Whether a cell is still as an edit saw it. Linked rows that went to the trash since stay linked, and change nothing. */
export function stillAsSeen(seen: FieldValue | undefined, { value, trashed }: MobileCommandTarget["fields"][string]): boolean {
  return equalValue(seen, value) || (!!trashed?.length && equalValue(live(seen, trashed), live(value, trashed)));
}

export function projectedFields(frames: MobileCatalogEntry[], id: string): FieldValues {
  const page = frames.find((entry) => entry.type === "page" && entry.id === id);
  if (page?.type !== "page") return {};
  return { title: page.title, location: { workspaceId: page.workspaceId, parentId: page.parentId, position: page.position } };
}

export function fieldValues(target?: Pick<MobileCommandTarget, "fields">): FieldValues {
  return Object.fromEntries(Object.entries(target?.fields ?? {}).map(([field, observation]) => [field, observation.value]));
}

export function editedValues(command: JournalCommand, base: FieldValues): FieldValues {
  if (isViewCommand(command)) return viewIntent(command);
  switch (command.type) {
    case "task.check":
      return { checked: command.payload.checked };
    case "task.setDueDate":
      return { dueDate: command.payload.date };
    case "task.setAssignees":
      return { assignees: sortedAssignees(command.payload) };
    case "comment.resolve":
      return { resolved: command.payload.resolved };
    case "comment.edit":
      return { body: command.payload.body };
    case "page.setIcon":
      return { icon: command.payload.icon };
    case "page.rename":
      return { title: command.payload.title };
    case "property.update": {
      const previous = base.property;
      const { id, name, config, type } = command.payload;
      const fields = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
      return { property: { ...fields, id, ...(name !== undefined && { name }), ...(type && { type }), ...(config && { config }) } as FieldValue };
    }
    case "presentation.update":
      return { presentation: command.payload.document as FieldValue };
    case "property.setMeaning": {
      const previous = base.property;
      if (!previous || typeof previous !== "object" || Array.isArray(previous)) return { property: { id: command.payload.id } };
      return { property: { ...previous, config: setMeaning((previous.config ?? {}) as PropertyConfig, command.payload) as FieldValue } };
    }
    case "property.delete":
      return { property: null };
    case "properties.setTaskColumns": {
      const { status, assignee, due } = command.payload;
      return { taskColumns: { status, assignee, due } };
    }
    case "properties.reorder":
      return { order: command.payload.propertyIds };
    case "row.setCells":
    case "rows.setCells":
      return Object.fromEntries(Object.entries(command.payload.values).map(([field, value]) => ["p:" + field, value as FieldValue]));
    case "page.move": {
      const { parentId, workspaceId, index } = command.payload;
      const previous = base.location;
      const workspace = workspaceId ?? (previous && typeof previous === "object" && !Array.isArray(previous) ? previous.workspaceId : undefined);
      return { location: { parentId, ...(typeof workspace === "string" && { workspaceId: workspace }), ...(index !== undefined && { index }) } };
    }
    default:
      return {};
  }
}

export function compareEdit(command: JournalCommand, base: FieldValues, current: FieldValues): EditComparison {
  return Object.fromEntries(
    Object.entries(editedValues(command, base)).map(([field, intent]) => [
      field,
      { intent, ...(Object.hasOwn(base, field) && { base: base[field] }), ...(Object.hasOwn(current, field) && { current: current[field] }) },
    ]),
  );
}

export function matchesIntent(comparison: EditComparison, frames: MobileCatalogEntry[]): boolean {
  const entries = Object.entries(comparison);
  return (
    entries.length > 0 &&
    entries.every(([field, { intent, current }]) => {
      if (field !== "location") return equalValue(intent, current);
      if (!intent || typeof intent !== "object" || Array.isArray(intent) || !current || typeof current !== "object" || Array.isArray(current)) return false;
      if (current.parentId !== intent.parentId || current.workspaceId !== intent.workspaceId) return false;
      if (typeof intent.index === "number" && current.position === intent.index) return true;
      // A space owner sees the complete live sibling list for catalog pages.
      const ownsSpace = frames.some((frame) => frame.type === "space" && frame.id === intent.workspaceId && frame.role === "owner");
      if (!ownsSpace) return false;
      const siblings = frames.filter(
        (frame) => frame.type === "page" && frame.kind !== "row" && frame.workspaceId === intent.workspaceId && frame.parentId === intent.parentId,
      );
      return siblings.length > 0 && Number(current.position) === Math.min(typeof intent.index === "number" ? intent.index : Infinity, siblings.length - 1);
    })
  );
}

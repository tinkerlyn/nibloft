import type { MobileDatabaseCommand } from "../../reuse/contracts";
import { viewFilterSchema, type DatabaseViewInfo, type ViewConfig } from "../../reuse/database";
import { equalValue, type FieldValue, type FieldValues } from "../../sync/editValues";

export const nativeViewTypes = ["table", "board", "list", "gallery", "calendar", "timeline"] as const;
export type NativeViewType = (typeof nativeViewTypes)[number];
export const isNativeView = (type: string): type is NativeViewType => nativeViewTypes.some((item) => item === type);

export type ViewCommand = Extract<MobileDatabaseCommand, { type: `view.${string}` }>;
export type ViewTarget = Extract<ViewCommand, { type: "view.delete" }>["payload"];
export type ViewScope = Pick<ViewTarget, "databaseId" | "owner">;
export type ViewPatch = Omit<Extract<ViewCommand, { type: "view.update" }>["payload"], keyof ViewScope | "id">;
export type ViewDraft = { [K in ViewCommand["type"]]: Omit<Extract<ViewCommand, { type: K }>, "id"> }[ViewCommand["type"]];
export type ViewRevisions = Record<string, Record<string, string>>;

export function isViewCommand<C extends { type: string }>(command: C): command is C & ViewCommand {
  return command.type === "view.create" || command.type === "view.update" || command.type === "view.delete";
}

export const viewScopeKey = ({ databaseId, owner }: ViewScope) => JSON.stringify([databaseId, null, owner?.pageId ?? null, owner?.blockId ?? null]);

export const viewCommandSql = "json_extract(command, '$.type') IN ('view.create', 'view.update', 'view.delete')";
/** A new order of the columns names their database as `id`. */
export const viewScopeSql = `json_array(coalesce(json_extract(command, '$.payload.databaseId'), json_extract(command, '$.payload.id')), NULL,
  json_extract(command, '$.payload.owner.pageId'), json_extract(command, '$.payload.owner.blockId'))`;

export function viewRevisionQuery({ id, databaseId, owner }: ViewTarget) {
  const query = new URLSearchParams({ kind: "view", id, databaseId });
  if (owner) {
    query.set("pageId", owner.pageId);
    query.set("blockId", owner.blockId);
  }
  return "/commands/revisions?" + query;
}

export function viewIntent(command: ViewCommand | ViewDraft): FieldValues {
  if (command.type === "view.delete") return { view: null };
  if (command.type !== "view.update") return {};
  const { name, type, position, config, unsetConfig } = command.payload;
  return {
    ...(name !== undefined && { name }),
    ...(type !== undefined && { type }),
    ...(position !== undefined && { position }),
    ...Object.fromEntries(Object.entries(config ?? {}).map(([key, value]) => ["config:" + key, { value } as FieldValue])),
    ...Object.fromEntries((unsetConfig ?? []).map((key) => ["config:" + key, null])),
  };
}

export function viewField(view: DatabaseViewInfo, field: string): FieldValue {
  const { name, type, position, config } = view;
  if (field === "view") return { name, type, position, config } as unknown as FieldValue;
  if (field === "name") return name;
  if (field === "type") return type;
  if (field === "position") return position;
  const setting = field.slice("config:".length);
  return Object.hasOwn(config, setting) ? ({ value: config[setting as keyof ViewConfig] } as FieldValue) : null;
}

/** Whether this app understands all of a saved condition. One it doesn't is kept as it is, and can only be taken out. */
export function knownFilter(filter: unknown): boolean {
  const parsed = viewFilterSchema.safeParse(filter);
  return parsed.success && equalValue(parsed.data as unknown as FieldValue, filter as FieldValue);
}

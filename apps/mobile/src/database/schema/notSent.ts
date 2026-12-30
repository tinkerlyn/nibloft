import { readButton } from "../../forms/admin/draft";
import { TASK_PARTS, type DatabaseProperty, type PropertyConfig, type TaskPart } from "../../reuse/database";
import { pageTitle, type Translate } from "../../sidebar/model";
import type { NotSent, PageFrame, PropertyCommand } from "../../sync/types";
import { offerNames } from "../offers";
import { canWriteProperties } from "./choices";
import { severalEntriesLines, typeLabel } from "./labels";
import { heldReason } from "../refusals";
import { cellsChanged, isPropertyConflict, refusedProperty, severalEntries } from "./definition";
import { optionName } from "./options";

type Column = Partial<Pick<DatabaseProperty, "name" | "type" | "config">>;

const asColumn = (value: unknown): Column | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value : undefined);

function formLines(form: NonNullable<PropertyConfig["button"]>["form"] | undefined) {
  return form ? [form.title, ...form.fields.map(({ label }) => label)].filter((line) => line?.trim()) : [];
}

/** What a person would look at to tell two versions of a column apart. */
function summary({ name, type, config }: Column, offers: NotSent["offers"], t: Translate) {
  const options = config?.options
    ?.map((option) => optionName(option, t) + (option.when && offers ? ` (${offerNames(option.when, offers.properties, offers, t)})` : ""))
    .join(", ");
  return (
    [
      name,
      type && typeLabel(type, t),
      options && `${t("property.options")}: ${options}`,
      config?.expression,
      config?.prefix && `${t("property.prefix")}: ${config.prefix}`,
      config?.single && t("property.oneEntry"),
      ...formLines(config?.button?.form),
    ]
      .filter(Boolean)
      .join("\n") || undefined
  );
}

type TaskListCommand = Extract<PropertyCommand, { type: "properties.setTaskColumns" }>;

/** A declaration of a task list: which column has which part, in the version that wasn't taken and in the present one. */
function describeTaskListFailure(record: NotSent, command: TaskListCommand, source: PageFrame | undefined, t: Translate) {
  const { reason, outcome, columnNames, values } = record;
  const { payload } = command;
  const properties = source && record.offers?.properties;
  const stops = payload.status === null;
  const lines = (columns: Partial<Record<TaskPart, unknown>>) =>
    TASK_PARTS.some((part) => columns[part])
      ? TASK_PARTS.map((part) => {
          const id = columns[part];
          const name =
            typeof id === "string"
              ? (properties?.find((property) => property.id === id)?.name ?? columnNames?.[id] ?? t("mobileDatabase.deletedProperty"))
              : t("taskList.none");
          return `${t(`taskList.${part}`)}: ${name}`;
        }).join("\n")
      : t("mobileTaskList.none");
  const now = source ? values.taskColumns?.current : undefined;
  const conflict = isPropertyConflict(reason);
  const editable = canWriteProperties(source);
  const deleted =
    reason === "target_deleted" || (conflict && !!properties && TASK_PARTS.some((part) => payload[part] && !properties.some(({ id }) => id === payload[part])));
  const why = () => {
    // Whose change it was no longer matters to someone who can't answer it.
    if (conflict && !editable) return source?.locked ? "error.pageLocked" : "mobileSidebar.noPermission";
    if (deleted) return "mobileTaskList.columnGone";
    return reason === "conflicted" ? "mobileTaskList.conflict" : heldReason(reason, source?.locked);
  };
  return {
    title: source ? pageTitle(source, t) : t("common.untitled"),
    label: t(stops ? "taskList.stop" : "taskList.use"),
    intent: stops ? undefined : lines(payload),
    current: now && typeof now === "object" && !Array.isArray(now) ? `${t("mobileTaskList.now")}\n${lines(now)}` : undefined,
    message: outcome?.outcome === "refused" && outcome.reason === "validation" ? outcome.message : t(why()),
    canRetry: reason === "clock_skew" || (conflict && !deleted && editable),
    copyLabel: "common.copy" as const,
    copyText: undefined,
  };
}

export function describePropertyFailure(record: NotSent, command: PropertyCommand, source: PageFrame | undefined, t: Translate) {
  if (command.type === "properties.setTaskColumns") return describeTaskListFailure(record, command, source, t);
  const { reason, outcome, propertyName } = record;
  const several = severalEntries(record);
  const current = source ? asColumn(refusedProperty(record)) : undefined;
  const payload = command.type === "property.create" || command.type === "property.update" ? command.payload : undefined;
  const config = payload?.config as PropertyConfig | undefined;
  const button = config?.button;
  const name = (button && current?.name) || (propertyName ?? payload?.name);
  const action = {
    "property.create": "table.addProperty",
    "property.update": undefined,
    "property.setMeaning": "property.oneEntry",
    "property.delete": "property.delete",
    "properties.reorder": "mobileProperty.reorder",
  } as const;
  const key = action[command.type];
  const conflict = command.type !== "property.create" && isPropertyConflict(reason);
  const deleted = conflict && command.type !== "properties.reorder" && refusedProperty(record) === null;
  const editable = canWriteProperties(source);
  const conflicted = conflict && !deleted && editable;
  const why = () => {
    if (deleted) return "mobileProperty.deleted";
    // Whose change it was no longer matters to someone who can't answer it.
    if (conflict && !editable) return source?.locked ? "error.pageLocked" : "mobileSidebar.noPermission";
    if (reason === "conflicted" && command.type !== "property.create") return cellsChanged(record) ? "mobileProperty.cellsChanged" : "mobileProperty.conflict";
    return heldReason(reason, source?.locked);
  };
  const message = outcome?.outcome === "refused" && outcome.reason === "validation" ? outcome.message : t(why());
  return {
    title: source ? pageTitle(source, t) : t(button ? "button.form" : "common.untitled"),
    label: [key && !button && t(key), name].filter(Boolean).join(": ") || t(button ? "button.form" : "row.properties"),
    intent: several
      ? severalEntriesLines(several, t).join("\n")
      : button
        ? formLines(button.form).join("\n") || undefined
        : payload && summary({ name: payload.name, type: payload.type, config }, record.offers, t),
    current: button
      ? formLines(current && readButton(current as DatabaseProperty)?.form).join("\n") || undefined
      : several
        ? undefined
        : current && summary(current, record.offers, t),
    message,
    canRetry: reason === "clock_skew" || conflicted || (!!several && editable),
    copyLabel: button ? ("mobileForm.copy" as const) : ("common.copy" as const),
    copyText: button ? JSON.stringify(button.form, null, 2) : config && JSON.stringify({ name: payload?.name, config }, null, 2),
  };
}

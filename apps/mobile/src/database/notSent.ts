import type { NotSent } from "../sync";
import type { Translate } from "../sidebar/model";
import { cellFormat, formatCell, type CellLabels } from "./cells/core/value";
import { valueSchema, type DatabaseProperty, type DateOrder, type Locale } from "../reuse/database";
import type { DatabaseModel } from "./model";

export type DatabaseFailure = NotSent & {
  propertyNames: Record<string, string>;
  properties?: Record<string, DatabaseProperty>;
  rowTitle?: string;
  labels?: CellLabels;
};
export type FailureFormat = { locale: Locale; dateOrder: DateOrder };

export function isRowFailure({ command }: NotSent) {
  return command.type === "row.create" || command.type === "row.setCells";
}

export function relatedRowDiscardMessage(failure: NotSent, t: Translate) {
  if (failure.relatedRowCreated) return t("mobileDatabase.discardCreatedRowLink");
}

export function describeDatabaseFailure(failure: NotSent | DatabaseFailure, fallbackTitle: string | undefined, t: Translate, presentation?: FailureFormat) {
  const { command, values, reason } = failure;
  if (command.type !== "row.create" && command.type !== "row.setCells") return;
  const names = "propertyNames" in failure ? failure.propertyNames : {};
  const authoredTitle = command.type === "row.create" ? command.payload.title : undefined;
  const title = ("rowTitle" in failure && failure.rowTitle) || fallbackTitle || authoredTitle || t("common.untitled");
  const properties = Object.keys(values)
    .filter((field) => field.startsWith("p:"))
    .map((field) => names[field] ?? t("mobileDatabase.deletedProperty"));
  const detail = "properties" in failure ? failure : undefined;
  const format = presentation && cellFormat(presentation.locale, presentation.dateOrder, detail?.labels ?? { people: {}, related: {}, rollupTargets: {} });
  const compare = (side: "intent" | "current") =>
    Object.entries(values)
      .flatMap(([field, entry]) => {
        const value = entry[side];
        if (value === undefined) return [];
        const prop = detail?.properties?.[field];
        const parsed = prop && format ? valueSchema(prop.type).safeParse(value) : undefined;
        let rendered: string;
        if (value === null || value === "") rendered = t("cell.empty");
        else if (parsed?.success && format && prop) rendered = formatCell(prop, parsed.data, format) || t("cell.empty");
        else rendered = typeof value === "object" ? JSON.stringify(value) : String(value);
        return [
          t(side === "intent" ? "mobileDatabase.attemptedValue" : "mobileDatabase.serverValue", {
            property: names[field] ?? t("mobileDatabase.deletedProperty"),
            value: rendered,
          }),
        ];
      })
      .join("\n") || undefined;
  return {
    title,
    intent: compare("intent"),
    current: compare("current"),
    label: command.type === "row.create" ? t("table.newRow") : [...new Set(properties)].join(", ") || t("row.properties"),
    message:
      reason === "locked"
        ? t("error.pageLocked")
        : reason === "conflict" || reason === "conflicted"
          ? t("mobileSidebar.syncConflicted")
          : reason === "dependency_failed"
            ? t("mobileView.dependencyFailed")
            : reason === "edit_base_requires_review"
              ? t("mobileSidebar.reviewEditBase")
              : t("mobileSidebar.editFailed"),
  };
}

export async function collectDatabaseFailures(model: DatabaseModel, items: readonly NotSent[]) {
  const ids = new Set(items.flatMap(({ command }) => (command.type === "row.create" || command.type === "row.setCells" ? [command.payload.databaseId] : [])));
  const result = new Map<string, DatabaseFailure>();
  for (const databaseId of ids) {
    const selection = { databaseId };
    const failures = await model.readWriteFailures(selection);
    if (!failures.length) continue;
    const view = model.openView(selection);
    try {
      const details = new Map<string, Awaited<ReturnType<typeof view.readRowWindow>>>();
      for (const failure of failures) {
        const { command } = failure;
        if (command.type !== "row.create" && command.type !== "row.setCells") continue;
        const id = command.payload.id;
        if (!details.has(id)) details.set(id, await view.readRowWindow(id));
        const found = details.get(id);
        result.set(command.id, {
          ...failure,
          rowTitle: found?.rows[0]?.row.title,
          labels: found && { people: found.people, related: found.related, rollupTargets: found.info.rollupTargets },
        });
      }
    } finally {
      view.close();
    }
  }
  return result;
}

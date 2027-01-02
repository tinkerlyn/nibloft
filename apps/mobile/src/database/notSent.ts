import { placeOnly } from "../sync/rowPlace";
import type { NotSent, SyncEngine } from "../sync";
import type { Translate } from "../sidebar/model";
import { cellFormat, formatCell, type CellLabels } from "./cells/core/value";
import { holdsOne, valueSchema, type DatabaseProperty, type DateOrder, type Locale } from "../reuse/database";
import { isLinkColumn } from "../reuse/links";
import { displayText } from "../connection/errors";
import type { DatabaseModel } from "./model";
import { isManyRowsCommand } from "./manyRows/command";
import type { MobileManyRowsCommand } from "../reuse/manyRows";
import { heldReason } from "./refusals";

export type DatabaseFailure = NotSent & {
  propertyNames: Record<string, string>;
  properties?: Record<string, DatabaseProperty>;
  rowTitle?: string;
  /** What the rows of a change of many are called, by their ids: those that are on this iPad. */
  rowTitles?: Record<string, string>;
  labels?: CellLabels;
};
export type FailureFormat = { locale: Locale; dateOrder: DateOrder };

export function isRowFailure({ command }: NotSent) {
  return command.type === "row.create" || command.type === "row.setCells" || isManyRowsCommand(command);
}

/** The failed prerequisite may have no receipt, so review the live cells before offering Replace. */
export async function reviewCellReplacement(engine: Pick<SyncEngine, "revisions" | "resubmitNotSent">, failure: NotSent) {
  const { command } = failure;
  if (command.type !== "row.setCells") throw new Error("This edit is not a cell change.");
  const { target } = await engine.revisions(command.payload.id);
  const values: NotSent["values"] = {};
  const expectedCells: Record<string, string> = {};
  for (const [field, draft] of Object.entries(failure.values)) {
    const current = target.fields[field];
    if (target.id !== command.payload.id || !current) throw new Error("The server no longer supplies the edited field.");
    values[field] = { ...draft, current: current.value };
    expectedCells[field] = current.revision;
  }
  return { values, replace: () => engine.resubmitNotSent(command.id, { overwrite: true, expectedCells }) };
}

export function relatedRowDiscardMessage(failure: NotSent, t: Translate) {
  if (failure.relatedRowCreated) return t("mobileDatabase.discardCreatedRowLink");
}

/**
 * Why the server refused a cell. Its refusal names the cell; the edit's property tells the reason: the column takes one
 * entry since, or someone in a person cell can no longer be chosen (disabled, removed, or the account deleted).
 */
function refusedCell({ reason, outcome, command, ...rest }: NotSent | DatabaseFailure, t: Translate) {
  if (reason !== "validation" || outcome?.outcome !== "refused") return;
  if (command.type !== "row.create" && command.type !== "row.setCells") return;
  const properties = "properties" in rest ? rest.properties : undefined;
  const cell = "cell" in outcome ? outcome.cell : undefined;
  const property = cell && properties?.["p:" + cell.propertyId];
  // A link that its kind doesn't allow, as a circle that somebody else's link closed first: the server says which rule.
  const written = property ? [property] : Object.keys(command.payload.values ?? {}).flatMap((id) => properties?.["p:" + id] ?? []);
  if (outcome.message && !(property && holdsOne(property)) && written.some(isLinkColumn)) return displayText(outcome.message, 500);
  if (!property) return;
  const value = command.payload.values?.[property.id];
  if (holdsOne(property) && Array.isArray(value) && value.length > 1) return t("error.oneEntry", { name: property.name });
  return property.type === "person" ? t("mobileDatabase.personUnavailable") : undefined;
}

/** Rows named with each reason; of the others, how many. */
const NAMED = 20;

/**
 * A change of many rows that not all of them have: the rows that were refused by their titles, for each reason, or why the
 * server didn't take it at all. A row that is gone, or that this person can't open any more, is only counted.
 */
export function describeManyRows(failure: NotSent | DatabaseFailure, command: MobileManyRowsCommand, databaseTitle: string | undefined, t: Translate, presentation?: FailureFormat) {
  const { reason, leftRows, outcome } = failure;
  const titles = "rowTitles" in failure ? failure.rowTitles : undefined;
  const { names, compare } = cellWords(failure, t, presentation);
  const said = outcome?.outcome === "applied" && "rows" in outcome ? outcome.rows?.refused : undefined;
  const refused = (leftRows?.refused ?? []).map(({ reason, ids }, at) => {
    const known = ids.flatMap((id) => (titles?.[id] === undefined ? [] : [titles[id].trim() || t("common.untitled")])).slice(0, NAMED);
    const others = ids.length - known.length;
    // The server's own words, as long as its answer is kept: it says which rule of the column a value breaks.
    const why = (said?.[at]?.reason === reason && displayText(said[at]!.message, 500)) || t(heldReason(reason));
    return [why, ...known, ...(others ? [known.length ? t("bulk.more", { count: others }) : t("mobileDatabase.manyRowsCount", { count: others })] : [])].join("\n");
  });
  const missing = leftRows?.missing.length ?? 0;
  const left = (leftRows?.refused.reduce((sum, { ids }) => sum + ids.length, 0) ?? 0) + missing;
  return {
    title: databaseTitle ?? t("common.untitled"),
    label: t("bulk.title", { column: names.join(", ") || t("mobileDatabase.deletedProperty"), count: command.payload.ids.length }),
    intent: compare("intent"),
    current: undefined,
    message: leftRows
      ? [t("bulk.refused", { count: left }), ...refused, ...(missing ? [`${t("bulk.notFound")}\n${t("mobileDatabase.manyRowsCount", { count: missing })}`] : [])].join("\n\n")
      : reason === "many_rows_unavailable"
        ? t("mobileDatabase.manyRowsOlderServer")
        : (reason === "validation" && outcome?.outcome === "refused" && displayText(outcome.message, 500)) || t(heldReason(reason)),
    canRetry: leftRows ? leftRows.refused.length > 0 : ["many_rows_unavailable", "clock_skew", "locked", "dependency_failed", "access_changed"].includes(reason),
    copyText: undefined,
  };
}

/** What an edit wrote into the cells, and what the server has in them, in words. */
function cellWords(failure: NotSent | DatabaseFailure, t: Translate, presentation?: FailureFormat) {
  const { values } = failure;
  const names = "propertyNames" in failure ? failure.propertyNames : {};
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
  return { names: [...new Set(properties)], compare };
}

export function describeDatabaseFailure(failure: NotSent | DatabaseFailure, fallbackTitle: string | undefined, t: Translate, presentation?: FailureFormat) {
  const { command, reason } = failure;
  if (command.type !== "row.create" && command.type !== "row.setCells") return;
  const pageType = command.type === "row.create" ? command.payload.pageType : undefined;
  const typeLabel = pageType === "notebook" || pageType === "whiteboard" || pageType === "document" ? t(`pageType.${pageType}`) : undefined;
  const authoredTitle = command.type === "row.create" ? command.payload.title : undefined;
  const title = ("rowTitle" in failure && failure.rowTitle) || fallbackTitle || authoredTitle || t("common.untitled");
  const { names: properties, compare } = cellWords(failure, t, presentation);
  return {
    title,
    canReplaceCell: command.type === "row.setCells" && ["conflicted", "edit_base_requires_review", "dependency_failed"].includes(reason),
    intent: compare("intent"),
    current: compare("current"),
    label:
      command.type === "row.create"
        ? [t("table.newRow"), typeLabel].filter(Boolean).join(" · ")
        : properties.join(", ") || t(placeOnly(command) ? "order.title" : "row.properties"),
    message:
      refusedCell(failure, t) ??
      (reason === "locked"
        ? t("error.pageLocked")
        : reason === "conflict" || reason === "conflicted"
          ? t("mobileSidebar.syncConflicted")
          : reason === "dependency_failed"
            ? t(command.type === "row.setCells" ? "mobileDatabase.cellDependencyFailed" : "mobileView.dependencyFailed")
            : reason === "edit_base_requires_review"
              ? t("mobileSidebar.reviewEditBase")
              : reason === "exact_cell_bases_unavailable"
                ? t("mobileDatabase.retryAfterUpdate")
                : t(command.type === "row.create" ? "mobileDatabase.createFailed" : heldReason(reason))),
  };
}

export async function collectDatabaseFailures(model: DatabaseModel, items: readonly NotSent[]) {
  const ids = new Set(items.flatMap(({ command }) => (command.type === "row.create" || command.type === "row.setCells" || isManyRowsCommand(command) ? [command.payload.databaseId] : [])));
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
        if (isManyRowsCommand(command)) {
          const refused = failure.leftRows?.refused.flatMap(({ ids }) => ids.slice(0, NAMED)) ?? [];
          const rows = refused.length ? await model.readLinkedRows(selection, refused) : new Map<string, { title: string }>();
          const directory = Object.values(command.payload.values).some(Array.isArray) ? await model.people.read(selection) : undefined;
          const people = directory && Object.fromEntries(directory.users.map(({ id, name }) => [id, name]));
          result.set(command.id, {
            ...failure,
            rowTitles: Object.fromEntries([...rows].map(([id, { title }]) => [id, title])),
            labels: people ? { people, related: {}, rollupTargets: {} } : undefined,
          });
          continue;
        }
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

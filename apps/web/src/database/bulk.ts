import { isOffered, orderedOptions, t, type DatabaseData, type DatabaseProperty, type DatabaseRow, type SelectOption } from "@nibloft/shared";
import { BULK_ROWS_MAX, isBulkColumn, type BulkEditAnswer, type BulkEditInput, type BulkResult } from "@nibloft/shared/bulk-edit";
import { api, ApiError } from "../lib/api";
import { randomId } from "../lib/browser";

/** One change of many rows: as it is sent, and how far it came. The same again goes on where it stopped (docs/TRACKER_CONTRACTS.md, "Changing many rows"). */
export interface BulkChange {
  databaseId: string;
  operation: string;
  /** As they were when it began: they can leave the view by it. */
  rows: Pick<DatabaseRow, "id" | "title">[];
  values: BulkEditInput["values"];
  results: BulkResult[];
}

export const newBulkChange = (databaseId: string, rows: DatabaseRow[], values: BulkEditInput["values"]): BulkChange => ({
  databaseId,
  operation: randomId(),
  rows: rows.map(({ id, title }) => ({ id, title })),
  values,
  results: [],
});

/** Sends what is left, request by request. Throws where it stops; `change.results` then has what is known. */
export async function sendBulkChange(change: BulkChange, onProgress: (done: number) => void): Promise<void> {
  const { databaseId, operation, values, rows, results } = change;
  while (results.length < rows.length) {
    const ids = rows.slice(results.length, results.length + BULK_ROWS_MAX).map(({ id }) => id);
    const answer = await api<BulkEditAnswer>(`/databases/${databaseId}/rows/bulk`, { method: "POST", body: { operation, ids, values } });
    results.push(...answer.rows);
    onProgress(results.length);
  }
}

/** Whether trying again can help: the connection or the server failed, or asked to wait. Anything else was refused, as a whole. */
export const mayTryAgain = (error: unknown) => error instanceof ApiError && (error.status === 0 || error.status === 429 || error.status >= 500);

/** What to say of it: how many changed, how many were so already, and the others by why not. */
export function resultOf({ rows, results }: BulkChange) {
  const titles = new Map(rows.map(({ id, title }) => [id, title]));
  const refused = new Map<string, BulkChange["rows"]>();
  const count = { changed: 0, unchanged: 0 };
  for (const one of results) {
    if (one.result === "changed" || one.result === "unchanged") {
      count[one.result]++;
      continue;
    }
    const why = one.result === "refused" ? one.message : t("bulk.notFound");
    refused.set(why, [...(refused.get(why) ?? []), { id: one.id, title: titles.get(one.id) ?? "" }]);
  }
  return { ...count, refused: [...refused].map(([why, which]) => ({ why, rows: which })) };
}

/** The columns that can be changed in many rows, the status and the person responsible first: those have a button of their own. */
export function bulkColumns({ properties, limits }: Pick<DatabaseData, "properties" | "limits">) {
  const columns = properties.filter((prop) => isBulkColumn(prop) && !limits?.fixed?.includes(prop.id));
  const first = (type: DatabaseProperty["type"], meaning: "task.status" | "task.assignee") =>
    columns.find((prop) => prop.type === type && prop.config.meaning?.includes(meaning)) ?? columns.find((prop) => prop.type === type);
  const own = [first("status", "task.status"), first("person", "task.assignee")].filter((prop) => prop !== undefined);
  return { own, others: columns.filter((prop) => !own.includes(prop)) };
}

export interface BulkOption extends SelectOption {
  /** What is sent: its name where several have it, as each row then gets the one offered there. */
  value: string;
  /** Rows that no option of this name is offered in. */
  without: number;
}

/** The options offered in any of these rows, those of one name as one. */
export function bulkOptions(prop: DatabaseProperty, properties: DatabaseProperty[], rows: Pick<DatabaseRow, "values">[]): BulkOption[] {
  const named = new Map<string, SelectOption[]>();
  for (const option of orderedOptions(prop)) {
    const name = option.name.toLowerCase();
    named.set(name, [...(named.get(name) ?? []), option]);
  }
  return [...named.values()].flatMap((same) => {
    const without = same.some(({ when }) => !when) ? 0 : rows.filter(({ values }) => !same.some((option) => isOffered(option, { properties, values }))).length;
    const shown = same.find((option) => rows.some(({ values }) => isOffered(option, { properties, values }))) ?? same[0]!;
    return without < rows.length ? [{ ...shown, value: same.length > 1 ? shown.name : shown.id, without }] : [];
  });
}

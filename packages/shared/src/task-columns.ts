import { z } from "zod";
import type { DatabaseProperty } from "./databases.js";
import type { MessageKey } from "./i18n/index.js";
import { COLUMN_MEANINGS, featuresUsing, rolesOf } from "./property-meanings.js";

/**
 * A database used as a task list: which of its columns is the status, who is responsible and when a row is due, whatever
 * they are called. See docs/TRACKER_CONTRACTS.md, "Task databases".
 */

export const TASK_PARTS = ["status", "assignee", "due"] as const;
export type TaskPart = (typeof TASK_PARTS)[number];

type Column = Pick<DatabaseProperty, "type" | "config">;

export interface TaskColumns<P extends Column = DatabaseProperty> {
  status: P;
  /** Absent: the list says nobody is responsible, or has no due dates. */
  assignee?: P;
  due?: P;
}

/**
 * The columns of a task list, checked now; nothing when the database isn't one. The status decides: without it there is no
 * task list, whatever else is declared. Everything that treats rows as tasks asks this. It says nothing about who may read
 * them, nor which options count as done: that is their category.
 */
export function taskColumns<P extends Column>({ properties }: { properties: readonly P[] }): TaskColumns<P> | undefined {
  const { status, assignee, due } = declaredTaskColumns({ properties });
  return status && { status, ...(assignee && { assignee }), ...(due && { due }) };
}

/** What is declared, also when the status is gone and the rest pauses: for the dialog that repairs it. */
export function declaredTaskColumns<P extends Column>({ properties }: { properties: readonly P[] }): Partial<Record<TaskPart, P>> {
  // No task column is a relation: the spaces of databases, which `rolesOf` asks for, say nothing about them.
  const { columns } = rolesOf({ workspaceId: "", properties }, () => undefined);
  return { status: columns["task.status"], assignee: columns["task.assignee"], due: columns["task.due"] };
}

/** The same by their ids, as a change of them names them. */
export function declaredTaskColumnIds(database: { properties: readonly DatabaseProperty[] }): z.infer<typeof taskColumnIds> {
  const { status, assignee, due } = declaredTaskColumns(database);
  return { status: status?.id ?? null, assignee: assignee?.id ?? null, due: due?.id ?? null };
}

/** The columns that can have a part. */
export const columnsForPart = <P extends Column>(properties: readonly P[], part: TaskPart): P[] =>
  properties.filter(({ type }) => (COLUMN_MEANINGS[`task.${part}`].types as readonly string[]).includes(type));

/**
 * In all languages of the app, without accents: the clear names first, wherever they stand in the name, then those that say it
 * only as the whole name ("Person", not "Contact person"; "Date", not "Start date"). Who assigned it is somebody else.
 */
const NAMES: Record<TaskPart, RegExp[]> = {
  status: [/\b(status|statut|estado|stato)\b/, /\b(state|etat|zustand|progress|fortschritt)\b/],
  assignee: [
    /\b((assign|assegnat|asignad|zugewiesen|zugeteilt|attribue)\w*(?! (by|par|por|da|von)\b)|responsab\w*|responsible|zustandig\w*|verantwortlich\w*|in charge|en charge|incaricat\w*|encargad\w*|bearbeiter\w*)(?!\w)/,
    /^(owner|person|personne|persona|people|who|wer|qui|quien|chi)$/,
  ],
  due: [/\b(due|deadline|echeance|fallig\w*|frist|vence|vencimiento|fecha limite|scadenza|abgabe\w*|date limite)\b/, /^(date|datum|fecha|data)$/],
};
const plain = (name: string) => name.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();

/**
 * The columns that look like the parts of a task list, by type and name. A person or date column whose name says something
 * else ("Contact", "Bought on") isn't suggested: people would be told of rows that aren't theirs.
 */
export function suggestTaskColumns<P extends Pick<DatabaseProperty, "type" | "config" | "name">>(properties: readonly P[]): Partial<Record<TaskPart, P>> {
  const suggest = (part: TaskPart) => {
    const fitting = columnsForPart(properties, part);
    for (const names of NAMES[part]) {
      const found = fitting.find(({ name }) => names.test(plain(name)));
      if (found) return found;
    }
    return part === "status" ? fitting[0] : undefined;
  };
  return { status: suggest("status"), assignee: suggest("assignee"), due: suggest("due") };
}

const column = z.string().min(1).max(64).nullable();
/** Which column each part has, null for none. */
export const taskColumnIds = z.strictObject({ status: column, assignee: column, due: column });
/** Body of `PUT /api/databases/:id/task-columns`: all three at once, null for none. Without a status it is no task list, so all are null. */
export const setTaskColumnsInput = taskColumnIds.refine(({ status, assignee, due }) => status !== null || (assignee === null && due === null));
export type SetTaskColumns = z.infer<typeof setTaskColumnsInput>;

/**
 * What Nibloft uses a column for, and what ends: said before its type changes or it is deleted, everywhere in the same words.
 * `inTracker`: what ends in its tracker, where that is known (`endsInTracker`); none for a column that is in no tracker.
 */
export function usesOfColumn(
  column: Pick<DatabaseProperty, "config">,
  t: (key: MessageKey, params?: Record<string, string>) => string,
  inTracker?: readonly string[],
): string[] {
  const parts = TASK_PARTS.filter((part) => column.config.meaning?.includes(`task.${part}`));
  const features = featuresUsing(column).flatMap((feature) =>
    feature === "task" || (feature === "tracker" && inTracker) ? [] : [t(`property.usedBy.${feature}`)],
  );
  return [
    ...parts.map((part) => t(`taskList.ends.${part}`)),
    ...(features.length ? [t("property.usedBy", { features: features.join(", ") })] : []),
    ...(inTracker ?? []),
  ];
}

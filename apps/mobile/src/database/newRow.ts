import type { DatabaseRow } from "../reuse/database";
import { inProject, placed, projectOf } from "../reuse/rowRights";
import type { RowCreate, ViewInfo } from "./model";
import { making } from "./model/rights";

export type NewRowDraft = Pick<RowCreate, "values" | "links" | "pageType">;
/** Asks in which of the projects a new row goes. Undefined: in none after all. */
export type AskProject = (column: string, projects: NonNullable<ViewInfo["projects"]>) => Promise<string | undefined>;

/**
 * A new row with its project, for somebody who may make rows in some projects of a database only: the one that the view or the group
 * names, or the only one there is. "ask": nothing names one, and there are several. Null: it would go where they may make none.
 * `near`: the row it is made below, whose project counts where nothing else names one. As in `NewRowControl` and `rowBelow` of the web.
 */
export function placeNewRow<T extends NewRowDraft>(info: Pick<ViewInfo, "schema" | "projects">, draft: T, near?: Pick<DatabaseRow, "values">): T | "ask" | null {
  const related = Object.fromEntries((info.projects ?? []).map(({ id, title }) => [id, { title }]));
  const rights = making(info.schema);
  const next = placed({ ...rights, related }, draft as never) as T | "ask" | null;
  if (next !== "ask" || !near) return next;
  const project = projectOf(rights, near);
  return project === null ? null : (inProject(rights.accessPropertyId!, project, draft as never) as T);
}

/** The same, once the person has said which project where nothing else does. */
export async function withProject<T extends NewRowDraft>(info: ViewInfo, draft: T, ask?: AskProject, near?: Pick<DatabaseRow, "values">): Promise<T | undefined> {
  const next = placeNewRow(info, draft, near);
  if (next !== "ask") return next ?? undefined;
  const { accessPropertyId } = making(info.schema);
  const column = info.schema.properties.find(({ id }) => id === accessPropertyId);
  const project = column && (await ask?.(column.name, info.projects ?? []));
  return project ? (inProject(column.id, project, draft as never) as T) : undefined;
}

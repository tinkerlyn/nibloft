import { visibleCommand } from "../../policy/pending";
import type { MobileCommandTarget } from "../../reuse/contracts";
import type { DatabaseViewInfo } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { equalValue } from "../../sync/editValues";
import { decodeOutbox, type Entry } from "../../sync/outbox";
import { receiptFields } from "../../sync/view";
import type { ProjectionState } from "../model/replica";
import type { DatabaseSchema, DatabaseSelection } from "../model/types";
import { isViewCommand, viewCommandSql, viewField, viewScopeSql } from "./command";

export function canProjectViewEdits(selection: DatabaseSelection, schema: DatabaseSchema) {
  return !selection.rowId && (selection.owner ? schema.linked?.canEditViews === true : schema.role === "full" || schema.role === "editor");
}

export function canConfigureViews(selection: DatabaseSelection, schema: DatabaseSchema, sourceLocked?: boolean, hostLocked?: boolean) {
  return canProjectViewEdits(selection, schema) && (selection.owner ? !hostLocked : !schema.database?.locked && !sourceLocked);
}

export function* viewLocks(tx: ReadTransaction, selection: DatabaseSelection): Task<{ sourceLocked: boolean; hostLocked: boolean }> {
  const keys = [selection.databaseId, selection.owner?.pageId];
  const frames = yield* tx.all<{ id: string; locked: number }>("SELECT frame->>'id' AS id, frame->>'locked' AS locked FROM sync_frames WHERE key IN (?, ?)", [
    `page:${keys[0]}`,
    keys[1] ? `page:${keys[1]}` : null,
  ]);
  return {
    sourceLocked: frames.some(({ id, locked }) => id === keys[0] && !!locked),
    hostLocked: frames.some(({ id, locked }) => id === keys[1] && !!locked),
  };
}

export function* viewEntries(tx: ReadTransaction, state: ProjectionState): Task<Entry[]> {
  return decodeOutbox(
    yield* tx.all<Parameters<typeof decodeOutbox>[0][number]>(
      `SELECT * FROM sync_outbox WHERE ${visibleCommand} AND ${viewCommandSql} AND ${viewScopeSql} = ? AND generation = ?
     AND (state IN ('queued', 'sent') OR (state = 'applied' AND session = ?))
     AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?) ORDER BY sequence`,
      [state.key, state.generation, state.session, state.key],
    ),
  );
}

export function* storedViews(tx: ReadTransaction, key: string): Task<DatabaseViewInfo[]> {
  const rows = yield* tx.all<{ view: string }>("SELECT body->'view' AS view FROM database_frames WHERE selection = ? AND kind = 'view'", [key]);
  return rows.map(({ view }) => JSON.parse(view) as DatabaseViewInfo);
}

export function projectViews(saved: readonly DatabaseViewInfo[], entries: readonly Entry[], inherited: boolean): DatabaseViewInfo[] {
  const views = new Map(saved.map((view) => [view.id, view]));
  let hideInherited = inherited;
  for (const entry of entries) {
    const { command } = entry;
    if (!isViewCommand(command)) continue;
    const { id } = command.payload;
    if (command.type === "view.create") {
      const current = entry.state === "applied" ? receiptFields(entry)?.view : undefined;
      const local = entry.effect.view?.created;
      if (hideInherited) {
        views.clear();
        hideInherited = false;
      }
      if (!views.has(id) && local) {
        views.set(id, current && typeof current === "object" && !Array.isArray(current) ? { ...local, ...current } : local);
      }
    } else if (command.type === "view.delete") {
      views.delete(id);
    } else {
      const view = views.get(id);
      if (!view) continue;
      const { name, type, position, config, unsetConfig } = command.payload;
      const next = { ...view.config, ...config };
      for (const field of unsetConfig ?? []) delete next[field];
      views.set(id, { id, name: name ?? view.name, type: type ?? view.type, position: position ?? view.position, config: next });
    }
  }
  return [...views.values()].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function capturedViewRevisions(view: DatabaseViewInfo, fields: MobileCommandTarget["fields"]) {
  if (!fields.view || !equalValue(viewField(view, "view"), fields.view.value)) return;
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([field, observation]) => equalValue(viewField(view, field), observation.value))
      .map(([field, observation]) => [field, observation.revision]),
  );
}

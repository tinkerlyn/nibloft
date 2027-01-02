import { t, type DatabaseData, type DatabaseRow } from "@nibloft/shared";
import type { useDatabaseActions } from "./hooks";
import { cantRestore } from "./rowRights";

type Actions = ReturnType<typeof useDatabaseActions>;

/** Rows to the trash, asked first for several or where they couldn't bring them back. False: not now. */
export function trashRows(data: DatabaseData, rows: DatabaseRow[], actions: Actions): boolean {
  const gone = cantRestore(data, rows);
  if ((gone || rows.length > 1) && !confirm(t(gone ? "table.confirmTrashForGood" : "table.confirmTrash", { count: rows.length }))) return false;
  actions.deleteRows.mutate(rows.map((row) => row.id));
  return true;
}

/** Copies rows, each right after its own, as long as their content may be seen. */
export async function duplicateRows(rows: DatabaseRow[], actions: Actions, allowed: () => boolean): Promise<void> {
  for (const row of rows) {
    if (!allowed()) return;
    await actions.duplicateRow.mutateAsync(row.id);
  }
}

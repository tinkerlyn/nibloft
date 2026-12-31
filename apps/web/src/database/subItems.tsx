import { useCallback, useState } from "react";
import { subItemProps, subItemsOf, type DatabaseData, type DatabaseRow } from "@nibloft/shared";
import type { useDatabaseActions } from "./hooks";
import { projectOf } from "./rowRights";

type Actions = ReturnType<typeof useDatabaseActions>;

const FOLD_KEY = "nibloft-folded-";

/** Rows whose sub-items are folded away in tables, remembered per browser and database. */
export function useFoldedRows(databaseId: string): [ReadonlySet<string>, (rowId: string) => void] {
  const [folded, setFolded] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(FOLD_KEY + databaseId) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const toggle = useCallback(
    (rowId: string) =>
      setFolded((s) => {
        const next = new Set(s);
        if (next.has(rowId)) next.delete(rowId);
        else next.add(rowId);
        try {
          localStorage.setItem(FOLD_KEY + databaseId, JSON.stringify([...next].slice(-500)));
        } catch {
          // Private browsing: folds are kept until the page is left.
        }
        return next;
      }),
    [databaseId],
  );
  return [folded, toggle];
}

/** Adds a sub-item to a row, placed after its last sub-item in the database's order. `added` is told its id as soon as it is there. */
export async function addSubItem(data: DatabaseData, actions: Actions, parent: DatabaseRow, added?: (rowId: string) => void) {
  const sub = subItemProps(data.properties);
  if (!sub) return;
  const { items } = subItemsOf(data.properties, data.rows, parent);
  // Somebody who can add rows in some projects only adds it to that of the parent.
  const project = data.createIn && projectOf(data, parent);
  const values = { [sub.parent.id]: [parent.id], ...(project && { [data.accessPropertyId!]: [project] }) };
  const { row } = await actions.insertRow.mutateAsync({ values, after: items[items.length - 1]?.id ?? parent.id });
  added?.(row.id);
  await actions.refresh();
}

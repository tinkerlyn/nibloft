import { useEffect, useState } from "react";
import { queryOptions } from "@tanstack/react-query";
import { filterText, searchableRow, searchRows, type DatabaseData, type FoundRow } from "@nibloft/shared";
import { linkedRowOf, type LinkedRow } from "@nibloft/shared/link-kinds";
import { api, ApiError } from "../lib/api";

/** The relation cell that rows are looked for. It isn't offered the rows it has, nor a kind of link its own row. */
export interface SearchedCell {
  rowId: string;
  propertyId: string;
}

/** The rows of a database that is kept in this browser, while the server can't be reached. */
async function rowsKeptHere(databaseId: string, q: string, cell?: SearchedCell): Promise<{ rows: LinkedRow[]; more: boolean }> {
  const { database } = await api<{ database: DatabaseData }>(`/databases/${databaseId}`);
  const rows = database.rows.filter(({ id }) => id !== cell?.rowId).map((row) => linkedRowOf(database.properties, row));
  const { rows: found, more } = searchRows(rows.map(searchableRow), filterText(q));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return { rows: found.map(({ id }) => byId.get(id)!), more };
}

const search = <T extends FoundRow>(databaseId: string, q: string, cell?: SearchedCell) =>
  queryOptions({
    queryKey: ["row-search", databaseId, q, ...(cell ? [cell.rowId, cell.propertyId] : [])] as const,
    queryFn: async ({ signal }) => {
      const query = new URLSearchParams({ q, ...(cell && { row: cell.rowId, column: cell.propertyId }) });
      try {
        return await api<{ rows: T[]; more: boolean }>(`/databases/${databaseId}/rows/search?${query}`, { signal });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status) throw error;
        return (await rowsKeptHere(databaseId, q, cell)) as unknown as { rows: T[]; more: boolean };
      }
    },
    staleTime: 0,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

/**
 * Rows of a database by their title or key, some at a time: it can be large. The one search for all places where a row is
 * chosen. Asked again each time it is opened.
 */
export const foundRows = (databaseId: string, q: string) => search<FoundRow>(databaseId, q);
/** The same for a relation cell, each row as links show it. */
export const rowsToLink = (databaseId: string, q: string, cell: SearchedCell) => search<LinkedRow>(databaseId, q, cell);

/** A text once nobody has typed for a moment. */
export function useSettled(text: string) {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), 200);
    return () => clearTimeout(timer);
  }, [text]);
  return settled;
}

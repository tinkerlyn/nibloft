import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { PresentationState } from "@nibloft/shared/presentation";
import { api } from "../lib/api";

/** Shared by all rows of a database, whose pages it arranges. lib/live.ts reads it again when it changes. */
export const presentationKey = (databaseId: string) => ["presentation", databaseId] as const;

/** Keeps what came with the database, unless a newer one was read meanwhile. */
export function keepPresentation(qc: QueryClient, databaseId: string, answer: PresentationState) {
  const kept = qc.getQueryData<PresentationState>(presentationKey(databaseId));
  if ((answer.version ?? 0) >= (kept?.version ?? 0)) qc.setQueryData(presentationKey(databaseId), answer);
}

/** `rowId`: the row being opened, for somebody who may read that row and not its database. */
export const presentationQuery = (databaseId: string, rowId: string) =>
  queryOptions({
    queryKey: presentationKey(databaseId),
    queryFn: () => api<PresentationState>(`/databases/${databaseId}/presentation?${new URLSearchParams({ row: rowId })}`),
    // Changes are announced: the next row opened doesn't ask again.
    staleTime: 60_000,
  });

import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import type { PresentationDocument, PresentationState } from "@nibloft/shared/presentation";
import { api, ApiError } from "../lib/api";

/**
 * How the pages of a database's rows are arranged, in the cache. Whoever reads the whole database has one document, shared by all
 * its rows. Somebody who may read some rows only gets a part of it that depends on the row (`version: null`), kept by row
 * and never shown on another. lib/live.ts reads both again by the key they begin with.
 */
export const presentationKey = (databaseId: string) => ["presentation", databaseId] as const;
const partKey = (databaseId: string, rowId: string) => ["presentation", databaseId, rowId] as const;

const path = (databaseId: string, rowId?: string) => `/databases/${databaseId}/presentation${rowId ? `?${new URLSearchParams({ row: rowId })}` : ""}`;
const kept = {
  // Changes are announced: the next row opened doesn't ask again.
  staleTime: 60_000,
  // As long as the database (`databaseQuery`), which isn't read again for it.
  gcTime: 30 * 60_000,
};

/** Keeps what came with the database, unless a newer one was read meanwhile. */
export function keepPresentation(qc: QueryClient, databaseId: string, answer: PresentationState) {
  const known = qc.getQueryData<PresentationState>(presentationKey(databaseId));
  qc.setQueryDefaults(["presentation"], kept);
  if ((answer.version ?? 0) >= (known?.version ?? 0)) qc.setQueryData(presentationKey(databaseId), answer);
}

/**
 * Keeps what came with the page of a row, where nothing is known yet or the document is newer. What is known already is
 * read again by its own requests: this answer may be older than the event that asked for one.
 */
export function keepWithPage(qc: QueryClient, databaseId: string, rowId: string, answer: PresentationState) {
  const key = answer.version === null ? partKey(databaseId, rowId) : presentationKey(databaseId);
  const known = qc.getQueryData<PresentationState>(key);
  if (known && (answer.version ?? 0) <= (known.version ?? 0)) return;
  if (answer.version !== null) return keepPresentation(qc, databaseId, answer);
  qc.setQueryDefaults(["presentation"], kept);
  qc.setQueryData(key, answer);
}

/** The whole document. Null once the person no longer reads the whole database: nothing of it stays. Asked for only again, not first. */
export const wholePresentation = (databaseId: string) =>
  queryOptions({
    ...kept,
    queryKey: presentationKey(databaseId),
    queryFn: async (): Promise<PresentationState | null> => {
      try {
        return await api<PresentationState>(path(databaseId));
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
        throw error;
      }
    },
    enabled: ({ state }) => !!state.data,
  });

/** What is there for the row being opened, until the whole is known. Null: the answer was the whole, which is kept as such. */
export const presentationQuery = (databaseId: string, rowId: string) =>
  queryOptions({
    ...kept,
    queryKey: partKey(databaseId, rowId),
    queryFn: async ({ client }): Promise<PresentationState | null> => {
      const answer = await api<PresentationState>(path(databaseId, rowId)).catch(async (error: unknown) => {
        if (!(error instanceof ApiError) || error.status) throw error;
        // Without a connection, and never asked for: the database kept in this browser has it beside it.
        const { presentation } = await api<{ presentation?: PresentationState }>(`/databases/${databaseId}`);
        if (!presentation) throw error;
        return presentation;
      });
      if (answer.version === null) return answer;
      keepPresentation(client, databaseId, answer);
      return null;
    },
  });

/** Null: the standard page. Undefined while it isn't known, which is as long as the row takes. `databaseId` null: not a row. */
export function usePresentation(databaseId: string | null, rowId: string): PresentationDocument | null | undefined {
  const whole = useQuery(wholePresentation(databaseId ?? "")).data;
  const part = useQuery({ ...presentationQuery(databaseId ?? "", rowId), enabled: !!databaseId && !whole });
  const state = whole ?? part.data;
  if (state) return state.document;
  // Without an answer the page is there as it always was, not missing, also while it is asked for again.
  return part.failureReason || part.errorUpdateCount ? null : undefined;
}

/** What is known of a row whose cells were read again: which layout somebody with a part is sent depends on them. */
export function rereadPart(qc: QueryClient, databaseId: string, rowId: string, before: object | undefined, now: object) {
  if (before && isPart(qc, databaseId, rowId) && JSON.stringify(before) !== JSON.stringify(now))
    void qc.invalidateQueries({ queryKey: partKey(databaseId, rowId) });
}

/** Whether what is open of this database is a part, whose columns and arrangement depend on the cells of the row. */
export const isPart = (qc: QueryClient, databaseId: string, rowId?: string) =>
  !qc.getQueryData(presentationKey(databaseId)) &&
  qc.getQueriesData<PresentationState | null>({ queryKey: rowId ? partKey(databaseId, rowId) : presentationKey(databaseId) }).some(([, state]) => !!state);

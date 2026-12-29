import { useEffect, useMemo, useState } from "react";
import { ConnectionError } from "../../connection/errors";
import { searchableRow, type SearchableRow } from "../../reuse/database";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { offeredRows, type FilterRows, type FoundRows, type OfferedRows } from "../model/filterRows";

/** Where a picker of related rows gets them: the copy on this iPad and, while there is a connection, the server. */
export type RelatedRows = {
  read(propertyId: string): Promise<FilterRows | undefined>;
  find?(databaseId: string, text: string, signal: AbortSignal): Promise<FoundRows>;
  subscribe(listener: () => void): () => void;
};

export function relatedRowsOf(model: DatabaseModel, selection: DatabaseSelection, online: boolean): RelatedRows {
  return {
    read: (propertyId) => model.readFilterRows(selection, propertyId),
    ...(online && model.rowSearch.supported() && { find: (databaseId, text, signal) => model.rowSearch.find(databaseId, text, signal) }),
    subscribe: (listener) => model.subscribeRelationChoices(listener),
  };
}

export type RowOffer = OfferedRows & {
  /** Neither the copy nor the server has answered yet. */
  loading: boolean;
  /** Why not all rows can be offered: no connection, or a database this account can't open. */
  short?: "offline" | "unavailable";
};

const typingPause = 200;

/** The rows to offer for a text: those here with every key, the server's once the typing pauses. */
export function useRelatedRows(source: RelatedRows, propertyId: string, databaseId: string, query: string, /** Rows that aren't a choice. */ without?: ReadonlySet<string>): RowOffer {
  const text = query.trim();
  const [here, setHere] = useState<{ rows?: FilterRows }>();
  const [seen, setSeen] = useState<ReadonlyMap<string, SearchableRow>>(() => new Map());
  const [answer, setAnswer] = useState<FoundRows>();
  const [failure, setFailure] = useState<{ text: string; short: "offline" | "unavailable" }>();
  const { read, find, subscribe } = source;

  useEffect(() => {
    let current = true;
    let reading = 0;
    const load = () => {
      const revision = ++reading;
      void read(propertyId).then(
        (rows) => {
          if (current && revision === reading) setHere({ rows });
        },
        () => {
          if (current && revision === reading) setHere((before) => before ?? {});
        },
      );
    };
    const stop = subscribe(load);
    load();
    return () => {
      current = false;
      stop();
    };
  }, [propertyId, read, subscribe]);

  useEffect(() => {
    if (!find) return;
    const controller = new AbortController();
    const ask = () =>
      void find(databaseId, text, controller.signal).then(
        (found) => {
          if (controller.signal.aborted) return;
          setSeen((before) => new Map([...before, ...found.rows.map((row) => [row.id, searchableRow(row)] as const)]));
          setAnswer(found);
          setFailure(undefined);
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          const gone = error instanceof ConnectionError && error.details.status === 404;
          setFailure({ text, short: gone ? "unavailable" : "offline" });
        },
      );
    const timer = setTimeout(ask, text ? typingPause : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [databaseId, find, text]);

  return useMemo(() => {
    const failed = failure?.text === text ? failure.short : undefined;
    // The server says this account can't open that database: the copy is behind, and offers nothing of it either.
    if (failed === "unavailable") return { rows: [], more: false, sure: false, loading: false, short: failed };
    const offered = offeredRows(here?.rows, text, [...seen.values()], find ? answer : undefined, without);
    const answered = !!find && answer?.text === text;
    const asking = !!find && !answered && !failed;
    return {
      ...offered,
      // While the server is asked, it has the last word: rows were added since the copy was made.
      sure: answered || (!asking && offered.sure),
      loading: !here || (asking && !offered.rows.length),
      short: answered || asking || here?.rows?.complete ? undefined : (failed ?? "offline"),
    };
  }, [answer, failure, find, here, seen, text, without]);
}

import { createContext, useContext } from "react";
import { Ban } from "lucide-react";
import { openBlockers, t, type DatabaseData, type DatabaseProperty, type DatabaseRow } from "@nibloft/shared";
import { rowKeyText } from "@nibloft/shared/row-keys";
import { pageTitle } from "../lib/tree";

/** What the rows of the database on screen wait for, and its ID column, to name them. */
interface Blockers {
  open: ReadonlyMap<string, DatabaseRow[]>;
  idColumn: DatabaseProperty | undefined;
}

export const BlockersContext = createContext<Blockers | null>(null);

/** On a public page the server says it (`data.blockers`): the columns there may not tell which row is done. */
export function blockersOf(data: Pick<DatabaseData, "properties" | "rows" | "blockers">, isPublic: boolean): Blockers {
  const idColumn = data.properties.find((p) => p.type === "unique_id");
  if (!isPublic) return { open: openBlockers(data.properties, data.rows), idColumn };
  const sent = Object.entries(data.blockers ?? {});
  const byId = new Map(sent.length ? data.rows.map((row) => [row.id, row]) : []);
  return { open: new Map(sent.map(([id, open]) => [id, open.flatMap((blocker) => byId.get(blocker) ?? [])])), idColumn };
}

/** "WEB-12 Login page": a row by its key, when it has one, and its title. */
export function rowLabel(row: DatabaseRow, idColumn: DatabaseProperty | undefined): string {
  return keyedTitle({ title: row.title, key: idColumn ? rowKeyText(idColumn.config, row.values[idColumn.id], row.keys?.[idColumn.id]) : "" });
}
export const keyedTitle = ({ key, title }: { key?: string; title: string }): string => [key, pageTitle(title)].filter(Boolean).join(" ");

/** Rows named in the tooltip; more than these are only hinted at. */
const NAMED = 5;

/** Before a row's title, while a row it waits for isn't done; it names those rows. */
export function BlockedMark({ rowId, className = "" }: { rowId: string; className?: string }) {
  const blockers = useContext(BlockersContext);
  const open = blockers?.open.get(rowId);
  if (!open?.length) return null;
  const names = open.slice(0, NAMED).map((row) => rowLabel(row, blockers!.idColumn));
  const text = t("dependencies.blocked", { names: [...names, ...(open.length > NAMED ? ["…"] : [])].join(", ") });
  return (
    <span role="img" aria-label={text} title={text} className={`inline-flex shrink-0 text-amber-600 dark:text-amber-400 ${className}`} data-blocked>
      <Ban size={14} aria-hidden />
    </span>
  );
}

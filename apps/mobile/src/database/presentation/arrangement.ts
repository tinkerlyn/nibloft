import { visibleCommand } from "../../policy/pending";
import type { DatabaseProperty, RelatedRow } from "../../reuse/database";
import { conditionsOf, type PresentationDocument } from "../../reuse/presentation";
import type { ReadTransaction, Task } from "../../storage";
import { arrangementCause, decodeOutbox, type Entry } from "../../sync/outbox";
import type { PageFrame } from "../../sync/types";
import { peopleNames, relatedLabel } from "../model/evaluate";
import { namesOf } from "../model/filterRows";
import { rowCommands, rowCreates } from "../model/overlay";
import { frameBodies, readableProjection, relatedKey, type ProjectionState } from "../model/replica";
import { selectionKey } from "../model/selection";
import { canConfigureProperties, canWriteProperties, readableDatabases } from "../schema/choices";
import { projectColumns, propertyEntries } from "../schema/projection";
import { viewScopeKey, viewScopeSql } from "../view-config/command";
import { isPresentationCommand, presentationCommandSql } from "./command";
import { readPresentation } from "./document";
import { namesShown } from "./shownDatabase";

/** An arrangement made here that the server didn't take: with all changes made here on top of it. */
export type HeldArrangement = {
  id: string;
  document: PresentationDocument | null;
  /** Why the first of these changes wasn't taken: the others only follow from that. */
  reason: string;
  /** What the server says about it. */
  message?: string;
};

/** What the editor "Customise page" works on: the database's arrangement and what the things it names are called. */
export type Arrangement = {
  databaseId: string;
  title: string;
  /** How many rows it is for. */
  count: number;
  /** Whether this person may change it. */
  editable: boolean;
  locked: boolean;
  /** Those the server knows: it refuses an arrangement that names another one. */
  properties: DatabaseProperty[];
  document: PresentationDocument | null;
  /** Rows that conditions name, by their ids. One that isn't here is one this person can't see. */
  related: Record<string, RelatedRow>;
  people: Record<string, string>;
  /** What the databases are called that this person can open, by their ids: its pages can show views of them. */
  databases: Record<string, string>;
  /** And what is called of them that the arrangements name: views, and columns with links. */
  shown: Record<string, string>;
  held?: HeldArrangement;
};

function* heldEntries(tx: ReadTransaction, databaseId: string): Task<Entry[]> {
  return decodeOutbox(
    yield* tx.all<Parameters<typeof decodeOutbox>[0][number]>(
      `SELECT * FROM sync_outbox WHERE ${visibleCommand} AND ${presentationCommandSql} AND ${viewScopeSql} = ? AND state = 'not_sent' ORDER BY sequence`,
      [viewScopeKey({ databaseId })],
    ),
  );
}

function heldArrangement(entries: readonly Entry[], id: string): HeldArrangement | undefined {
  const entry = entries.find((entry) => entry.id === id);
  if (!entry || !isPresentationCommand(entry.command)) return;
  const { reason, receipt } = arrangementCause(entries, entry);
  return {
    id,
    document: entry.command.payload.document,
    reason: reason!,
    ...(receipt?.outcome === "refused" && receipt.reason === "validation" && { message: receipt.message }),
  };
}

function* rowCount(tx: ReadTransaction, state: ProjectionState, databaseId: string): Task<number> {
  const rows = new Set(
    (yield* tx.all<{ id: string }>("SELECT subject AS id FROM database_frames WHERE selection = ? AND kind = 'row'", [state.key])).map(({ id }) => id),
  );
  for (const { command } of rowCreates(yield* rowCommands(tx, databaseId, state))) if (command.type === "row.create") rows.add(command.payload.id);
  return rows.size;
}

/** `heldId`: the change in "Not sent" that is reviewed. */
export function* readArrangement(tx: ReadTransaction, databaseId: string, account: string, heldId?: string): Task<Arrangement | undefined> {
  const state = yield* readableProjection(tx, selectionKey({ databaseId }));
  const presentation = state && (yield* readPresentation(tx, { databaseId }));
  if (!state || !presentation) return;
  const [schema] = yield* frameBodies(tx, state.key, ["schema"]);
  if (schema?.type !== "schema") return;
  const [catalog] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + databaseId]);
  const page = catalog && (JSON.parse(catalog.frame) as PageFrame);
  const columns = projectColumns(schema.properties, yield* propertyEntries(tx, databaseId, state));
  const known = new Set(schema.properties.map(({ id }) => id));
  const properties = columns.properties.flatMap((property): DatabaseProperty[] =>
    known.has(property.id) ? [columns.retyped.get(property.id) ?? property] : [],
  );

  const entries = yield* heldEntries(tx, databaseId);
  const held = heldId === undefined ? undefined : heldArrangement(entries, heldId);
  const wanted = new Map<string, Set<string>>();
  for (const { propertyId, isAnyOf } of [presentation.document, held?.document ?? null].flatMap(conditionsOf)) {
    const target = properties.find(({ id }) => id === propertyId);
    if (target?.type !== "relation" || !target.config.databaseId) continue;
    const ids = wanted.get(target.config.databaseId) ?? new Set();
    for (const id of isAnyOf) ids.add(id);
    wanted.set(target.config.databaseId, ids);
  }
  const labels = yield* frameBodies(
    tx,
    state.key,
    [...wanted].flatMap(([target, ids]) => [...ids].map((id) => relatedKey(target, id))),
  );
  const related = Object.fromEntries(labels.flatMap((frame) => (frame.type === "relatedRow" ? [[frame.raw.id, relatedLabel(frame)]] : [])));
  // Chosen here, and named by the server's copy only once it has the arrangement.
  const own = yield* tx.all<{ named: string | null }>(
    `SELECT json_extract(effect, '$.view.named') AS named FROM sync_outbox WHERE ${visibleCommand} AND ${presentationCommandSql} AND ${viewScopeSql} = ? ORDER BY sequence`,
    [viewScopeKey({ databaseId })],
  );
  const chosen = Object.assign({}, ...own.map(({ named }) => (named ? (JSON.parse(named) as Record<string, RelatedRow>) : {}))) as Record<string, RelatedRow>;
  return {
    databaseId,
    title: page?.title ?? schema.database?.title ?? "",
    count: yield* rowCount(tx, state, databaseId),
    editable: presentation.version !== null && canConfigureProperties({ databaseId }, schema) && canWriteProperties(page),
    locked: !!(page?.locked || schema.database?.locked),
    properties,
    document: presentation.document,
    related: { ...related, ...(yield* namesOf(tx, state, wanted, related, chosen, account)) },
    people: yield* peopleNames(tx, state.key),
    databases: Object.fromEntries((yield* readableDatabases(tx)).map(({ id, title }) => [id, title])),
    shown: yield* namesShown(tx, [presentation.document, held?.document ?? null]),
    ...(held && { held }),
  };
}

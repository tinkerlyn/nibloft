import { ConnectionError, isTerminal } from "../../connection/errors";
import { visibleCommand } from "../../policy/pending";
import type { DatabaseProperty } from "../../reuse/database";
import type { ReadTransaction } from "../../storage";
import { equalValue } from "../../sync/editValues";
import { decodeOutbox, type Entry } from "../../sync/outbox";
import type { CommandContext, RevisionObservation } from "../../sync/types";
import { visibleReceiptTarget } from "../../sync/view";
import type { ProjectionState } from "../model/replica";
import type { BeforeSend, DatabaseSchema, DatabaseSelection } from "../model/types";
import { canConfigureProperties } from "./choices";
import { propertyCommandSql, propertyDefinition, schemaTypes } from "./definition";

export type PropertyRevisions = Record<string, string>;
export type PropertyRevisionReader = (databaseId: string, id: string, signal?: AbortSignal) => Promise<RevisionObservation>;
export type OpenPropertyRevisionReader = (beforeSend?: BeforeSend, expectedSession?: string, signal?: AbortSignal) => Promise<PropertyRevisionReader>;

export function* propertyEntries(tx: ReadTransaction, databaseId: string, state: ProjectionState) {
  return decodeOutbox(
    yield* tx.all<Parameters<typeof decodeOutbox>[0][number]>(
      `SELECT * FROM sync_outbox WHERE ${propertyCommandSql} AND command->>'$.payload.databaseId' = ?
     AND session = ? AND generation = ? AND state IN ('queued', 'sent', 'applied') AND reason IS NOT 'clock_skew'
     AND ${visibleCommand} AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?) ORDER BY sequence`,
      [databaseId, state.session, state.generation, state.key],
    ),
  );
}

export function projectProperties(saved: readonly DatabaseProperty[], entries: readonly Entry[]) {
  const properties = new Map(saved.map((property) => [property.id, property]));
  let position = Math.max(-1, ...saved.map((property) => property.position));
  for (const entry of entries) {
    const { command } = entry;
    if (command.type !== "property.create" && command.type !== "property.update") continue;
    const { id, name, type, config } = command.payload;
    const current = properties.get(id);
    const received = entry.state === "applied" ? visibleReceiptTarget(entry)?.fields.property?.value : undefined;
    if (received && typeof received === "object" && !Array.isArray(received)) {
      properties.set(id, { ...(received as ReturnType<typeof propertyDefinition>), position: current?.position ?? ++position });
    } else if (command.type === "property.create" && !current) {
      properties.set(id, { ...propertyDefinition(command.payload), position: ++position });
    } else if (current && command.type === "property.update") {
      properties.set(id, { ...current, name: name ?? current.name, type: type ?? current.type, config: config ?? current.config });
    }
  }
  return [...properties.values()];
}

export function matchesPropertyRevision(proof: RevisionObservation | undefined, property: DatabaseProperty, context: CommandContext) {
  return (
    proof?.target.id === property.id &&
    proof.session === context.session &&
    proof.generation === context.generation &&
    equalValue(proof.target.fields.property?.value, propertyDefinition(property))
  );
}

type PreviousPropertyRevisions = CommandContext & { schema?: DatabaseSchema; revisions?: PropertyRevisions };

export function retainedPropertyRevisions(schema: DatabaseSchema | undefined, context: CommandContext, previous?: PreviousPropertyRevisions) {
  const retained: PropertyRevisions = Object.create(null);
  if (!schema || !previous || previous.session !== context.session || previous.generation !== context.generation) return retained;
  const old = new Map(previous.schema?.properties.map((property) => [property.id, propertyDefinition(property)]));
  for (const property of schema.properties) {
    const revision = previous.revisions?.[property.id];
    if (typeof revision === "string" && equalValue(propertyDefinition(property), old.get(property.id))) retained[property.id] = revision;
  }
  return retained;
}

export function uncachedProperties(schema: DatabaseSchema, revisions: PropertyRevisions) {
  return schema.properties.filter(
    (property) => !Object.hasOwn(revisions, property.id) && (property.type === "button" || schemaTypes.some((type) => type === property.type)),
  );
}

export async function capturePropertyRevisions(
  openReader: OpenPropertyRevisionReader | undefined,
  selection: DatabaseSelection,
  context: CommandContext,
  signal: AbortSignal,
  schema: DatabaseSchema | undefined,
  previous?: PreviousPropertyRevisions,
  only?: readonly string[],
): Promise<PropertyRevisions | undefined> {
  if (!openReader || !schema || !canConfigureProperties(selection, schema)) return;
  const captured = retainedPropertyRevisions(schema, context, previous);
  const uncached = uncachedProperties(schema, captured).filter(({ id }) => !only || only.includes(id));
  if (!uncached.length) return captured;
  try {
    const read = await openReader();
    for (let index = 0; index < uncached.length; index += 4) {
      await Promise.all(
        uncached.slice(index, index + 4).map(async (property) => {
          try {
            const proof = await read(selection.databaseId, property.id, signal);
            const field = proof.target.fields.property;
            if (field && matchesPropertyRevision(proof, property, context)) captured[property.id] = field.revision;
          } catch (error) {
            if (signal.aborted || (error instanceof ConnectionError && (isTerminal(error) || error.details.status === 401))) throw error;
          }
        }),
      );
    }
  } catch (error) {
    if (signal.aborted || (error instanceof ConnectionError && (isTerminal(error) || error.details.status === 401))) throw error;
  }
  return captured;
}

import { isDeepStrictEqual } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { t } from "@nibloft/shared";
import { isBulkColumn, type BulkEditAnswer, type BulkResult, type bulkEditInput } from "@nibloft/shared/bulk-edit";
import { parseItemKey } from "@nibloft/shared/row-keys";
import { and, eq, gt, inArray, lt, max } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { ChangeContext } from "@nibloft/shared/row-events";
import { captureRowCommand, fromAutomation } from "./automations.js";
import { requestChange } from "./change-context.js";
import type { Db, DbLike } from "./db/index.js";
import { pages, rowChanges, rowOperationRows, rowOperations } from "./db/schema.js";
import { HttpError, requireUser } from "./http.js";
import { itemsOfKeys } from "./key-lookup.js";
import { canonicalPayloadHash } from "./page-creation.js";
import { recheckRequest } from "./request-credentials.js";
import { operationBytes, recordChanges } from "./row-changes.js";
import { requireRow } from "./row-creation.js";
import { prepareRowChange, writeRowChange, type PreparedChange } from "./row-edit.js";

/**
 * The same values for many rows at once: one operation in the change record. Each row is judged by itself, by the rules of a change
 * of this row alone (row-edit.ts), and what can't be done for one holds up no other. See docs/TRACKER_CONTRACTS.md, "Changing many rows".
 *
 * Writing keeps everybody else waiting, as there is one process for the database. So it goes in steps, each a transaction of its
 * own, with a pause for others in between. What a step did is stored with it: when the connection breaks or the server stops, the
 * same request again finds it, and does the rest.
 */
const STEP = 100;
/** A step ends sooner when it has taken this long, in milliseconds: a slow disk or a large database keeps nobody waiting longer. */
const LONGEST = 80;
/** After each step, in milliseconds: others who waited have their turn. */
const PAUSE = 10;
/** Keys looked up before others have their turn. What somebody can reach is read once for all of these. */
const KEYS_TOGETHER = 50;
const KEPT = 30 * 86_400_000;

/** By connection: the end of the last step and of the pause after it. */
const lastSteps = new WeakMap<object, Promise<unknown>>();
/**
 * Runs when the steps of every other change of many rows that were asked for earlier are done, and a pause after each. Side by side,
 * the pauses of several changes would end together, and others would wait for a step of each.
 */
function inTurn<T>({ $client }: Db, step: () => T): Promise<T> {
  const mine = (lastSteps.get($client) ?? Promise.resolve()).then(step);
  const rest = () => pause(PAUSE);
  lastSteps.set($client, mine.then(rest, rest));
  return mine;
}

/** What became of one row. */
export type RowOutcome = BulkResult extends infer R ? (R extends BulkResult ? Omit<R, "id"> : never) : never;
/** The automations that a change of a row set off. */
type SetOff = ReturnType<typeof captureRowCommand>;
const NOT_FOUND: RowOutcome = { result: "not_found" };

/** Whether an operation of the change record is one of many rows: then each person gets one notice of it. */
export const isOfManyRows = (db: DbLike, operationId: string): boolean =>
  !!db.select({ id: rowOperations.id }).from(rowOperations).where(eq(rowOperations.id, operationId)).get();

/** From the browser and the API, where rows can be named by their keys too. */
export async function changeRows(
  app: FastifyInstance,
  req: FastifyRequest,
  databaseId: string,
  { operation, ids, values }: z.output<typeof bulkEditInput>,
): Promise<BulkEditAnswer> {
  const { db } = app;
  const userId = requireUser(req).id;
  const change = requestChange(req);
  /** Of each id that was sent, the row it names. */
  const rowOf = new Map(ids.map((id) => [id, id]));
  const keys = [...rowOf.keys()].filter((id) => parseItemKey(id));
  for (let from = 0; from < keys.length; from += KEYS_TOGETHER) {
    const some = keys.slice(from, from + KEYS_TOGETHER);
    for (const [key, rowId] of await inTurn(db, () => itemsOfKeys(db, userId, some, { databaseId }))) rowOf.set(key, rowId);
  }
  const outcomes = await changeRowsById(
    app,
    { userId, change, automations: !fromAutomation(req), checked: (tx, step) => recheckRequest(tx, req, step) },
    databaseId,
    { operation, rowIds: [...new Set(rowOf.values())], values },
  );
  return { rows: [...rowOf].map(([id, rowId]) => ({ id, ...outcomes.get(rowId)! })) };
}

/** Who changes the rows, and by which way. */
export type Changer = {
  userId: string;
  change: ChangeContext;
  /** Whether automations run for it: not for what one of them does. */
  automations: boolean;
  /** Runs a step once it has asked again, in the step's transaction, whether they still may. Throws if not. */
  checked<T>(tx: DbLike, step: () => T): T;
};

/** The same for rows by their ids alone, for whoever asks: a request of the browser, or a command of a device. */
export async function changeRowsById(
  app: FastifyInstance,
  { userId, change, automations: setsOff, checked }: Changer,
  databaseId: string,
  { operation, rowIds, values }: { operation: string; rowIds: readonly string[]; values: Record<string, unknown> },
): Promise<Map<string, RowOutcome>> {
  const { db } = app;
  const own = { userId, key: operation };
  const fingerprint = canonicalPayloadHash({ databaseId, values });
  const all = new Set(rowIds);
  /** By row. */
  const outcomes = new Map<string, RowOutcome>();

  /** Decides about the next rows, and writes what it does to them. Gives the rows that set off automations. */
  const step = (tx: DbLike): { setOff: { operationId: string; rowId: string }[]; done: Map<string, RowOutcome> } => {
    const started = performance.now();
    let known = tx
      .select()
      .from(rowOperations)
      .where(and(eq(rowOperations.userId, userId), eq(rowOperations.key, operation)))
      .get();
    if (known && known.fingerprint !== fingerprint) throw new HttpError(409, "operation_reused", t("error.operationReused"));
    // Also of another try that is under way.
    if (known) change.operationId = known.id;
    const next = rowIds.slice(outcomes.size, outcomes.size + STEP);
    const decided = new Map(known ? storedOutcomes(tx, known.id, next) : []);
    const done = new Map<string, RowOutcome>();
    const fresh = new Map<string, RowOutcome>();
    const setOff = new Map<string, SetOff>();
    const last =
      tx
        .select({ id: max(rowChanges.id) })
        .from(rowChanges)
        .get()?.id ?? 0;
    const note = (rowId: string, outcome: RowOutcome) => {
      done.set(rowId, outcome);
      if (outcome.result === "not_found") return;
      fresh.set(rowId, outcome);
      // Before the change record asks who wants to know of this operation: what it is decides how people are told.
      known ??= tx
        .insert(rowOperations)
        .values({ ...own, id: change.operationId, databaseId, fingerprint })
        .returning()
        .get();
    };
    recordChanges(tx, change, () => {
      for (const rowId of next) {
        if (done.size && performance.now() - started > LONGEST) break;
        const before = decided.get(rowId);
        // Decided earlier. It can have gone out of their sight since.
        if (before) done.set(rowId, isReadable(tx, userId, databaseId, rowId) ? before : NOT_FOUND);
        else
          note(
            rowId,
            outcomeOf(() => {
              // By itself: what is refused half-way leaves nothing.
              const written = tx.transaction((part) => {
                const prepared = prepareRowChange(part, { userId, databaseId, rowId }, { values });
                assertBulkColumns(prepared);
                if (hasThem(part, prepared)) return null;
                return { change: writeRowChange(part, prepared, change, all) };
              });
              const automations = written?.change && setsOff ? captureRowCommand(tx, written.change) : [];
              if (automations.length) setOff.set(rowId, automations);
              return { result: written ? "changed" : "unchanged" };
            }),
          );
      }
    });
    if (fresh.size) {
      const lines = new Map(
        tx
          .select({ id: rowChanges.id, rowId: rowChanges.rowId })
          .from(rowChanges)
          .where(and(gt(rowChanges.id, last), eq(rowChanges.operation, operationBytes(change.operationId))))
          .all()
          .map(({ id, rowId }) => [rowId, id]),
      );
      tx.insert(rowOperationRows)
        .values(
          [...fresh].map(([rowId, outcome]) => ({
            operationId: known!.id,
            rowId,
            changeId: outcome.result === "changed" ? (lines.get(rowId) ?? null) : null,
            automations: setOff.get(rowId) ?? null,
            ...(outcome.result === "refused" && { refused: outcome.reason, message: outcome.message }),
          })),
        )
        .run();
    }
    return { setOff: [...setOff.keys()].map((rowId) => ({ operationId: known!.id, rowId })), done };
  };

  while (outcomes.size < rowIds.length) {
    // Asked anew for each step: a session can have ended, a share can be gone.
    const { setOff, done } = await inTurn(db, () => db.transaction((tx) => checked(tx, () => step(tx)), { behavior: "immediate" }));
    for (const [rowId, outcome] of done) outcomes.set(rowId, outcome);
    if (setOff.length) void app.automations.rowsChanged(setOff);
  }
  return outcomes;
}

function outcomeOf(run: () => RowOutcome): RowOutcome {
  try {
    return run();
  } catch (err) {
    if (!(err instanceof HttpError) || err.statusCode >= 500 || err instanceof NotForMany) throw err;
    return err.statusCode === 404 ? NOT_FOUND : { result: "refused", reason: err.code, message: err.message };
  }
}

function isReadable(db: DbLike, userId: string, databaseId: string, rowId: string): boolean {
  try {
    requireRow(db, userId, databaseId, rowId, "viewer");
    return true;
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return false;
    throw err;
  }
}

const storedOutcomes = (db: DbLike, operationId: string, rowIds: string[]) =>
  db
    .select()
    .from(rowOperationRows)
    .where(and(eq(rowOperationRows.operationId, operationId), inArray(rowOperationRows.rowId, rowIds)))
    .all()
    .map(({ rowId, changeId, refused, message }): [string, RowOutcome] => [
      rowId,
      refused !== null ? { result: "refused", reason: refused, message: message ?? "" } : { result: changeId === null ? "unchanged" : "changed" },
    ]);

/** The whole request is refused: the column is the same in every row. */
class NotForMany extends HttpError {}

/** Asked once the values may be written: until then a column they don't know of is refused in the words for none. */
function assertBulkColumns({ edit }: PreparedChange) {
  const { properties, values, title } = edit!;
  const other = properties.find((property) => (property.id in values || (property.type === "title" && title !== undefined)) && !isBulkColumn(property));
  if (other) throw new NotForMany(400, "not_for_many_rows", t("error.notForManyRows", { name: other.name }));
}

/** Whether the row has these values already: then nobody edited it. */
function hasThem(db: DbLike, { target, edit }: PreparedChange): boolean {
  const props = db.select({ props: pages.props }).from(pages).where(eq(pages.id, target.rowId)).get()?.props as Record<string, unknown> | null | undefined;
  return Object.entries(edit!.values).every(([id, value]) => isDeepStrictEqual(props?.[id] ?? null, value ?? null));
}

/** Forgets operations of 30 days ago. Called every hour. */
export const purgeRowOperations = (db: DbLike, now = Date.now()) =>
  db
    .delete(rowOperations)
    .where(lt(rowOperations.createdAt, new Date(now - KEPT)))
    .run().changes;

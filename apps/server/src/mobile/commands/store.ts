import {
  MOBILE_CAPTURE_RECEIPTS_PER_ACCOUNT,
  MOBILE_COMMAND_FUTURE_MS,
  MOBILE_COMMAND_FILE_PREPARATION,
  MOBILE_COMMAND_REORDER_IDS_MAX,
  MOBILE_COMMAND_RETENTION_MS,
  t,
  type MobileCommand,
  type MobileDeviceCommand,
  type MobileCommandOutcome,
} from "@nibloft/shared";
import { severalEntriesSchema } from "@nibloft/shared/property-meanings";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { withoutTokenScope } from "../../api-tokens.js";
import type { Db, DbLike } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { expireBootstrapReply } from "../../first-run.js";
import { guestForbidden, isGuest } from "../../guests.js";
import { HttpError } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { expirePersonalReceipts } from "../personal/retention.js";
import { expireDatabaseCreates } from "./database-receipts.js";
import { recoverDatabaseCreate, recoverDatabaseDependency } from "./database.js";
import { assertCommandGeneration } from "./generation.js";
import { applyCommand, type ActionHandler, type CommandApplication, type CommandContext } from "./handlers.js";
import { CommandAlreadyCreated, CommandConflict, commandTime, createRevisions, invalidCommand, InvalidCommandCell, type Actor } from "./revisions.js";
import { PrepareManyRows, type ManyRowsPreparation } from "./many-rows.js";
import { PrepareRowCommand, type RowPreparation } from "./row-template.js";
import { PrepareSidebarCommand, type SidebarPreparation } from "./sidebar.js";
import { signedRelationBases } from "./relation-bases.js";
import { replayPageCommand } from "./page-commands.js";
import { asWriter } from "./writer.js";

type Refused = Extract<MobileCommandOutcome, { outcome: "refused" }>;
// Store the code with the receipt so a lost reply can reproduce the header.
type StoredOutcome = MobileCommandOutcome & { storageLimited?: true };
type Receipt = { payloadHash: string; outcome: string };
type Session = Omit<Actor, "incarnation">;
type Command = Pick<MobileCommand, "id" | "dependsOn"> & { type?: string };
type Batch<C extends Command> = { incarnation: string; commands: C[] };
type Apply<C extends Command> = (context: CommandContext, command: C) => CommandApplication;
export type CheckedCommandOutcome = Extract<MobileCommandOutcome, { outcome: "applied" | "conflicted" }>;
type Replay<C extends Command> = (tx: DbLike, actor: Actor, command: C, payloadHash: string, outcome: CheckedCommandOutcome) => MobileCommandOutcome | void;
/** What was done for a command outside of its transaction: files copied, or the steps of many rows. */
export type Preparation = SidebarPreparation | RowPreparation | ManyRowsPreparation;
type CommandRequest = {
  request: FastifyRequest;
  prepared?: { command: MobileDeviceCommand; value: Preparation };
  excessReorders: ReadonlySet<Command>;
  written: CommandContext["written"];
};
type ReceiptHooks<C extends Command> = {
  signedRelationBases?: (commands: C[]) => CommandContext["signedBases"];
  replay?: Replay<C>;
  encode?: (command: C, outcome: MobileCommandOutcome) => MobileCommandOutcome;
  recoverCreate?: typeof recoverDatabaseCreate;
  recoverDependency?: typeof recoverDatabaseDependency;
  accountCaptures?: boolean;
  accountSavedSearches?: boolean;
  retryRefusal?: (command: C, reason: Refused["reason"]) => boolean;
};

function refuse(id: string, reason: Exclude<Refused["reason"], "already_created">, message: string): Refused {
  return { id, outcome: "refused", reason, message };
}

function outcomeForError(id: string, error: unknown): MobileCommandOutcome {
  if (error instanceof CommandAlreadyCreated) return { id, outcome: "refused", reason: "already_created", message: error.message, current: error.current };
  if (error instanceof InvalidCommandCell) {
    return { id, outcome: "refused", reason: "validation", message: error.message, cell: { rowId: error.rowId, propertyId: error.propertyId } };
  }
  if (error instanceof CommandConflict) return { id, outcome: "conflicted", current: error.current };
  if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
  if (
    error.code === "target_deleted" ||
    error.code === "target_trashed" ||
    error.code === "locked" ||
    error.code === "definition_edited" ||
    error.code === "definition_deleted" ||
    error.code === "id_reused" ||
    error.code === "online_only" ||
    error.code === "unknown_place" ||
    error.code === "comment_file_missing"
  )
    return refuse(id, error.code, error.message);
  if (error.statusCode === 403 || error.statusCode === 404) return refuse(id, "no_permission", t("error.forbidden"));
  if (error.code === "several_entries") {
    return { id, outcome: "refused", reason: "validation", message: error.message, severalEntries: severalEntriesSchema.parse(error.data) };
  }
  return refuse(id, "validation", error.message);
}

export function commandRetention(tx: DbLike, now: number) {
  const { cutoff: saved } = tx.get<{ cutoff: number }>(sql`SELECT cutoff FROM mobile_command_retention WHERE id = 1`)!;
  return { saved, cutoff: Math.max(saved, now - MOBILE_COMMAND_RETENTION_MS) };
}

export function advanceCommandRetention(tx: DbLike, now: number) {
  const { saved, cutoff } = commandRetention(tx, now);
  expireBootstrapReply(tx, now);
  const { commands, annotations, captures, spaceAdmin } = tx.get<{
    commands: number | null;
    annotations: number | null;
    captures: number | null;
    spaceAdmin: number | null;
  }>(sql`
    SELECT
      (SELECT max(issued_at) FROM mobile_command_receipts WHERE issued_at <= ${cutoff}) AS commands,
      (SELECT max(issued_at) FROM mobile_annotation_receipts WHERE issued_at <= ${cutoff}) AS annotations,
      (SELECT max(issued_at) FROM mobile_capture_receipts WHERE issued_at <= ${cutoff}) AS captures,
      (SELECT max(issued_at) FROM mobile_space_admin_receipts WHERE issued_at <= ${cutoff}) AS spaceAdmin
  `)!;
  if (commands !== null) tx.run(sql`DELETE FROM mobile_command_receipts WHERE issued_at <= ${cutoff}`);
  if (annotations !== null) tx.run(sql`DELETE FROM mobile_annotation_receipts WHERE issued_at <= ${cutoff}`);
  if (captures !== null) tx.run(sql`DELETE FROM mobile_capture_receipts WHERE issued_at <= ${cutoff}`);
  if (spaceAdmin !== null) tx.run(sql`DELETE FROM mobile_space_admin_receipts WHERE issued_at <= ${cutoff}`);
  const expired = Math.max(
    commands ?? saved,
    annotations ?? saved,
    captures ?? saved,
    spaceAdmin ?? saved,
    expirePersonalReceipts(tx, cutoff) ?? saved,
    expireDatabaseCreates(tx, cutoff) ?? saved,
  );
  if (expired > saved) tx.run(sql`UPDATE mobile_command_retention SET cutoff = ${expired} WHERE id = 1`);
  return cutoff;
}

export function commandReceipts(tx: DbLike, actor: Actor) {
  const key = sql`user_id = ${actor.userId} AND session_id = ${actor.sessionId} AND incarnation = ${actor.incarnation}`;
  function read(id: string) {
    return tx.get<Receipt>(sql`
      SELECT payload_hash AS payloadHash, outcome
      FROM mobile_command_receipts WHERE ${key} AND command_id = ${id}
    `);
  }
  function save(id: string, issuedAt: number, payloadHash: string, outcome: unknown, replace = true) {
    tx.run(sql`
      INSERT INTO mobile_command_receipts (user_id, session_id, incarnation, command_id, payload_hash, issued_at, outcome)
      VALUES (${actor.userId}, ${actor.sessionId}, ${actor.incarnation}, ${id}, ${payloadHash}, ${issuedAt}, ${JSON.stringify(outcome)})
      ${replace ? sql`ON CONFLICT (user_id, session_id, incarnation, command_id) DO UPDATE SET outcome = excluded.outcome` : sql``}
    `);
  }
  const insert = (id: string, issuedAt: number, payloadHash: string, outcome: unknown) => save(id, issuedAt, payloadHash, outcome, false);
  return { read, save, insert };
}

function accountReceipts(tx: DbLike, actor: Actor, tableName: "mobile_capture_receipts" | "mobile_saved_search_receipts") {
  const table = sql.identifier(tableName);
  const key = sql`user_id = ${actor.userId} AND incarnation = ${actor.incarnation}`;
  const read = (id: string) =>
    tx.get<Receipt>(sql`
    SELECT payload_hash AS payloadHash, outcome FROM ${table} WHERE ${key} AND command_id = ${id}
  `);
  const usedOnAnotherDevice = (id: string) =>
    tx.get(sql`
    SELECT 1 FROM mobile_command_receipts WHERE ${key} AND command_id = ${id} AND session_id <> ${actor.sessionId}
  `);
  const atCapacity = () =>
    tx.get(sql`
    SELECT 1 FROM ${table} WHERE user_id = ${actor.userId} LIMIT 1 OFFSET ${MOBILE_CAPTURE_RECEIPTS_PER_ACCOUNT - 1}
  `) !== undefined;
  function save(id: string, issuedAt: number, payloadHash: string, outcome: MobileCommandOutcome) {
    tx.run(sql`
      INSERT INTO ${table} (user_id, incarnation, command_id, payload_hash, issued_at, outcome)
      VALUES (${actor.userId}, ${actor.incarnation}, ${id}, ${payloadHash}, ${issuedAt}, ${JSON.stringify(outcome)})
      ON CONFLICT (user_id, incarnation, command_id) DO UPDATE SET outcome = excluded.outcome
    `);
  }
  return { read, save, usedOnAnotherDevice, atCapacity };
}

function applyBatch<C extends Command>(
  tx: DbLike,
  batch: Batch<C>,
  actor: Actor,
  secret: string,
  hashes: Map<C, string>,
  now: number,
  apply: Apply<C>,
  { replay, encode, accountCaptures, accountSavedSearches, recoverCreate, recoverDependency, retryRefusal, signedRelationBases }: ReceiptHooks<C>,
  request?: CommandRequest,
) {
  const cutoff = advanceCommandRetention(tx, now);
  const revisions = createRevisions(actor, secret);
  const signedBases = signedRelationBases?.(batch.commands);
  const { read, save } = commandReceipts(tx, actor);
  const captureGuest = accountCaptures && isGuest(tx.select({ role: users.role }).from(users).where(eq(users.id, actor.userId)).get());
  const captures = accountCaptures && !captureGuest ? accountReceipts(tx, actor, "mobile_capture_receipts") : undefined;
  const searches = accountSavedSearches ? accountReceipts(tx, actor, "mobile_saved_search_receipts") : undefined;
  const stored = (receipt: Receipt) => JSON.parse(receipt.outcome) as StoredOutcome;
  const byId = new Map<string, C>();
  for (const command of batch.commands) if (!byId.has(command.id)) byId.set(command.id, command);
  const active = new Set<string>();
  const evaluated = new Map<string, { payloadHash: string; outcome: StoredOutcome }>();
  let applied = false;
  let committedPreparation = false;

  function visit(command: C): StoredOutcome {
    const { id } = command;
    const payloadHash = hashes.get(command)!;
    const earlier = evaluated.get(id);
    if (earlier) return earlier.payloadHash === payloadHash ? earlier.outcome : reused(id);
    if (active.has(id)) return { id, outcome: "blocked", reason: "dependency_cycle", dependencyId: id };
    active.add(id);
    const outcome = evaluate(command, payloadHash);
    active.delete(id);
    evaluated.set(id, { payloadHash, outcome });
    return outcome;
  }

  function reused(id: string) {
    return refuse(id, "id_reused", t("error.commandIdReused"));
  }

  function evaluate(command: C, payloadHash: string): StoredOutcome {
    const { id, dependsOn } = command;
    const search = searches && command.type?.startsWith("savedSearch.");
    const capture = accountCaptures && command.type === "inbox.capture";
    if (capture && captureGuest) return outcomeForError(id, guestForbidden());
    const issuedAt = commandTime(id);
    if (issuedAt <= cutoff) return refuse(id, "expired", "This edit is outside the command replay window.");
    const previous = captures?.read(id) ?? searches?.read(id) ?? read(id);
    if (previous && previous.payloadHash !== payloadHash) return reused(id);
    if (!previous && ((capture && captures?.usedOnAnotherDevice(id)) || (search && searches.usedOnAnotherDevice(id)))) return reused(id);
    if (previous) {
      const outcome = stored(previous);
      const retrying = outcome.outcome === "refused" && retryRefusal?.(command, outcome.reason);
      if (outcome.outcome !== "blocked" && !retrying) {
        try {
          if (outcome.outcome === "applied" || outcome.outcome === "conflicted") {
            const result = replay?.(tx, actor, command, payloadHash, outcome) ?? outcome;
            return capture && result.outcome === "applied" ? { ...result, target: revisions.reissue(result.target) } : result;
          }
          return outcome;
        } catch (error) {
          return outcomeForError(id, error);
        }
      }
    }

    if (!previous && issuedAt > now + MOBILE_COMMAND_FUTURE_MS) return refuse(id, "clock_skew", "Correct this device's clock before retrying.");
    try {
      recoverCreate?.({ tx, actor, revisions }, id, payloadHash);
    } catch (error) {
      const outcome = outcomeForError(id, error);
      save(id, issuedAt, payloadHash, outcome);
      return outcome;
    }
    if (capture && !previous && captures?.atCapacity()) {
      return refuse(id, "receipt_limit", "This account has reached its quick capture receipt limit. Retry after receipts expire.");
    }
    if (search && !previous && searches.atCapacity()) {
      return refuse(id, "receipt_limit", "This account has reached its saved-search receipt limit. Retry after receipts expire.");
    }
    const dependencies = new Map<string, Extract<MobileCommandOutcome, { outcome: "applied" }>>();
    let outcome: StoredOutcome | undefined;
    for (const dependencyId of dependsOn) {
      let found = evaluated.get(dependencyId)?.outcome;
      if (!found) {
        const receipt = captures?.read(dependencyId) ?? searches?.read(dependencyId) ?? read(dependencyId);
        found = receipt && stored(receipt);
        const pending = byId.get(dependencyId);
        if ((!found || found.outcome === "blocked") && pending) found = visit(pending);
      }
      if (found?.outcome === "applied") {
        // The stored result is stable across devices. Its field proofs are signed for the original session.
        dependencies.set(dependencyId, found.capture ? { ...found, target: revisions.reissue(found.target) } : found);
        continue;
      }
      if (!found || (found.outcome === "refused" && found.reason === "already_created")) {
        const recovered = recoverDependency?.({ tx, actor, revisions }, dependencyId);
        if (recovered) {
          dependencies.set(dependencyId, { id: dependencyId, outcome: "applied", target: recovered });
          continue;
        }
      }
      const reason =
        found?.outcome === "blocked" && found.reason === "dependency_cycle"
          ? "dependency_cycle"
          : !found || found.outcome === "blocked"
            ? "dependency_missing"
            : "dependency_failed";
      outcome = { id, outcome: "blocked", reason, dependencyId };
      break;
    }
    if (!outcome) {
      try {
        if (request?.excessReorders.has(command)) throw invalidCommand(`A batch can reorder up to ${MOBILE_COMMAND_REORDER_IDS_MAX} sidebar IDs.`);
        // Expected service errors roll their writes back to this savepoint. Unexpected errors
        // abort the outer transaction, including all effects and receipts.
        const prepared = request?.prepared;
        const preparation = prepared && Object.is(prepared.command, command) ? prepared.value : undefined;
        const result = tx.transaction((write) =>
          apply(
            {
              tx: write,
              actor,
              now,
              payloadHash,
              revisions,
              signedBases,
              dependency: (id) => dependencies.get(id),
              request: request?.request,
              written: request?.written,
              preparation: preparation?.type === "template" || preparation?.type === "rows" ? undefined : preparation,
              rowPreparation: preparation?.type === "template" ? preparation : undefined,
              manyRows: preparation?.type === "rows" ? preparation : undefined,
            },
            command,
          ),
        );
        outcome = { id, outcome: "applied", ...result };
        applied = true;
        if (preparation) committedPreparation = true;
      } catch (error) {
        outcome = outcomeForError(id, error);
        if (command.type === "row.setCells" && error instanceof HttpError && error.code === "storage_limit") {
          outcome.storageLimited = true;
        }
      }
    }
    if (capture && captures) captures.save(id, issuedAt, payloadHash, outcome);
    else if (search) searches.save(id, issuedAt, payloadHash, outcome);
    else save(id, issuedAt, payloadHash, encode?.(command, outcome) ?? outcome);
    return outcome;
  }

  const outcomes: MobileCommandOutcome[] = [];
  const storageLimitedCommandIds = new Set<string>();
  let pending: PrepareSidebarCommand | PrepareRowCommand | PrepareManyRows | undefined;
  try {
    for (const command of batch.commands) {
      const { storageLimited, ...outcome } = visit(command);
      outcomes.push(outcome);
      if (storageLimited) storageLimitedCommandIds.add(outcome.id);
    }
  } catch (error) {
    if (!request || !(error instanceof PrepareSidebarCommand || error instanceof PrepareRowCommand || error instanceof PrepareManyRows)) throw error;
    if (!MOBILE_COMMAND_FILE_PREPARATION.includes(error.command.type)) throw error;
    // Commit the prerequisites before starting file I/O or the steps of many rows. Resuming the batch reads their receipts
    // and rechecks credentials, generation and resource access before using the staged files.
    pending = error;
  }
  return { result: { incarnation: actor.incarnation, outcomes }, storageLimitedCommandIds, applied, pending, committedPreparation };
}

export function createScopedCommandStore<C extends Command>(db: Db, secret: string, apply: Apply<C>, receipts: ReceiptHooks<C> = {}) {
  function execute(
    batch: Batch<C>,
    authorize: (tx: DbLike) => Session,
    now = Date.now(),
    input: readonly unknown[] = batch.commands,
    request?: CommandRequest,
  ) {
    const hashes = new Map(batch.commands.map((command, index) => [command, canonicalPayloadHash(input[index])]));
    return withoutTokenScope(() =>
      db.transaction(
        (tx) => {
          const actor = { ...authorize(tx), incarnation: batch.incarnation };
          assertCommandGeneration(tx, actor.incarnation);
          return applyBatch(tx, batch, actor, secret, hashes, now, apply, receipts, request);
        },
        { behavior: "immediate" },
      ),
    );
  }

  return { execute, expire: (now = Date.now()) => db.transaction((tx) => advanceCommandRetention(tx, now), { behavior: "immediate" }) };
}

export function createCommandStore(db: Db, secret: string, action?: ActionHandler) {
  return createScopedCommandStore<MobileDeviceCommand>(db, secret, (ctx, command) => asWriter(ctx, () => applyCommand(ctx, command, action)), {
    signedRelationBases,
    accountCaptures: true,
    recoverCreate: recoverDatabaseCreate,
    recoverDependency: recoverDatabaseDependency,
    replay: (tx, actor, command, _hash, outcome) => replayPageCommand(tx, actor, command, outcome, secret),
  });
}

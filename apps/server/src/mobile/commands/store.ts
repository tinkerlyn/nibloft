import {
  MOBILE_COMMAND_FUTURE_MS,
  MOBILE_COMMAND_REORDER_IDS_MAX,
  MOBILE_COMMAND_RETENTION_MS,
  t,
  type MobileCommand,
  type MobileDeviceCommand,
  type MobileCommandOutcome,
} from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { withoutTokenScope } from "../../api-tokens.js";
import type { Db, DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { expirePersonalReceipts } from "../personal/retention.js";
import { assertCommandGeneration } from "./generation.js";
import { applyCommand, type ActionHandler, type CommandApplication, type CommandContext } from "./handlers.js";
import { CommandAlreadyCreated, CommandConflict, commandTime, createRevisions, invalidCommand, type Actor } from "./revisions.js";
import { PrepareSidebarCommand, type SidebarPreparation } from "./sidebar.js";

type Refused = Extract<MobileCommandOutcome, { outcome: "refused" }>;
type Receipt = { payloadHash: string; outcome: string };
type Session = Omit<Actor, "incarnation">;
type Command = Pick<MobileCommand, "id" | "dependsOn">;
type Batch<C extends Command> = { incarnation: string; commands: C[] };
type Apply<C extends Command> = (context: CommandContext, command: C) => CommandApplication;
export type CheckedCommandOutcome = Extract<MobileCommandOutcome, { outcome: "applied" | "conflicted" }>;
type Replay<C extends Command> = (tx: DbLike, actor: Actor, command: C, payloadHash: string, outcome: CheckedCommandOutcome) => MobileCommandOutcome | void;
type SidebarRequest = {
  request: FastifyRequest;
  prepared?: { command: MobileDeviceCommand; value: SidebarPreparation };
  excessReorders: ReadonlySet<Command>;
};
type ReceiptHooks<C extends Command> = {
  replay?: Replay<C>;
  encode?: (command: C, outcome: MobileCommandOutcome) => MobileCommandOutcome;
};

function refuse(id: string, reason: Exclude<Refused["reason"], "already_created">, message: string): Refused {
  return { id, outcome: "refused", reason, message };
}

function outcomeForError(id: string, error: unknown): MobileCommandOutcome {
  if (error instanceof CommandAlreadyCreated) return { id, outcome: "refused", reason: "already_created", message: error.message, current: error.current };
  if (error instanceof CommandConflict) return { id, outcome: "conflicted", current: error.current };
  if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
  if (
    error.code === "target_deleted" ||
    error.code === "target_trashed" ||
    error.code === "locked" ||
    error.code === "definition_edited" ||
    error.code === "definition_deleted" ||
    error.code === "id_reused" ||
    error.code === "online_only"
  )
    return refuse(id, error.code, error.message);
  if (error.statusCode === 403 || error.statusCode === 404) return refuse(id, "no_permission", t("error.forbidden"));
  return refuse(id, "validation", error.message);
}

export function commandRetention(tx: DbLike, now: number) {
  const { cutoff: saved } = tx.get<{ cutoff: number }>(sql`SELECT cutoff FROM mobile_command_retention WHERE id = 1`)!;
  return { saved, cutoff: Math.max(saved, now - MOBILE_COMMAND_RETENTION_MS) };
}

export function advanceCommandRetention(tx: DbLike, now: number) {
  const { saved, cutoff } = commandRetention(tx, now);
  const { commands, annotations } = tx.get<{ commands: number | null; annotations: number | null }>(sql`
    SELECT
      (SELECT max(issued_at) FROM mobile_command_receipts WHERE issued_at <= ${cutoff}) AS commands,
      (SELECT max(issued_at) FROM mobile_annotation_receipts WHERE issued_at <= ${cutoff}) AS annotations
  `)!;
  if (commands !== null) tx.run(sql`DELETE FROM mobile_command_receipts WHERE issued_at <= ${cutoff}`);
  if (annotations !== null) tx.run(sql`DELETE FROM mobile_annotation_receipts WHERE issued_at <= ${cutoff}`);
  const expired = Math.max(commands ?? saved, annotations ?? saved, expirePersonalReceipts(tx, cutoff) ?? saved);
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

function applyBatch<C extends Command>(
  tx: DbLike,
  batch: Batch<C>,
  actor: Actor,
  secret: string,
  hashes: Map<C, string>,
  now: number,
  apply: Apply<C>,
  { replay, encode }: ReceiptHooks<C>,
  sidebar?: SidebarRequest,
) {
  const cutoff = advanceCommandRetention(tx, now);
  const revisions = createRevisions(actor, secret);
  const { read, save } = commandReceipts(tx, actor);
  const stored = (receipt: Receipt) => JSON.parse(receipt.outcome) as MobileCommandOutcome;
  const byId = new Map<string, C>();
  for (const command of batch.commands) if (!byId.has(command.id)) byId.set(command.id, command);
  const active = new Set<string>();
  const evaluated = new Map<string, { payloadHash: string; outcome: MobileCommandOutcome }>();
  let applied = false;
  let committedPreparation = false;

  function visit(command: C): MobileCommandOutcome {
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

  function evaluate(command: C, payloadHash: string): MobileCommandOutcome {
    const { id, dependsOn } = command;
    const issuedAt = commandTime(id);
    if (issuedAt <= cutoff) return refuse(id, "expired", "This edit is outside the command replay window.");
    const previous = read(id);
    if (previous && previous.payloadHash !== payloadHash) return reused(id);
    if (previous) {
      const outcome = stored(previous);
      if (outcome.outcome !== "blocked") {
        try {
          if (outcome.outcome === "applied" || outcome.outcome === "conflicted") {
            return replay?.(tx, actor, command, payloadHash, outcome) ?? outcome;
          }
          return outcome;
        } catch (error) {
          return outcomeForError(id, error);
        }
      }
    }

    if (!previous && issuedAt > now + MOBILE_COMMAND_FUTURE_MS) return refuse(id, "clock_skew", "Correct this device's clock before retrying.");
    const dependencies = new Map<string, Extract<MobileCommandOutcome, { outcome: "applied" }>>();
    let outcome: MobileCommandOutcome | undefined;
    for (const dependencyId of dependsOn) {
      let found = evaluated.get(dependencyId)?.outcome;
      if (!found) {
        const receipt = read(dependencyId);
        found = receipt && stored(receipt);
        const pending = byId.get(dependencyId);
        if ((!found || found.outcome === "blocked") && pending) found = visit(pending);
      }
      if (found?.outcome === "applied") {
        dependencies.set(dependencyId, found);
        continue;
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
        if (sidebar?.excessReorders.has(command)) throw invalidCommand(`A batch can reorder up to ${MOBILE_COMMAND_REORDER_IDS_MAX} sidebar IDs.`);
        // Expected service errors roll their writes back to this savepoint. Unexpected errors
        // abort the outer transaction, including all effects and receipts.
        const prepared = sidebar?.prepared;
        const preparation = prepared && Object.is(prepared.command, command) ? prepared.value : undefined;
        const result = tx.transaction((write) =>
          apply({ tx: write, actor, now, payloadHash, revisions, dependency: (id) => dependencies.get(id), request: sidebar?.request, preparation }, command),
        );
        outcome = { id, outcome: "applied", ...result };
        applied = true;
        if (preparation) committedPreparation = true;
      } catch (error) {
        outcome = outcomeForError(id, error);
      }
    }
    save(id, issuedAt, payloadHash, encode?.(command, outcome) ?? outcome);
    return outcome;
  }

  const outcomes: MobileCommandOutcome[] = [];
  let pending: PrepareSidebarCommand | undefined;
  try {
    for (const command of batch.commands) outcomes.push(visit(command));
  } catch (error) {
    if (!sidebar || !(error instanceof PrepareSidebarCommand)) throw error;
    // Commit the prerequisites before starting file I/O. Resuming the batch reads their receipts
    // and rechecks credentials, generation and resource access before using the staged files.
    pending = error;
  }
  return { result: { incarnation: actor.incarnation, outcomes }, applied, pending, committedPreparation };
}

export function createScopedCommandStore<C extends Command>(db: Db, secret: string, apply: Apply<C>, receipts: ReceiptHooks<C> = {}) {
  function execute(
    batch: Batch<C>,
    authorize: (tx: DbLike) => Session,
    now = Date.now(),
    input: readonly unknown[] = batch.commands,
    sidebar?: SidebarRequest,
  ) {
    const hashes = new Map(batch.commands.map((command, index) => [command, canonicalPayloadHash(input[index])]));
    return withoutTokenScope(() =>
      db.transaction(
        (tx) => {
          const actor = { ...authorize(tx), incarnation: batch.incarnation };
          assertCommandGeneration(tx, actor.incarnation);
          return applyBatch(tx, batch, actor, secret, hashes, now, apply, receipts, sidebar);
        },
        { behavior: "immediate" },
      ),
    );
  }

  return { execute, expire: (now = Date.now()) => db.transaction((tx) => advanceCommandRetention(tx, now), { behavior: "immediate" }) };
}

export function createCommandStore(db: Db, secret: string, action?: ActionHandler) {
  return createScopedCommandStore<MobileDeviceCommand>(db, secret, (ctx, command) => applyCommand(ctx, command, action));
}

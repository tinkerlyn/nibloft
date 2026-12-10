import { eq, sql } from "drizzle-orm";
import { createRowInput, t, type MobileCommandTarget, type MobilePersonalCommand } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { listProperties } from "../../databases.js";
import type { DbLike } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { HttpError, notFound, parseBody } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { requireDatabase } from "../../row-creation.js";
import { standardRowTemplate, withStandardRowCreation } from "../../standard-row-creation.js";
import { enqueueEffect } from "../commands/effects.js";
import type { CommandContext } from "../commands/handlers.js";
import { CommandConflict, commandTime, invalidCommand, type Actor } from "../commands/revisions.js";
import { deletedPersonalTarget } from "./targets.js";

type TimerCommand = Extract<MobilePersonalCommand, { type: `timer.${string}` }>;
type Value = MobileCommandTarget["fields"][string]["value"];

function timerService(app: FastifyInstance) {
  const handlers = app.plugins.mobileTimer();
  if (!handlers) throw notFound();
  return handlers;
}

function timerUser(tx: DbLike, userId: string) {
  return tx.select({ id: users.id, name: users.name, email: users.email, role: users.role }).from(users).where(eq(users.id, userId)).get()!;
}

export function readTimer(app: FastifyInstance, tx: DbLike, userId: string) {
  return { state: timerService(app).state(timerUser(tx, userId)) };
}

function logRecord(tx: DbLike, userId: string, id: string) {
  return tx.get<{ rowId: string; databaseId: string; inputHash: string }>(sql`
    SELECT row_id AS rowId, database_id AS databaseId, input_hash AS inputHash
    FROM mobile_personal_timer_logs WHERE user_id = ${userId} AND id = ${id}
  `);
}

export function checkTimerReplay(app: FastifyInstance, tx: DbLike, actor: Actor, command: TimerCommand) {
  timerService(app);
  if (command.type === "timer.log") {
    const record = logRecord(tx, actor.userId, command.payload.id);
    if (!record) throw deletedPersonalTarget();
    requireDatabase(tx, actor.userId, record.databaseId, "editor");
  }
}

type TimerLogCommand = Extract<TimerCommand, { type: "timer.log" }>;
type TimerLogPlan = ReturnType<typeof logPlan>;
export type TimerLogWrite = (tx: DbLike, plan: TimerLogPlan) => string;

function logPlan(app: FastifyInstance, tx: DbLike, userId: string, command: TimerLogCommand) {
  const handlers = timerService(app);
  const user = timerUser(tx, userId);
  const { title, values, trackerId, databaseId } = handlers.prepareLog(user, { ...command.payload.input, entryId: command.id }, (id) => {
    requireDatabase(tx, user.id, id, "editor");
    return listProperties(tx, id);
  });
  const row = { ...parseBody(createRowInput, { title, values }), userId, databaseId };
  return { row, trackerId, template: standardRowTemplate(tx, row).template?.id ?? null };
}

/** Stage files before S06 opens its transaction. The core decides whether the staged row is used. */
export async function withTimerLog<T>(
  app: FastifyInstance,
  userId: string,
  command: TimerLogCommand,
  run: (write?: TimerLogWrite) => { result: T; applied: boolean },
) {
  if (logRecord(app.db, userId, command.id) || command.id !== command.payload.id || Object.keys(command.base).length) return run();
  let invoked = false;
  try {
    const plan = logPlan(app, app.db, userId, command);
    const hash = canonicalPayloadHash(plan);
    return await withStandardRowCreation(app, plan.row, true, (write) => {
      invoked = true;
      let created = false;
      const value = run((tx, live) => {
        if (hash !== canonicalPayloadHash(live)) throw new HttpError(503, "busy", t("error.mobilePersonalReset"));
        const id = write(tx);
        created = true;
        return id;
      });
      return { value, created: created && value.applied };
    });
  } catch (error) {
    if (invoked || !(error instanceof HttpError) || error.statusCode >= 500) throw error;
    return run(() => {
      throw error;
    });
  }
}

export function applyTimer(app: FastifyInstance, { tx, actor, revisions }: CommandContext, command: TimerCommand, writeLog?: TimerLogWrite) {
  const { id, input } = command.payload;
  if (id !== command.id || Object.keys(command.base).length) throw invalidCommand();
  const handlers = timerService(app);
  const user = timerUser(tx, actor.userId);
  const target = (field: string, value: Value, clock = 0) =>
    revisions.project(id, 0, clock, new Map([[field, { value, hash: canonicalPayloadHash(value), clock }]])).snapshot();

  if (command.type !== "timer.log") {
    const stateInput = typeof input.state === "object" && input.state && !Array.isArray(input.state) ? input.state : {};
    try {
      const { state } = handlers.write(user, { ...input, state: { ...stateInput, writeId: id } }, command.type === "timer.start" ? "running" : "idle");
      enqueueEffect(tx, actor, id, { type: "personal_timer", userId: user.id, data: { kind: "state", rev: state.rev } });
      return target("state", state, state.rev);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "timer_conflict") throw error;
      const state = error.data?.state as { rev: number };
      throw new CommandConflict(target("state", state, state.rev));
    }
  }

  const inputHash = canonicalPayloadHash(input);
  const previous = logRecord(tx, user.id, id);
  if (previous) {
    requireDatabase(tx, user.id, previous.databaseId, "editor");
    if (previous.inputHash !== inputHash) throw invalidCommand(t("error.creationKeyReused"));
    return target("rowId", previous.rowId);
  }
  const plan = logPlan(app, tx, user.id, command);
  const {
    row: { databaseId },
    trackerId,
  } = plan;
  if (!writeLog) throw new HttpError(503, "busy", t("error.mobilePersonalReset"));
  const rowId = writeLog(tx, plan);
  tx.run(sql`
    INSERT INTO mobile_personal_timer_logs (user_id, id, row_id, database_id, input_hash, issued_at)
    VALUES (${user.id}, ${id}, ${rowId}, ${databaseId}, ${inputHash}, ${commandTime(id)})
  `);
  handlers.rememberLog(user, { entryId: id, rowId, databaseId, trackerId });
  enqueueEffect(tx, actor, id, { type: "personal_timer", userId: user.id, data: { kind: "log", trackerId } });
  return target("rowId", rowId);
}

import { and, eq, isNotNull, sql } from "drizzle-orm";
import {
  createRowInput,
  MOBILE_COMMAND_FUTURE_MS,
  mobileCommandIdSchema,
  readTimerRunKey,
  t,
  withStartingStatus,
  type CellValue,
  type MobileCommandTarget,
  type MobilePersonalCommand,
  type MobilePersonalTimer,
  type MobileTimerLogDestination,
  type MobileTimerPreferences,
  type MobileTimerState,
} from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { getRowPage, listProperties } from "../../databases.js";
import type { DbLike } from "../../db/index.js";
import { pages, users } from "../../db/schema.js";
import { HttpError, notFound, parseBody } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { getPageMeta } from "../../pages.js";
import { getChain, isTrashed } from "../../permissions.js";
import type { MobileTimerHandlers } from "../../plugins.js";
import { requirePlugins, withPluginRequest } from "../../plugin-policy.js";
import { workspaceScope } from "../../policy.js";
import { prepareRow, requireDatabase } from "../../row-creation.js";
import { standardRowTemplate, templateRowValues, withStandardRowCreation } from "../../standard-row-creation.js";
import { activeTeamRole } from "../../team-workspaces.js";
import { newOperation } from "../../change-context.js";
import { enqueueEffect } from "../commands/effects.js";
import type { CommandContext } from "../commands/handlers.js";
import { CommandConflict, commandTime, invalidCommand, type Actor, type createRevisions } from "../commands/revisions.js";
import { deletedPersonalTarget } from "./targets.js";

type TimerCommand = Extract<MobilePersonalCommand, { type: `timer.${string}` }>;
type TimerLogCommand = Extract<TimerCommand, { type: "timer.log" }>;
type TimerLogInput = { trackerId?: unknown; databaseId?: unknown; destination?: MobileTimerLogDestination; entryId: string };
type SavedTimerLog = { rowId: string; databaseId: string; workspaceId?: string | null; trackerId?: string | null; bound?: number };
type Value = MobileCommandTarget["fields"][string]["value"];
type Revisions = ReturnType<typeof createRevisions>;
type TimerWrite = Extract<TimerCommand, { type: "timer.prefs.set" | "timer.pause" | "timer.resume" }>;

function timerService(app: FastifyInstance, tx: DbLike, userId: string) {
  requirePlugins(tx, { kind: "account", id: userId });
  const handlers = app.plugins.mobileTimer(userId, tx);
  if (!handlers) throw notFound();
  return handlers;
}

function timerUser(tx: DbLike, userId: string) {
  return tx.select({ id: users.id, name: users.name, email: users.email, role: users.role }).from(users).where(eq(users.id, userId)).get()!;
}

export function readTimer(app: FastifyInstance, tx: DbLike, userId: string) {
  return { state: timerService(app, tx, userId).state(timerUser(tx, userId)) };
}

function timerTarget(revisions: Revisions, id: string, field: string, value: Value, clock = 0) {
  return revisions.project(id, 0, clock, new Map([[field, { value, hash: canonicalPayloadHash(value), clock }]]));
}

export function timerClocks(tx: DbLike, userId: string) {
  return (
    tx.get<{ prefsRev: number; stateRev: number }>(sql`
    SELECT prefs_rev AS prefsRev, state_rev AS stateRev FROM mobile_personal_timer_clocks WHERE user_id = ${userId}
  `) ?? { prefsRev: 0, stateRev: 0 }
  );
}

export function projectTimer(
  revisions: Revisions,
  handlers: MobileTimerHandlers,
  user: Parameters<MobileTimerHandlers["state"]>[0],
  prefsRev: number,
): MobilePersonalTimer {
  const prefs = handlers.preferences(user);
  const target = timerTarget(revisions, "timer", "prefs", prefs, prefsRev).snapshot();
  return { kind: "timer", id: "timer", pageId: null, target, value: { state: handlers.state(user), prefs } };
}

function logRecord(tx: DbLike, userId: string, id: string) {
  return tx.get<SavedTimerLog & { inputHash: string }>(sql`
    SELECT row_id AS rowId, database_id AS databaseId, workspace_id AS workspaceId, tracker_id AS trackerId,
           destination_bound AS bound, input_hash AS inputHash
    FROM mobile_personal_timer_logs WHERE user_id = ${userId} AND id = ${id}
  `);
}

const retargeted = () => new HttpError(409, "definition_edited", t("mobileTracker.logRetargeted"));

function requireTimerDatabase(tx: DbLike, userId: string, databaseId: string, workspaceId?: string | null, bound = false) {
  const { page } = requireDatabase(tx, userId, databaseId, "editor");
  if (workspaceId != null && page.workspaceId !== workspaceId) throw retargeted();
  const scope = workspaceScope(tx, page.workspaceId);
  if (bound && scope.kind === "team" && !activeTeamRole(tx, scope.id, userId)) throw notFound();
  requirePlugins(tx, scope, "timer");
}

function requireNativeDestination(
  tx: DbLike,
  handlers: MobileTimerHandlers,
  user: ReturnType<typeof timerUser>,
  input: TimerLogInput,
  destination: MobileTimerLogDestination,
) {
  if (destination.accountId !== user.id) throw notFound();
  if (input.databaseId !== undefined && input.databaseId !== destination.databaseId) throw retargeted();
  requireTimerDatabase(tx, user.id, destination.databaseId, destination.workspaceId, true);
  if (typeof input.trackerId !== "string") throw invalidCommand();
  if (handlers.trackerDatabase(user, input.trackerId) !== destination.databaseId) throw retargeted();
}

function checkSavedNativeLog(
  tx: DbLike,
  handlers: MobileTimerHandlers,
  user: ReturnType<typeof timerUser>,
  input: TimerLogInput,
  record: SavedTimerLog,
) {
  // An older device may reuse a run saved with a binding. Enforce the stored binding in that case too.
  const destination = input.destination ?? (
    record.bound === 1 && record.workspaceId
      ? { accountId: user.id, databaseId: record.databaseId, workspaceId: record.workspaceId }
      : undefined
  );
  if (!destination) {
    requireTimerDatabase(tx, user.id, record.databaseId, record.workspaceId);
    if (input.databaseId !== undefined && input.databaseId !== record.databaseId) throw retargeted();
    return;
  }

  requireNativeDestination(tx, handlers, user, input, destination);
  if (record.databaseId !== destination.databaseId || record.workspaceId !== destination.workspaceId || record.trackerId !== input.trackerId) {
    throw retargeted();
  }
  const row = getPageMeta(tx, record.rowId);
  if (row && (row.kind !== "row" || row.parentId !== record.databaseId || row.workspaceId !== destination.workspaceId)) throw retargeted();
}

export function checkTimerReplay(app: FastifyInstance, tx: DbLike, { userId }: Pick<Actor, "userId">, command: TimerCommand) {
  const handlers = timerService(app, tx, userId);
  if (command.type === "timer.log") {
    const record = logRecord(tx, userId, command.payload.id);
    if (!record) throw deletedPersonalTarget();
    checkSavedNativeLog(tx, handlers, timerUser(tx, userId), mobileLogInput(command), record);
  }
}

type TimerLogPlan = ReturnType<typeof logPlan>;
export type TimerLogWrite = (tx: DbLike, plan: TimerLogPlan) => string;

function logPlan(app: FastifyInstance, tx: DbLike, userId: string, input: TimerLogInput, mobile = false) {
  const handlers = timerService(app, tx, userId);
  const user = timerUser(tx, userId);
  if (mobile && input.destination) {
    requireNativeDestination(tx, handlers, user, input, input.destination);
  } else if (mobile && typeof input.trackerId === "string") {
    const databaseId = handlers.trackerDatabase(user, input.trackerId);
    if (!databaseId || !tx.select({ id: pages.id }).from(pages).where(eq(pages.id, databaseId)).get()) throw deletedPersonalTarget();
    if (isTrashed(getChain(tx, databaseId))) throw new HttpError(409, "target_trashed", t("error.notFound"));
    if (input.databaseId !== undefined && input.databaseId !== databaseId) {
      throw retargeted();
    }
  }
  const { title, values, trackerId, databaseId, entryId, reviewedProperties, reviewTitle } = handlers.prepareLog(user, input, (id) => {
    requireTimerDatabase(tx, userId, id);
    return listProperties(tx, id);
  });
  const row = { ...parseBody(createRowInput, { title, values }), userId, databaseId };
  const workspaceId = getPageMeta(tx, databaseId)!.workspaceId;
  return {
    row, entryId, trackerId, workspaceId, bound: input.destination ? 1 : 0,
    reviewedProperties, reviewTitle, template: standardRowTemplate(tx, row).template?.id ?? null,
  };
}

function mobileLogInput(command: TimerLogCommand) {
  return { ...command.payload.input, entryId: command.id };
}

function runRecord(tx: DbLike, userId: string, run: string | undefined) {
  return run ? logRecord(tx, userId, "run:" + run) : undefined;
}

function priorDeviceRun(app: FastifyInstance, tx: DbLike, user: ReturnType<typeof timerUser>, command: TimerLogCommand, run: string): SavedTimerLog | undefined {
  const saved = runRecord(tx, user.id, run);
  if (saved) return saved;
  const hint = mobileCommandIdSchema.safeParse(command.payload.input.previousEntryId).data;
  const historical = timerService(app, tx, user.id).findLog(user, command.id, run, hint);
  if (!historical) return;
  const otherRun = tx.get(sql`
    SELECT 1 FROM mobile_personal_timer_logs
    WHERE user_id = ${user.id} AND row_id = ${historical.rowId} AND id LIKE 'run:%' AND id <> ${"run:" + run}
    LIMIT 1
  `);
  if (!otherRun) {
    const recorded = logRecord(tx, user.id, historical.entryId) ?? logRecord(tx, user.id, "browser:" + historical.entryId);
    return recorded?.rowId === historical.rowId ? recorded : historical;
  }
}

type SavedLogState = "reused" | "trashed" | undefined;

function timerLogTarget(revisions: Revisions, id: string, record: { rowId: string; databaseId: string }, state: SavedLogState) {
  const fields: Record<string, Value> = state
    ? { rowId: record.rowId, reused: true, databaseId: record.databaseId, ...(state === "trashed" && { trashed: true }) }
    : { rowId: record.rowId };
  return revisions.project(id, 0, 0, new Map(Object.entries(fields).map(([field, value]) => [field, { value, hash: canonicalPayloadHash(value), clock: 0 }]))).snapshot();
}

function savedLogState(app: FastifyInstance, tx: DbLike, userId: string, command: TimerLogCommand, record: { rowId: string; databaseId: string }): SavedLogState {
  const trashed = tx.select({ id: pages.id }).from(pages).where(
    and(eq(pages.id, record.rowId), eq(pages.parentId, record.databaseId), eq(pages.kind, "row"), isNotNull(pages.deletedAt)),
  ).get();
  if (trashed) return "trashed";
  if (!matchesSavedLog(app, tx, userId, command, record)) return "reused";
}

function matchesSavedLog(app: FastifyInstance, tx: DbLike, userId: string, command: TimerLogCommand, record: { rowId: string; databaseId: string }) {
  const saved = getRowPage(tx, record.databaseId, record.rowId);
  if (!saved) return false;
  try {
    const { row, reviewedProperties, reviewTitle, template } = logPlan(app, tx, userId, mobileLogInput(command), true);
    if (row.databaseId !== record.databaseId) return false;
    const { databaseId } = row;
    const planned = prepareRow(tx, { ...row, id: record.rowId });
    const defaults = template ? tx.select({ props: pages.props }).from(pages).where(eq(pages.id, template)).get()?.props : undefined;
    const values = template ? templateRowValues(tx, userId, databaseId, planned, (defaults ?? null) as Record<string, CellValue> | null, planned.values) : withStartingStatus(planned.sent, planned.values);
    const stored = saved.props as Record<string, CellValue> | null;
    const unordered = new Set(planned.properties.filter(({ type }) => type === "multi_select" || type === "person" || type === "relation").map(({ id }) => id));
    const valueHash = (key: string, value: CellValue | undefined) =>
      canonicalPayloadHash(unordered.has(key) && Array.isArray(value) ? [...value].sort() : value ?? null);
    return (!reviewTitle || saved.title === (planned.title ?? row.title))
      && reviewedProperties.every((key) => valueHash(key, values[key]) === valueHash(key, stored?.[key]));
  } catch (error) {
    // A changed definition or missing column cannot undo a previously saved run.
    if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
    return false;
  }
}

function remember(tx: DbLike, userId: string, id: string, record: SavedTimerLog, inputHash: string, issuedAt: number) {
  const { rowId, databaseId, workspaceId = null, trackerId = null, bound = 0 } = record;
  tx.run(sql`
    INSERT INTO mobile_personal_timer_logs (user_id, id, row_id, database_id, input_hash, issued_at, workspace_id, tracker_id, destination_bound)
    VALUES (${userId}, ${id}, ${rowId}, ${databaseId}, ${inputHash}, ${issuedAt}, ${workspaceId}, ${trackerId}, ${bound})
  `);
}

export async function writeBrowserTimerLog(app: FastifyInstance, userId: string, body: unknown) {
  const input = body as { entryId: string; trackerId: string; destination?: MobileTimerLogDestination };
  const { db } = app;
  const destination = input.destination;
  const checkDestination = (tx: DbLike) => {
    if (!destination) return;
    if (destination.accountId !== userId) throw notFound();
    requireTimerDatabase(tx, userId, destination.databaseId, destination.workspaceId, true);
  };
  const boundPlan = (tx: DbLike) => {
    checkDestination(tx);
    if (destination && timerService(app, tx, userId).trackerDatabase(timerUser(tx, userId), input.trackerId) !== destination.databaseId) {
      throw retargeted();
    }
    return logPlan(app, tx, userId, input);
  };
  const run = readTimerRunKey(input.entryId, input.trackerId, true);
  const previous = (tx: DbLike) => {
    const handlers = timerService(app, tx, userId);
    const record = runRecord(tx, userId, run) ?? logRecord(tx, userId, "browser:" + input.entryId) ?? handlers.findLog(timerUser(tx, userId), input.entryId, run);
    if (!record) return;
    if (destination && record.databaseId !== destination.databaseId) throw retargeted();
    checkDestination(tx);
    requireTimerDatabase(tx, userId, record.databaseId);
    return { rowId: record.rowId, databaseId: record.databaseId };
  };
  const existing = previous(db);
  if (existing) return { rowId: existing.rowId };
  const plan = boundPlan(db);
  const change = newOperation("plugin", userId, { executor: { type: "plugin", id: "timer" } });
  const saved = await withPluginRequest("timer", () => withStandardRowCreation(app, plan.row, change, true, (write) =>
    db.transaction(
      (tx) => {
        const existing = previous(tx);
        if (existing) return { value: existing, created: false };
        if (canonicalPayloadHash(boundPlan(tx)) !== canonicalPayloadHash(plan)) {
          throw new HttpError(503, "busy", t("error.mobilePersonalReset"));
        }
        const rowId = write(tx);
        const {
          trackerId,
          row: { databaseId },
        } = plan;
        remember(tx, userId, run ? "run:" + run : "browser:" + input.entryId, { ...plan, rowId, databaseId }, "", Date.now());
        timerService(app, tx, userId).rememberLog(timerUser(tx, userId), { rowId, databaseId, trackerId, entryId: input.entryId });
        return { value: { rowId, databaseId }, created: true };
      },
      { behavior: "immediate" },
    ),
  ));
  void app.automations.drainRowCreations().catch((err) => app.log.warn({ err }, "Couldn't dispatch a Timer row creation"));
  db.transaction((tx) => {
    timerService(app, tx, userId);
    checkDestination(tx);
    requireTimerDatabase(tx, userId, saved.databaseId);
  });
  app.liveEvents.send(userId, { type: "plugin", pluginId: "timer", data: { kind: "log", trackerId: plan.trackerId } });
  return { rowId: saved.rowId };
}

/** Stage files before S06 opens its transaction. The core decides whether the staged row is used. */
export async function withTimerLog<T>(
  app: FastifyInstance,
  userId: string,
  command: TimerLogCommand,
  run: (write?: TimerLogWrite) => { result: T; applied: boolean },
) {
  if (command.id !== command.payload.id || Object.keys(command.base).length || logRecord(app.db, userId, command.id)) return run();
  let invoked = false;
  try {
    const runKey = readTimerRunKey(command.payload.input.runKey, command.payload.input.trackerId);
    if (runKey && priorDeviceRun(app, app.db, timerUser(app.db, userId), command, runKey)) {
      invoked = true;
      return run();
    }
    const plan = logPlan(app, app.db, userId, mobileLogInput(command), true);
    const hash = canonicalPayloadHash(plan);
    const change = newOperation("ipad", userId, { operationId: command.id, executor: { type: "plugin", id: "timer" } });
    return await withPluginRequest("timer", () => withStandardRowCreation(app, plan.row, change, true, (write) => {
      invoked = true;
      let created = false;
      const value = run((tx, live) => {
        if (hash !== canonicalPayloadHash(live)) throw new HttpError(503, "busy", t("error.mobilePersonalReset"));
        const id = write(tx);
        created = true;
        return id;
      });
      return { value, created: created && value.applied };
    }));
  } catch (error) {
    if (invoked || !(error instanceof HttpError) || error.statusCode >= 500) throw error;
    return run(() => {
      throw error;
    });
  }
}

function writeTimerState(ctx: CommandContext, id: string, write: () => { state: MobileTimerState }) {
  const { tx, actor, revisions } = ctx;
  try {
    const { state } = write();
    enqueueEffect(tx, actor, id, { type: "personal_timer", userId: actor.userId, data: { kind: "state", rev: state.rev } });
    return timerTarget(revisions, id, "state", state, state.rev).snapshot();
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== "timer_conflict") throw error;
    const state = error.data?.state as MobileTimerState;
    throw new CommandConflict(timerTarget(revisions, id, "state", state, state.rev).snapshot());
  }
}

function writeTimer(ctx: CommandContext, handlers: MobileTimerHandlers, user: ReturnType<typeof timerUser>, command: TimerWrite) {
  const { tx, actor, revisions, payloadHash, dependency, now } = ctx;
  const { id } = command;
  const previous = tx.get<{ hash: string; target: string }>(sql`
    SELECT input_hash AS hash, target FROM mobile_personal_timer_writes WHERE user_id = ${user.id} AND command_id = ${id}
  `);
  if (previous) {
    if (previous.hash !== payloadHash) throw new HttpError(409, "id_reused", t("error.commandIdReused"));
    return revisions.reissue(JSON.parse(previous.target) as MobileCommandTarget);
  }

  let target: MobileCommandTarget;
  if (command.type === "timer.prefs.set") {
    const prefsTarget = (prefs: MobileTimerPreferences) => timerTarget(revisions, "timer", "prefs", prefs, timerClocks(tx, user.id).prefsRev);
    const before = prefsTarget(handlers.preferences(user));
    const base = revisions.bases(command, dependency);
    revisions.compareFields(before, command, base, ["prefs"]);
    if (base.prefs !== before.fieldState("prefs").revision) throw new CommandConflict(before.snapshot());
    const { prefs, stateRev } = handlers.writePreferences(user, command.payload.input, { now, writeId: id });
    target = prefsTarget(prefs).snapshot();
    enqueueEffect(tx, actor, id, { type: "personal_timer", userId: user.id, data: { kind: "prefs" }, stateRev });
  } else {
    if (command.payload.id !== id || Object.keys(command.base).length) throw invalidCommand();
    const action = command.type === "timer.pause" ? "pause" : "resume";
    const elapsedMs = command.type === "timer.pause" ? command.payload.input.runningMs : command.payload.input.pausedMs;
    target = writeTimerState(ctx, id, () =>
      handlers.transition(user, { baseRev: command.payload.input.baseRev, action, elapsedMs, writeId: id, latestInstant: now + MOBILE_COMMAND_FUTURE_MS }),
    );
  }

  tx.run(sql`
    INSERT INTO mobile_personal_timer_writes (user_id, command_id, input_hash, target, issued_at)
    VALUES (${user.id}, ${id}, ${payloadHash}, ${JSON.stringify(target)}, ${commandTime(id)})
  `);
  return target;
}

export function applyTimer(app: FastifyInstance, ctx: CommandContext, command: TimerCommand, writeLog?: TimerLogWrite) {
  const { tx, actor, revisions } = ctx;
  const handlers = timerService(app, tx, actor.userId);
  const user = timerUser(tx, actor.userId);
  if (command.type === "timer.pause" || command.type === "timer.resume" || command.type === "timer.prefs.set") {
    return writeTimer(ctx, handlers, user, command);
  }

  const { id, input } = command.payload;
  if (id !== command.id || Object.keys(command.base).length) throw invalidCommand();

  if (command.type !== "timer.log") {
    const stateInput = typeof input.state === "object" && input.state && !Array.isArray(input.state) ? input.state : {};
    return writeTimerState(ctx, id, () =>
      handlers.write(
        user,
        { ...input, state: { ...stateInput, writeId: id } },
        command.type === "timer.start" ? "running" : "idle",
        ctx.now + MOBILE_COMMAND_FUTURE_MS,
      ),
    );
  }

  const inputHash = canonicalPayloadHash(input);
  const previous = logRecord(tx, user.id, id);
  if (previous) {
    checkSavedNativeLog(tx, handlers, user, mobileLogInput(command), previous);
    const state = previous.inputHash.startsWith("trashed:") ? "trashed" : previous.inputHash.startsWith("reused:") ? "reused" : undefined;
    if (previous.inputHash !== (state ? state + ":" + inputHash : inputHash)) throw invalidCommand(t("error.creationKeyReused"));
    return timerLogTarget(revisions, id, previous, state);
  }
  const run = readTimerRunKey(input.runKey, input.trackerId);
  if (input.runKey !== undefined && !run) throw invalidCommand();
  const priorRun = run && priorDeviceRun(app, tx, user, command, run);
  if (run && priorRun) {
    checkSavedNativeLog(tx, handlers, user, mobileLogInput(command), priorRun);
    const state = savedLogState(app, tx, user.id, command, priorRun);
    const record = { ...priorRun, bound: input.destination ? 1 : priorRun.bound };
    remember(tx, user.id, id, record, state ? state + ":" + inputHash : inputHash, commandTime(id));
    if (!runRecord(tx, user.id, run)) remember(tx, user.id, "run:" + run, record, "", ctx.now);
    return timerLogTarget(revisions, id, priorRun, state);
  }
  const plan = logPlan(app, tx, user.id, mobileLogInput(command), true);
  const {
    row: { databaseId },
    trackerId,
  } = plan;
  if (!writeLog) throw new HttpError(503, "busy", t("error.mobilePersonalReset"));
  const rowId = writeLog(tx, plan);
  const record = { ...plan, rowId, databaseId };
  remember(tx, user.id, id, record, inputHash, commandTime(id));
  if (run) remember(tx, user.id, "run:" + run, record, "", ctx.now);
  handlers.rememberLog(user, { entryId: id, rowId, databaseId, trackerId, runKey: run });
  enqueueEffect(tx, actor, id, { type: "personal_timer", userId: user.id, data: { kind: "log", trackerId } });
  return timerTarget(revisions, id, "rowId", rowId).snapshot();
}

import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { t } from "@nibloft/shared";
import { PRODUCT_MANAGEMENT } from "@nibloft/shared/trackers";
import { startSetupInput, type SetupKind, type SetupStepName, type TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { asc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import { audit } from "./audit.js";
import { requestChange } from "./change-context.js";
import type { DbLike } from "./db/index.js";
import { trackers, trackerSetups, workspaces } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { requestLocale, withLocale } from "./i18n.js";
import { newTracker } from "./new-tracker.js";
import { recordChanges } from "./row-changes.js";
import type { FeatureUse } from "./space-features.js";

/**
 * Sets a tracker up step by step and remembers what is done, so that a setup that was interrupted goes on where it was
 * (docs/TRACKER_CONTRACTS.md, "Setting up a tracker").
 *
 * What is created gets its id from the setup's and a name (`idIn`): doing a step again can't make a second one. Each step
 * is one transaction that also marks it done, and asks again whether the person may do it.
 */

/** What a step works with. */
export interface SetupWork<Answers> {
  app: FastifyInstance;
  workspaceId: string;
  /** Whoever started the setup or continues it: an owner of the space. Everything is done with their rights. */
  userId: string;
  answers: Answers;
  /** The id of something the setup creates, always the same for the same name. */
  id: (name: string) => string;
}

type Possible<Answers> = (db: DbLike, work: Pick<SetupWork<Answers>, "answers" | "id">) => boolean;

export type SetupStep<Answers> = { name: SetupStepName } & (
  | {
      /** All of the step, in one transaction. `t()` speaks the language of who started the setup. */
      write: (tx: DbLike, work: SetupWork<Answers>) => void;
      /** Whether it can be done at all, by this server and with what there is. If not, the setup is finished without the step and offers it later. */
      possible?: Possible<Answers>;
    }
  | {
      /** What can't wait inside a transaction, such as a change of a text that people have open. Done twice, it has to do nothing the second time. */
      run: (work: SetupWork<Answers>) => Promise<void>;
      possible?: Possible<Answers>;
    }
);

/** One way of setting up, by its `kind`. It has to give the same steps for the same answers. */
export interface SetupPlan<Answers> {
  /** What the tracker is called. */
  name: (answers: Answers) => string;
  /** Before anything is stored: what the answers name has to be there, and be theirs. */
  check?: (tx: DbLike, work: SetupWork<Answers>) => void;
  steps: (answers: Answers) => SetupStep<Answers>[];
  /** The database to open at the end. */
  opens: (work: Pick<SetupWork<Answers>, "answers" | "id">) => string;
}

/** The plans. To add one: its answers in `startSetupInput`, its steps in a file of its own, and a line here. */
const PLANS: { [Kind in SetupKind]: SetupPlan<Extract<z.output<typeof startSetupInput>, { kind: Kind }>["answers"]> } = { new: newTracker };
const planOf = (kind: SetupKind) => PLANS[kind] as SetupPlan<unknown>;

type Setup = typeof trackerSetups.$inferSelect;

/** The id of what a setup creates under a name, in the form of any other id. */
export function idIn(setupId: string, name: string): string {
  const hex = createHash("sha256").update(`${setupId}/${name}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
/** The tracker has this name in every plan: a setup is found by it. */
const TRACKER = "tracker";
export const trackerOfSetup = ({ id }: Pick<Setup, "id">) => idIn(id, TRACKER);

const read = (db: DbLike, id: string) => db.select().from(trackerSetups).where(eq(trackerSetups.id, id)).get();
/** In which space a setup is, for the question that comes before its routes. */
export const spaceOfSetup = (db: DbLike, id: string) =>
  db.select({ workspaceId: trackerSetups.workspaceId }).from(trackerSetups).where(eq(trackerSetups.id, id)).get()?.workspaceId;

/** The requests at work in this process: of two people who continue one setup, the second waits for the first, so that no step is done twice. */
const running = new WeakMap<FastifyInstance, Map<string, Promise<void>>>();
const runningIn = (app: FastifyInstance) => running.get(app) ?? running.set(app, new Map()).get(app)!;

const stepsOf = ({ kind, answers }: Setup) => planOf(kind).steps(answers);
const isPossible = (db: DbLike, { id, answers }: Setup, { possible }: SetupStep<unknown>) =>
  !possible || possible(db, { answers, id: (name) => idIn(id, name) });
/** Steps that were left open and can be done now. */
function offersOf(db: DbLike, setup: Setup) {
  const open = new Set(setup.steps.flatMap(({ name, state }) => (state === "open" ? [name] : [])));
  return open.size ? stepsOf(setup).filter((step) => open.has(step.name) && isPossible(db, setup, step)) : [];
}

function infoOf(app: FastifyInstance, setup: Setup): TrackerSetupInfo {
  const { id, kind, answers, steps, failed, createdAt } = setup;
  const plan = planOf(kind);
  const waiting = steps.some(({ state }) => state === "waiting");
  return {
    id,
    kind,
    name: plan.name(answers),
    state: runningIn(app).has(id) ? "running" : waiting ? "stopped" : "finished",
    steps,
    ...(failed && { failed }),
    offers: waiting ? [] : offersOf(app.db, setup).map(({ name }) => name),
    trackerId: trackerOfSetup(setup),
    opens: plan.opens({ answers, id: (name) => idIn(id, name) }),
    createdAt: createdAt.toISOString(),
  };
}

/** The setups of a space that somebody can still do something with: unfinished ones, and those with a step that can be done only now. */
export function setupsIn(app: FastifyInstance, workspaceId: string): TrackerSetupInfo[] {
  const { db } = app;
  const kept = new Set(
    db
      .select({ id: trackers.id })
      .from(trackers)
      .where(eq(trackers.workspaceId, workspaceId))
      .all()
      .map(({ id }) => id),
  );
  return db
    .select()
    .from(trackerSetups)
    .where(eq(trackerSetups.workspaceId, workspaceId))
    .orderBy(asc(trackerSetups.createdAt), trackerSetups.id)
    .all()
    .map((setup) => infoOf(app, setup))
    .filter(({ state, offers, trackerId }) => state !== "finished" || (offers.length > 0 && kept.has(trackerId)));
}

/** Who works on a setup, and as part of which change. */
interface By {
  app: FastifyInstance;
  use: Pick<FeatureUse, "userId" | "workspaceId">;
  req: FastifyRequest;
}
const workOf = ({ app, use }: By, setup: Pick<Setup, "id" | "answers">): SetupWork<unknown> => ({
  app,
  workspaceId: use.workspaceId,
  userId: use.userId,
  answers: setup.answers,
  id: (name) => idIn(setup.id, name),
});
const mayDo = ({ app, use }: By, tx: DbLike) => app.spaceFeatures.requireSpace(tx, use.userId, PRODUCT_MANAGEMENT, use.workspaceId, "full");

/** Starts a setup and does all of it. One that is there already goes on. */
export async function startSetup(by: By, { id, kind, answers }: z.output<typeof startSetupInput>): Promise<TrackerSetupInfo> {
  const { app, use, req } = by;
  app.db.transaction(
    (tx) => {
      mayDo(by, tx);
      const there = read(tx, id);
      if (there?.workspaceId === use.workspaceId) return;
      if (there) throw notFound();
      const plan = planOf(kind);
      plan.check?.(tx, workOf(by, { id, answers }));
      const steps = plan.steps(answers).map(({ name }) => ({ name, state: "waiting" as const }));
      tx.insert(trackerSetups)
        .values({ id, workspaceId: use.workspaceId, kind, answers, locale: requestLocale(req), steps })
        .run();
      const space = tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, use.workspaceId)).get()!;
      const target = { type: "workspace" as const, id: use.workspaceId, label: space.name };
      audit(tx, req, { action: "workspace.feature_set", target, details: { feature: PRODUCT_MANAGEMENT, tracker: "set_up" } }, { atomic: true });
    },
    { behavior: "immediate" },
  );
  return continueSetup(by, id);
}

/** Does what is left of a setup. It answers also when a step fails: what failed is in the answer, and is kept. */
export async function continueSetup(by: By, id: string): Promise<TrackerSetupInfo> {
  const { app } = by;
  const atWork = runningIn(app);
  // Somebody else's request may be at it: what it leaves undone is then tried with the rights of this one.
  for (let other; (other = atWork.get(id));) await other.catch(() => {});
  const work = doSteps(by, id).finally(() => atWork.delete(id));
  atWork.set(id, work);
  await work;
  const setup = read(app.db, id);
  if (!setup) throw notFound();
  return infoOf(app, setup);
}

/** Forgets a setup. What it has created stays, as the person's own. */
export function forgetSetup({ app, ...rest }: By, id: string) {
  app.db.transaction(
    (tx) => {
      mayDo({ app, ...rest }, tx);
      if (spaceOfSetup(tx, id) !== rest.use.workspaceId) throw notFound();
      tx.delete(trackerSetups).where(eq(trackerSetups.id, id)).run();
    },
    { behavior: "immediate" },
  );
}

const nextStep = (db: DbLike, setup: Setup) => {
  const waiting = setup.steps.find(({ state }) => state === "waiting");
  return waiting
    ? { name: waiting.name, step: stepsOf(setup).find(({ name }) => name === waiting.name) }
    : offersOf(db, setup).map((step) => ({ name: step.name, step }))[0];
};

async function doSteps(by: By, id: string) {
  const { app, req } = by;
  for (;;) {
    const setup = read(app.db, id);
    const next = setup && nextStep(app.db, setup);
    if (!next) return;
    try {
      await withLocale(setup.locale, () => doStep(by, setup, next.name, next.step));
    } catch (error) {
      if (error instanceof Refused) throw notFound();
      if (!(error instanceof HttpError)) req.log.error({ err: error, setup: id, step: next.name }, "A step of a tracker setup failed");
      // "Not found" is what every refusal says: here it is about something the setup made, which is gone.
      const message =
        !(error instanceof HttpError) || error.statusCode >= 500 ? t("trackerSetup.failed") : error.statusCode === 404 ? t("trackerSetup.gone") : error.message;
      app.db
        .update(trackerSetups)
        .set({ failed: { step: next.name, message } })
        .where(eq(trackerSetups.id, id))
        .run();
      return;
    }
    // Other requests have their turn between two steps.
    await setImmediate();
  }
}

/** They may not go on with it, which is another thing than a step that fails. */
class Refused extends Error {}

/** Marks a step in the transaction that did it. Nothing happens if the setup was forgotten meanwhile. */
function mark(by: By, id: string, name: SetupStepName, state: "done" | "open", write?: (tx: DbLike) => void) {
  by.app.db.transaction(
    (tx) => {
      try {
        mayDo(by, tx);
      } catch {
        throw new Refused();
      }
      const setup = read(tx, id);
      if (!setup) return;
      write?.(tx);
      const steps = setup.steps.map((step) => (step.name === name ? { ...step, state } : step));
      tx.update(trackerSetups).set({ steps, failed: null }).where(eq(trackerSetups.id, id)).run();
    },
    { behavior: "immediate" },
  );
}

async function doStep(by: By, setup: Setup, name: SetupStepName, step: SetupStep<unknown> | undefined) {
  if (!step) throw new Error(`The plan "${setup.kind}" has no step "${name}"`);
  if (!isPossible(by.app.db, setup, step)) return mark(by, setup.id, name, "open");
  const work = workOf(by, setup);
  if ("write" in step) return mark(by, setup.id, name, "done", (tx) => recordChanges(tx, requestChange(by.req), () => step.write(tx, work)));
  // Asked before as well: this work can't be undone with the transaction that marks it.
  try {
    mayDo(by, by.app.db);
  } catch {
    throw new Refused();
  }
  await step.run(work);
  mark(by, setup.id, name, "done");
}

import { AsyncLocalStorage } from "node:async_hooks";
import type { ChangeContext } from "@nibloft/shared/row-events";

/**
 * How far from a person what a handler of events writes is (event-handlers.ts). Kept here and not left to the handler: one
 * that forgot to say it would go on forever with what it writes itself. A module of its own, as both the change record and
 * the events need it.
 */

type Step = Pick<ChangeContext, "depth" | "causeId">;

const reacting = new AsyncLocalStorage<Step>();

/** All that `run` writes, also through requests to the server's own API and after a wait, is at least this far away. */
export const whileReacting = <T>(step: Step, run: () => T): T => reacting.run(step, run);

/** One further than the event, with the line of the change record it is about. */
export const stepAfter = (depth: number, causeId: number | null): Step => ({ depth: Math.min(depth + 1, 100), causeId });

/** The same, or if a handler is running, no nearer to the person than that. */
export function atLeastAsFar<T extends Step>(context: T): T {
  const step = reacting.getStore();
  if (!step || context.depth >= step.depth) return context;
  return { ...context, depth: step.depth, causeId: context.causeId ?? step.causeId };
}

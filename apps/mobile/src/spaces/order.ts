import { ConnectionError } from "../connection/errors";
import { MOBILE_COMMAND_REORDER_IDS_MAX, type MobileDiscovery } from "../reuse/contracts";
import type { SpaceCatalog } from "../sync/types";

type Operations = MobileDiscovery["operations"];
export const supportsSpaceList = (operations?: Operations) => operations?.catalog?.snapshot === true;
export const supportsSpaceOrder = (operations?: Operations) => supportsSpaceList(operations) && operations?.commands?.sidebar === true;

export type OrderContext = {
  account: string;
  online: boolean;
  guest: boolean;
  operations?: Operations;
};
type Block = "guest" | "unavailable" | "offline" | "changed" | "limit" | "boundary";
type OrderNotice = Block | "saved" | "savedPendingRefresh" | "clockSkew" | "refused" | "readFailed" | "notObserved" | "uncertain";
type SpaceMove = { account: string; before: SpaceCatalog; ids: string[] };
type PendingCheck = { move: SpaceMove; applied?: true };
export type OrderResult = { notice: OrderNotice; check?: PendingCheck };

export function spaceOrderBlock(context: OrderContext, catalog?: SpaceCatalog): Block | undefined {
  if (context.guest) return "guest";
  if (!supportsSpaceOrder(context.operations)) return "unavailable";
  if (!context.online) return "offline";
  if (!catalog || catalog.reset) return "changed";
  if (catalog.spaces.length > MOBILE_COMMAND_REORDER_IDS_MAX) return "limit";
}

export class SpaceOrderBlocked extends Error {
  constructor(readonly reason: Block) {
    super(reason);
  }
}

function sameScope(a: SpaceCatalog, b: SpaceCatalog) {
  return a.session === b.session && a.generation === b.generation && !b.reset;
}

function orderMatches(catalog: SpaceCatalog, ids: string[]) {
  // A new space can appear while a reply is in flight. Compare the spaces named
  // in the request, in order, and require every one of them to still be visible.
  const requested = new Set(ids);
  const observed = catalog.spaces.map(({ id }) => id).filter((id) => requested.has(id));
  return observed.length === ids.length && observed.every((id, index) => id === ids[index]);
}

export function prepareSpaceMove(context: OrderContext, before: SpaceCatalog | undefined, id: string, offset: -1 | 1): SpaceMove {
  const block = spaceOrderBlock(context, before);
  if (block || !before) throw new SpaceOrderBlocked(block ?? "changed");
  const ids = before.spaces.map(({ id }) => id);
  const from = ids.indexOf(id);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= ids.length) throw new SpaceOrderBlocked("boundary");
  [ids[from], ids[to]] = [ids[to]!, ids[from]!];
  return { account: context.account, before, ids };
}

type OrderTransport = {
  context: () => OrderContext;
  read: () => Promise<SpaceCatalog | undefined>;
  refresh: () => Promise<SpaceCatalog>;
  send: (ids: string[], catalog: SpaceCatalog, signal: AbortSignal, guard: () => Promise<void>) => Promise<{ outcome: string; reason?: string }>;
};

export function createSpaceOrder({ context, read, refresh, send }: OrderTransport) {
  const checkActive = (move: SpaceMove, signal: AbortSignal) => {
    if (signal.aborted || context().account !== move.account) throw new SpaceOrderBlocked("changed");
  };

  function check(move: SpaceMove, current: SpaceCatalog | undefined, signal: AbortSignal) {
    checkActive(move, signal);
    const block = spaceOrderBlock(context(), current);
    if (block || !current) throw new SpaceOrderBlocked(block ?? "changed");
    if (
      !sameScope(move.before, current) ||
      current.spaces.length !== move.before.spaces.length ||
      current.spaces.some(({ id, role }, i) => id !== move.before.spaces[i]?.id || role !== move.before.spaces[i]?.role)
    )
      throw new SpaceOrderBlocked("changed");
  }

  // Only a new read can confirm the current order after a send. A cached read
  // returned during a server retry window cannot resolve an uncertain reply.
  async function reconcile(check: PendingCheck, signal: AbortSignal): Promise<OrderResult> {
    const { move, applied } = check;
    const pending: OrderResult = { notice: applied ? "savedPendingRefresh" : "uncertain", check };
    try {
      checkActive(move, signal);
      const current = await refresh();
      checkActive(move, signal);
      if (!sameScope(move.before, current)) return { notice: "changed" };
      if (current.refreshDeferred) return pending;
      return { notice: orderMatches(current, move.ids) ? "saved" : applied ? "changed" : "notObserved" };
    } catch (error) {
      return error instanceof SpaceOrderBlocked ? { notice: error.reason } : pending;
    }
  }

  return {
    reconcile,
    async run(move: SpaceMove, signal: AbortSignal): Promise<OrderResult> {
      let dispatched = false;
      try {
        check(move, await read(), signal);
        const current = await refresh();
        check(move, current, signal);
        if (current.refreshDeferred) return { notice: "readFailed" };
        const result = await send(move.ids, move.before, signal, async () => {
          check(move, await read(), signal);
          dispatched = true;
        });
        if (result.outcome === "applied") return reconcile({ move, applied: true }, signal);
        // A refusal may be the first indication of a changed scope.
        await refresh().catch(() => undefined);
        return { notice: result.reason === "clock_skew" ? "clockSkew" : "refused" };
      } catch (error) {
        if (error instanceof SpaceOrderBlocked) {
          if (dispatched) return reconcile({ move }, signal);
          return { notice: error.reason };
        }
        if (!dispatched) return { notice: "readFailed" };
        if (
          error instanceof ConnectionError &&
          error.details.status !== undefined &&
          error.details.status < 500 &&
          !["mobile_generation_changed", "commands_reset"].includes(error.details.serverCode ?? "")
        ) {
          await refresh().catch(() => undefined);
          return { notice: error.details.serverCode === "clock_skew" ? "clockSkew" : "refused" };
        }
        if (error instanceof ConnectionError && error.details.delivery === "unsent") return { notice: "readFailed" };
        return reconcile({ move }, signal);
      }
    },
  };
}

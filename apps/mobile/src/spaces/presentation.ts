import type { AccountConnection } from "../connection/types";
import type { SpaceCatalog, SpaceFrame } from "../sync/types";
import type { spaceOrderBlock } from "./order";

export function spaceManagement(space: SpaceFrame) {
  const owner = space.role === "owner";
  const shared = space.kind === "shared";
  return { rename: owner && shared, icon: owner, delete: owner && shared, leave: shared, members: shared };
}

export function guestView(guest: boolean | undefined, catalog?: SpaceCatalog) {
  return guest ?? (!!catalog && !catalog.spaces.some((space) => space.kind === "personal"));
}

export function catalogDate(catalog?: SpaceCatalog) {
  if (!catalog) return undefined;
  return catalog.readAt === undefined ? "unknown" : catalog.readAt;
}

export function visibleSpaceCatalog<T>(
  enabled: boolean,
  account: string,
  engine: T | undefined,
  snapshot?: { account: string; engine: T; catalog?: SpaceCatalog },
) {
  return enabled && snapshot?.account === account && snapshot.engine === engine ? snapshot.catalog : undefined;
}

export function moveDisabledReason(block: ReturnType<typeof spaceOrderBlock>, pending: boolean, busy: boolean, destination: number, count: number) {
  if (block) return block;
  if (busy) return "busy";
  if (pending) return "pending";
  if (destination < 0 || destination >= count) return "edge";
}

export function showAccountSpaces(account?: AccountConnection): account is AccountConnection {
  return !!account && ["online", "offline", "connecting"].includes(account.state) && !account.recoveryPending && !account.deletionIntent;
}

import { useSyncExternalStore } from "react";
import { dispatchLink } from "../connection/links";
import { accountKey, type AccountIdentity, type ConnectionSnapshot } from "../connection/types";
import type { Destination } from "./protocol";
import type { TapFailure } from "./delivery";

type OpenTarget = { account: AccountIdentity; destination: Pick<Destination, "pageId"> };
let target: OpenTarget | undefined;
let notice: { failure: TapFailure; account?: AccountIdentity } | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish() {
  for (const listener of listeners) listener();
}

export function acceptsNotificationLink(account: AccountIdentity, destination: Pick<Destination, "pageId">, snapshot: ConnectionSnapshot) {
  const available = snapshot.accounts.filter(
    ({ state, recoveryPending, deletionIntent }) =>
      (state === "online" || state === "offline" || state === "connecting") && !recoveryPending && !deletionIntent,
  );
  const dispatched = dispatchLink(account.issuer + "/page/" + encodeURIComponent(destination.pageId), snapshot.profiles, available);
  const candidates = dispatched.kind === "account" ? [dispatched.account] : dispatched.kind === "ambiguous" ? dispatched.accounts : [];
  return candidates.some((candidate) => accountKey(candidate) === accountKey(account));
}

export function queueNotificationTarget(next: OpenTarget) {
  target = next;
  publish();
}
export function clearNotificationTarget(opened: OpenTarget) {
  if (target === opened) {
    target = undefined;
    publish();
  }
}
export function setNotificationNotice(next?: typeof notice) {
  notice = next;
  publish();
}
export const useNotificationTarget = () => useSyncExternalStore(subscribe, () => target);
export const useNotificationNotice = () => useSyncExternalStore(subscribe, () => notice);

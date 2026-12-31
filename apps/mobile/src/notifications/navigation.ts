import { useSyncExternalStore } from "react";
import { dispatchLink } from "../connection/links";
import { accountKey, type AccountConnection, type AccountIdentity, type ConnectionSnapshot } from "../connection/types";
import type { Destination } from "./protocol";
import type { TapFailure } from "./delivery";
import type { NoticeTarget } from "../notices/model";

/** What opens the app: the page of a notification, a notice in the inbox, or an item by the address with its key (/item/WEB-12). */
type OpenTarget = { account: AccountIdentity; destination: Pick<Destination, "pageId"> | { notice: NoticeTarget } | { item: string } };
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

export type NavigationGuard = (proceed: () => void) => void;

// AccountNavigation calls select(tap.account) and queues the page synchronously.
// Hold that exact tap out of the shared store until the originating window agrees
// to switch accounts. A cancelled decision drops both actions together.
const selections = new WeakMap<AccountIdentity, { page?: OpenTarget }>();
export function requestAccountChange(currentKey: string | undefined, identity: AccountIdentity, select: () => void, guard?: NavigationGuard | null) {
  if (!guard || currentKey === accountKey(identity)) return select();
  const selection: { page?: OpenTarget } = {};
  selections.set(identity, selection);
  const release = () => {
    if (selections.get(identity) === selection) selections.delete(identity);
  };
  queueMicrotask(release);
  guard(() => {
    release();
    select();
    if (selection.page) publishTarget(selection.page);
  });
}

function publishTarget(next: OpenTarget) {
  target = next;
  publish();
}
export function queueNotificationTarget(next: OpenTarget) {
  const selection = selections.get(next.account);
  if (selection) selection.page = next;
  else publishTarget(next);
}
export function openNotificationTarget(
  next: OpenTarget | undefined,
  account: AccountConnection,
  focused: boolean,
  closeSheet: () => void,
  goToPage: (pageId: string) => void,
  beforeOpen?: NavigationGuard,
  openItem?: (address: string) => void,
  openNotice?: (target: NoticeTarget) => void,
) {
  if (!focused || !next || accountKey(next.account) !== accountKey(account.identity) || account.recoveryPending || account.deletionIntent) return;
  // Claim the tap once. Keeping a draft must not reopen the prompt on the next render.
  clearNotificationTarget(next);
  const open = () => {
    closeSheet();
    if ("item" in next.destination) openItem?.(next.destination.item);
    else if ("notice" in next.destination) openNotice?.(next.destination.notice);
    else goToPage(next.destination.pageId);
  };
  if (beforeOpen) beforeOpen(open);
  else open();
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

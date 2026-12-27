import { sessionStamp } from "./session-change";
import { randomId } from "./browser";

export type Clock = { monotonic: number; wall: number };
export const authorizationClock = (): Clock => ({ monotonic: performance.now(), wall: Date.now() });

function timestamp(value: string | null) {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

export function elapsed(start: Clock, end: Clock) {
  const monotonic = end.monotonic - start.monotonic;
  const wall = end.wall - start.wall;
  if (monotonic < 0 || wall < 0 || !Number.isFinite(monotonic + wall)) return Infinity;
  // Some browser monotonic clocks stop during OS sleep. Count the greater elapsed time.
  return Math.max(monotonic, wall);
}

export function deadlineFromHeaders(headers: Headers, sent: Clock, received: Clock) {
  const server = timestamp(headers.get("Nibloft-Server-Time"));
  const until = timestamp(headers.get("Nibloft-Offline-Authorized-Until"));
  if (server === undefined || until === undefined) return undefined;
  return { received, observed: received, remaining: until - server - elapsed(sent, received) };
}

type Deadline = NonNullable<ReturnType<typeof deadlineFromHeaders>>;
type Access = { kind: "bounded"; deadline: Deadline } | { kind: "legacy" | "online" | "locked" | "unknown" | "unavailable" };
type PolicyRead = "unsupported" | "unavailable" | { headers: Headers; sent: Clock; received: Clock };
interface PageAccess {
  workspaceId: string;
  editable: boolean;
  shared: boolean;
  canUnlock?: boolean;
}

interface SessionAccess {
  accountId: string;
  stamp: string;
  managed: boolean;
  account: Access;
  workspaces: Map<string, Access>;
  pages: Map<string, PageAccess>;
  deniedPages: Set<string>;
  deniedWorkspaces: Set<string>;
  deniedEdits: Set<string>;
  observedLosses: Map<string, Map<string, string>>;
  workspaceDenialVersions: Map<string, number>;
}

let session: SessionAccess | undefined;
const listeners = new Set<() => void>();
/** `lockedId`: this page or file was locked, and nothing was lost. Without it, what the fence is for is gone. */
type FenceListener = (lockedId?: string) => void;
const fences = new Set<{ listen: FenceListener; ids: readonly (string | undefined)[] }>();
const lossListeners = new Set<(ids: readonly string[]) => void>();
const lockListeners = new Set<(id: string) => void>();
/** Pages and files on screen, each with the pages it is reached through: losing one of those takes it away too. */
const openResources = new Set<{ id: string; above: readonly string[] }>();
let splitViews = 0;
/** What this tab lost on its own since the last fence, with the number of the loss. */
const losses = new Map<string, number>();
let lossCount = 0;
/** How many times this tab saw each page or file locked. */
const locks = new Map<string, number>();
let generation = 0;
let continuity = 0;
let version = 0;
let timer: ReturnType<typeof setTimeout>;
let online = true;
const current = () => (session?.stamp === sessionStamp() ? session : undefined);
export const authorizationVersion = () => version;
/** Goes up when everything asked for or shown before is void: the account, a workspace or the open page was lost. */
export const authorizationGeneration = () => generation;
/** Also changes when one of these pages, databases, synced blocks or files was lost on its own. */
export const resourceGeneration = (...ids: (string | undefined)[]) =>
  `${generation}:${Math.max(0, ...ids.map((id) => (id === undefined ? 0 : (losses.get(id) ?? 0))))}`;
/** Changes with every loss, whichever resource it is. */
export const lossGeneration = () => `${generation}:${lossCount}`;
/** Follow with a call at the end of a read: the resources lost on their own in the meantime. */
export function watchLosses() {
  const before = lossCount;
  return () => (lossCount === before ? [] : [...losses].flatMap(([id, at]) => (at > before ? [id] : [])));
}
/** Changes when one of these was locked: an earlier answer still counts for reading it, and no longer for editing it. */
export const lockGeneration = (...ids: (string | undefined)[]) => ids.reduce((sum, id) => sum + (locks.get(id ?? "") ?? 0), 0);
export const authorizationContinuity = () => continuity;
export const subscribeAuthorization = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
/** Called when the whole app is fenced, and when one of `ids` is lost on its own or locked. */
export const subscribeAuthorizationFence = (listener: FenceListener, ...ids: (string | undefined)[]) => {
  const fence = { listen: listener, ids };
  fences.add(fence);
  return () => {
    fences.delete(fence);
  };
};
/** Called with the resources lost on their own, while the rest of the app stays as it is. */
export const subscribeResourceLoss = (listener: (ids: readonly string[]) => void) => {
  lossListeners.add(listener);
  return () => {
    lossListeners.delete(listener);
  };
};

/** Called with a page or file that was locked, or that can be edited again. */
export const subscribePageLock = (listener: (id: string) => void) => {
  lockListeners.add(listener);
  return () => {
    lockListeners.delete(listener);
  };
};

/** Says that a page or a file is open, until the returned function is called. */
export function holdOpenResource(id: string, above: readonly string[]) {
  const open = { id, above };
  openResources.add(open);
  return () => {
    openResources.delete(open);
  };
}

/** While two places are side by side, losing the one doesn't restart the other. */
export function holdSplitView() {
  splitViews++;
  return () => {
    splitViews--;
  };
}

/**
 * Pages, databases, synced blocks or files were lost. An open page that is one of them, or lies below one, is lost with
 * them: that fences the whole app, or only that page while another place is open beside it. Anything else is fenced
 * alone, and the open page goes on.
 */
function resourcesLost(ids: readonly string[]) {
  const taken = [...openResources].filter(({ id, above }) => ids.includes(id) || above.some((page) => ids.includes(page)));
  if (taken.length && !splitViews) return changed(true, false);
  const lost = [...new Set([...ids, ...taken.map(({ id }) => id)])];
  lossCount++;
  for (const id of lost) losses.set(id, lossCount);
  for (const fence of [...fences]) if (fence.ids.some((id) => id !== undefined && lost.includes(id))) fence.listen();
  lossListeners.forEach((listen) => listen(lost));
  changed();
}

/**
 * A page or file was locked: who could edit it goes on reading it where they are, and may unlock it. Only the work on it
 * stops (its fences). Nothing asked for or shown before is void, so no generation moves and no loss is announced.
 */
function pageLocked(id: string) {
  locks.set(id, lockGeneration(id) + 1);
  for (const fence of [...fences]) if (fence.ids.includes(id)) fence.listen(id);
  lockChanged(id);
}

function lockChanged(id: string) {
  lockListeners.forEach((listen) => listen(id));
  changed();
}

function changed(fence = false, clearPages = true) {
  if (fence) {
    generation++;
    losses.clear();
    if (clearPages) session?.pages.clear();
    fences.forEach(({ listen }) => listen());
  }
  version++;
  listeners.forEach((listen) => listen());
  schedule();
}

const legacyKey = (id: string) => `nibloft-offline-legacy:${id}`;
function legacyMarker(id: string) {
  try {
    return localStorage.getItem(legacyKey(id));
  } catch {
    return null;
  }
}

function rememberMode(id: string, value: string) {
  try {
    localStorage.setItem(legacyKey(id), value);
  } catch {
    // A restart without proof will require an online read.
  }
}

const managedKey = (id: string) => `nibloft-offline-managed:${id}`;
function hasManagedMode(id: string) {
  try {
    return localStorage.getItem(managedKey(id)) === "1" || legacyMarker(id) === "managed";
  } catch {
    return false;
  }
}

function rememberManaged(owner: SessionAccess) {
  owner.managed = true;
  try {
    localStorage.setItem(managedKey(owner.accountId), "1");
    // Older tabs also need to stop using offline compatibility mode as soon as enforcement is observed.
    rememberMode(owner.accountId, "managed");
  } catch {
    // The active tab continues to enforce its access decisions.
  }
}

const pageDenialKey = (accountId: string) => `nibloft-offline-denied-pages:${accountId}`;
const workspaceDenialKey = (accountId: string) => `nibloft-offline-denied-workspaces:${accountId}`;
const editDenialKey = (accountId: string) => `nibloft-offline-denied-edits:${accountId}`;

/** `locked`: only editing was lost, to a lock. Tabs of an older version ignore it, and fence as for a lost role. */
type AccessLoss = { revision: string; denied: boolean; locked?: boolean };
function readLosses(key: string) {
  const losses = new Map<string, AccessLoss>();
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(ids)) {
      for (const id of ids) if (typeof id === "string") losses.set(id, { revision: "", denied: true });
    } else if (ids && typeof ids === "object") {
      for (const [id, loss] of Object.entries(ids)) {
        if (typeof loss?.revision === "string" && typeof loss.denied === "boolean") losses.set(id, loss);
      }
    }
  } catch {
    // Keep the access decisions made in this tab.
  }
  return losses;
}

function rememberDenial(owner: SessionAccess, key: string, id: string, denied: boolean, locked = false) {
  try {
    const losses = readLosses(key);
    const previous = losses.get(id);
    if (!denied && !previous) return;
    const revision = denied ? randomId() : previous!.revision;
    losses.set(id, { revision, denied, ...((denied ? locked : previous!.locked) && { locked: true }) });
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(losses)));
    owner.observedLosses.get(key)?.set(id, revision);
  } catch {
    // The active tab continues to enforce its access-loss decisions.
  }
}

/** The losses other tabs have seen: whether a workspace is among them, the pages, and those that were only locked. */
function updateObservedLosses(owner: SessionAccess, initial = false) {
  let workspaceLost = false;
  const pagesLost: string[] = [];
  const pagesLocked: string[] = [];
  for (const [key, denied] of [
    [pageDenialKey(owner.accountId), owner.deniedPages],
    [workspaceDenialKey(owner.accountId), owner.deniedWorkspaces],
    [editDenialKey(owner.accountId), owner.deniedEdits],
  ] as const) {
    const observed = owner.observedLosses.get(key) ?? new Map<string, string>();
    owner.observedLosses.set(key, observed);
    for (const [id, loss] of readLosses(key)) {
      if (observed.get(id) === loss.revision) continue;
      observed.set(id, loss.revision);
      if (initial && !loss.denied) continue;
      // Another tab can already have restored access. This tab still needs its own fresh grant.
      denied.add(id);
      if (denied === owner.deniedWorkspaces) {
        owner.workspaceDenialVersions.set(id, (owner.workspaceDenialVersions.get(id) ?? 0) + 1);
        owner.workspaces.set(id, { kind: "unavailable" });
        for (const [pageId, page] of owner.pages) if (page.workspaceId === id) owner.pages.delete(pageId);
        workspaceLost = true;
      } else if (loss.locked && denied === owner.deniedEdits) {
        const page = owner.pages.get(id);
        if (page) owner.pages.set(id, { ...page, editable: false, canUnlock: page.editable || page.canUnlock });
        pagesLocked.push(id);
      } else {
        owner.pages.delete(id);
        pagesLost.push(id);
      }
    }
  }
  return { workspaceLost, pagesLost, pagesLocked };
}

const observedInstances = new Map<string, string>();

/** When discovery supplies an instance ID, retain the original binding even if the origin is reused. */
export function confirmOfflineInstance(accountId: string, instanceId: string | undefined) {
  const owner = current();
  if (!owner || owner.accountId !== accountId) return false;
  const key = `nibloft-offline-instance:${accountId}`;
  let known = observedInstances.get(key);
  try {
    known = localStorage.getItem(key) ?? known;
    if (!known && instanceId) localStorage.setItem(key, instanceId);
  } catch {
    // The active tab still keeps its original instance binding.
  }
  if (!instanceId) return !known;
  observedInstances.set(key, known ?? instanceId);
  if (!known || known === instanceId) return true;
  rememberManaged(owner);
  suspendAuthorization(true);
  return false;
}

export function beginAuthorization(accountId: string, guest: boolean, fromOffline: boolean) {
  const existing = current();
  if (existing?.accountId === accountId) {
    if (guest && !fromOffline && ["unknown", "locked"].includes(existing.account.kind)) {
      existing.account = { kind: "online" };
      changed();
    }
    return;
  }
  const stamp = sessionStamp();
  const managed = hasManagedMode(accountId);
  const legacy = !managed && legacyMarker(accountId) === `legacy:${stamp}`;
  session = {
    accountId,
    stamp,
    managed,
    account: { kind: guest ? (fromOffline ? "unknown" : "online") : legacy ? "legacy" : "unknown" },
    workspaces: new Map(),
    pages: new Map(),
    deniedPages: new Set(),
    deniedWorkspaces: new Set(),
    deniedEdits: new Set(),
    observedLosses: new Map(),
    workspaceDenialVersions: new Map(),
  };
  updateObservedLosses(session, true);
  online = !fromOffline;
  changed();
}

export function endAuthorization(confirmedLoss = false) {
  if (!session) return;
  if (confirmedLoss && !session.managed && !hasManagedMode(session.accountId)) rememberMode(session.accountId, "held");
  session = undefined;
  changed(true);
}

function left(access: Access, now: Clock) {
  if (access.kind !== "bounded") return Infinity;
  const { deadline } = access;
  if (now.wall < deadline.observed.wall || now.monotonic < deadline.observed.monotonic) return -Infinity;
  deadline.observed = now;
  return deadline.remaining - elapsed(deadline.received, now);
}

function schedule() {
  clearTimeout(timer);
  const owner = current();
  if (!owner) return;
  const now = authorizationClock();
  const remaining = Math.min(left(owner.account, now), ...Array.from(owner.workspaces.values(), (access) => left(access, now)));
  if (remaining < Infinity) timer = setTimeout(checkAuthorization, Math.max(0, Math.min(remaining, 2_147_483_647)));
}

/** Call on resume and before access, since suspended tabs can run requests before their overdue timers. */
export function checkAuthorization() {
  const owner = current();
  if (!owner) {
    // Storage events may be delayed behind a response or an interaction in a suspended tab.
    if (session) endAuthorization();
    return;
  }
  const now = authorizationClock();
  const { workspaceLost, pagesLost, pagesLocked } = updateObservedLosses(owner);
  let locked = workspaceLost;
  let accountLocked = false;
  owner.managed ||= hasManagedMode(owner.accountId);
  if (left(owner.account, now) <= 0 || (owner.account.kind === "legacy" && owner.managed)) {
    owner.account = { kind: "locked" };
    locked = accountLocked = true;
  }
  for (const [id, access] of owner.workspaces) {
    if (left(access, now) > 0) continue;
    owner.workspaces.set(id, { kind: "locked" });
    for (const [pageId, page] of owner.pages) if (page.workspaceId === id) owner.pages.delete(pageId);
    locked = true;
  }
  if (locked) changed(true, accountLocked);
  else if (pagesLost.length) resourcesLost(pagesLost);
  pagesLocked.forEach(pageLocked);
}

export function authorizationNetwork(reachable: boolean) {
  checkAuthorization();
  if (online === reachable) return;
  online = reachable;
  const owner = current();
  if (!owner) return;
  let fence = false;
  if (!online) {
    if (owner.account.kind === "online") {
      owner.account = { kind: "locked" };
      fence = true;
    }
    for (const [id, access] of owner.workspaces) {
      if (access.kind !== "online") continue;
      owner.workspaces.set(id, { kind: "locked" });
      fence = true;
    }
    for (const [id, page] of owner.pages) {
      if (!page.shared && owner.workspaces.get(page.workspaceId)?.kind !== "locked") continue;
      owner.pages.delete(id);
      fence = true;
    }
  }
  changed(fence, owner.account.kind === "locked");
}

export function acceptAuthorization(workspaceId: string | undefined, read: PolicyRead) {
  const owner = current();
  if (!owner) return;
  checkAuthorization();
  const previous = workspaceId ? owner.workspaces.get(workspaceId) : owner.account;
  const deadline = typeof read === "object" ? deadlineFromHeaders(read.headers, read.sent, read.received) : undefined;
  const disabled =
    typeof read === "object" &&
    read.headers.get("nibloft-offline-authorization") === "disabled" &&
    !read.headers.has("nibloft-server-time") &&
    !read.headers.has("nibloft-offline-authorized-until");
  const managed = owner.managed;
  if (typeof read === "object" && !disabled) {
    rememberManaged(owner);
    // A workspace can learn that enforcement was enabled before the account refresh does.
    if (workspaceId) checkAuthorization();
  }

  const newlyDenied = !!workspaceId && read === "unavailable" && !owner.deniedWorkspaces.has(workspaceId);
  if (workspaceId && read === "unavailable") {
    owner.workspaceDenialVersions.set(workspaceId, workspaceDenialVersion(workspaceId) + 1);
    owner.deniedWorkspaces.add(workspaceId);
    if (newlyDenied) rememberDenial(owner, workspaceDenialKey(owner.accountId), workspaceId, true);
  }
  const denied = workspaceId !== undefined && owner.deniedWorkspaces.has(workspaceId);
  if ((disabled || read === "unsupported") && managed && previous?.kind === "bounded") return;

  let kind: Access["kind"];
  if (deadline) kind = deadline.remaining > elapsed(deadline.received, authorizationClock()) ? "bounded" : "locked";
  else if (read === "unavailable" || (read === "unsupported" && denied)) kind = "unavailable";
  else if (previous?.kind === "locked" || (managed && previous?.kind === "unknown")) kind = "locked";
  else if (workspaceId && read === "unsupported" && owner.account.kind !== "legacy") kind = managed ? "locked" : "unavailable";
  else if ((disabled || read === "unsupported") && !owner.managed) kind = "legacy";
  else kind = "online";
  if (!workspaceId && kind === "legacy") rememberMode(owner.accountId, `legacy:${owner.stamp}`);
  if (denied && typeof read === "object" && usable(kind)) {
    owner.deniedWorkspaces.delete(workspaceId);
    rememberDenial(owner, workspaceDenialKey(owner.accountId), workspaceId, false);
  }
  const next: Access = kind === "bounded" && deadline ? { kind, deadline } : { kind: kind === "bounded" ? "locked" : kind };
  if (workspaceId) owner.workspaces.set(workspaceId, next);
  else owner.account = next;
  const lost = kind === "locked" || kind === "unavailable" || kind === "online";
  const fence =
    newlyDenied || (previous?.kind === "legacy" && kind !== "legacy") || (lost && !!previous && previous.kind !== "unknown" && previous.kind !== kind);
  if (fence && workspaceId) {
    for (const [id, page] of owner.pages) if (page.workspaceId === workspaceId) owner.pages.delete(id);
  }
  if (previous?.kind !== kind || fence) changed(fence, !workspaceId);
  else schedule();
}

export function accountAuthorization() {
  checkAuthorization();
  const owner = current();
  if (!owner) return "unknown";
  return owner.account.kind === "online" && !online ? "locked" : owner.account.kind;
}

export function workspaceAuthorization(id: string) {
  checkAuthorization();
  const owner = current();
  if (owner?.deniedWorkspaces.has(id)) return "unavailable";
  const kind = owner?.workspaces.get(id)?.kind;
  if (kind === "legacy" && owner?.managed) return "unknown";
  return kind ?? (owner?.account.kind === "legacy" ? "legacy" : "unknown");
}

export const workspaceDenialVersion = (id: string | undefined) => (id === undefined ? 0 : (current()?.workspaceDenialVersions.get(id) ?? 0));

const usable = (kind: Access["kind"]) => kind === "bounded" || kind === "legacy" || (kind === "online" && online);

/** `canUnlock`: the answer says that only a lock keeps this person from editing the page. */
export function recordPageAuthorization(id: string, workspaceId: string, editable?: boolean, canUnlock?: boolean) {
  const owner = current();
  if (!owner || !usable(accountAuthorization())) return false;
  const workspace = workspaceAuthorization(workspaceId);
  const shared = workspace === "unavailable";
  if (!usable(workspace) && !(shared && online)) return false;
  const previous = owner.pages.get(id);
  // The role can also go while the page is locked. The lock took nothing away, so all of it goes now.
  const roleLost = editable === false && canUnlock === false && !!previous?.canUnlock;
  const newEditLoss = roleLost || (editable === false && !owner.deniedEdits.has(id));
  if (newEditLoss) {
    owner.deniedEdits.add(id);
    rememberDenial(owner, editDenialKey(owner.accountId), id, true, canUnlock);
  }
  const editableAgain = editable === true && owner.deniedEdits.delete(id);
  if (editableAgain) rememberDenial(owner, editDenialKey(owner.accountId), id, false);
  if (editable !== undefined && owner.deniedPages.delete(id)) rememberDenial(owner, pageDenialKey(owner.accountId), id, false);
  if (owner.deniedPages.has(id)) return false;
  const sameWorkspace = previous?.workspaceId === workspaceId;
  owner.pages.set(id, {
    workspaceId,
    editable: editable ?? (sameWorkspace && previous.editable),
    shared,
    canUnlock: canUnlock ?? (sameWorkspace && previous.canUnlock),
  });
  const stopsEditing = newEditLoss && (previous?.editable || roleLost);
  if (previous && (!sameWorkspace || (stopsEditing && !canUnlock))) {
    resourcesLost([id]);
    return false;
  }
  if (stopsEditing) pageLocked(id);
  else if (editableAgain) lockChanged(id);
  return true;
}

/**
 * Whether taking note of a page can fence what is on screen: it moved to another space, its role was lowered, or
 * nothing is known yet of its space, which may turn out to be one the person isn't in.
 */
export function wouldTakeAccess(id: string, workspaceId: string, canWrite: boolean) {
  const owner = current();
  const previous = owner?.pages.get(id);
  if (previous && (previous.workspaceId !== workspaceId || (!canWrite && (previous.editable || previous.canUnlock)))) return true;
  return !!owner && !owner.deniedWorkspaces.has(workspaceId) && ["unknown", "locked"].includes(owner.workspaces.get(workspaceId)?.kind ?? "unknown");
}

/** Retain the workspace of an admitted cached page for its editor and outbox after a legacy restart. */
export function recordCachedPageAuthorization(id: string, workspaceId: string, editable: boolean, canUnlock?: boolean) {
  const owner = current();
  if (!owner || owner.pages.has(id) || !mayUseLegacyPage(id, workspaceId)) return;
  if (editable && hasPageEditLoss(id)) return;
  owner.pages.set(id, { workspaceId, editable, shared: false, canUnlock: canUnlock && !hasPageEditLoss(id) });
}

export function invalidatePageAuthorization(id: string) {
  const owner = current();
  if (!owner || owner.deniedPages.has(id)) return;
  owner.pages.delete(id);
  owner.deniedPages.add(id);
  rememberDenial(owner, pageDenialKey(owner.accountId), id, true);
  resourcesLost([id]);
}

export function invalidateWorkspaceAuthorization(id: string) {
  acceptAuthorization(id, "unavailable");
}

export const hasPageAccessLoss = (id: string) => current()?.deniedPages.has(id) ?? false;
export const hasPageEditLoss = (id: string) => current()?.deniedEdits.has(id) ?? false;
export function hasWorkspaceAccessLoss(id: string) {
  const owner = current();
  return !!owner && (owner.deniedWorkspaces.has(id) || !!owner.observedLosses.get(workspaceDenialKey(owner.accountId))?.has(id));
}
export function mayServeLegacyAssets(accountId: string) {
  const owner = current();
  return (
    owner?.accountId === accountId &&
    isLegacyAuthorization() &&
    !owner.deniedPages.size &&
    !owner.deniedWorkspaces.size &&
    !owner.observedLosses.get(pageDenialKey(accountId))?.size &&
    !owner.observedLosses.get(workspaceDenialKey(accountId))?.size
  );
}

export function mayServeLegacyPageAsset(accountId: string, pageId: string, workspaceId: string) {
  return current()?.accountId === accountId && mayUseLegacyPage(pageId, workspaceId);
}

export function mayUseLegacyPage(id: string, workspaceId?: string) {
  const owner = current();
  if (!owner || !isLegacyAuthorization() || owner.deniedPages.has(id)) return false;
  const page = owner.pages.get(id);
  const workspace = workspaceId ?? page?.workspaceId;
  const pastLosses = owner.observedLosses.get(workspaceDenialKey(owner.accountId));
  if (!workspace) return !pastLosses?.size && !owner.deniedWorkspaces.size;
  if (hasWorkspaceAccessLoss(workspace) && page?.workspaceId !== workspace) return false;
  return workspaceAuthorization(workspace) === "legacy";
}

export function pageAuthorization(id: string, editing = false, offline = false, workspaceId?: string) {
  const account = accountAuthorization();
  const owner = current();
  if (!owner || owner.deniedPages.has(id) || (editing && owner.deniedEdits.has(id))) return false;
  const page = owner.pages.get(id);
  if (!page) return !editing && mayUseLegacyPage(id, workspaceId);
  if ((editing && !page.editable) || (workspaceId !== undefined && page.workspaceId !== workspaceId)) return false;
  const workspace = workspaceAuthorization(page.workspaceId);
  if (page.shared) return !offline && online && usable(account) && workspace === "unavailable";
  if (offline) return (account === "legacy" || account === "bounded") && (workspace === "legacy" || workspace === "bounded");
  return usable(account) && usable(workspace);
}

export const authorizedPageWorkspace = (id: string) => current()?.pages.get(id)?.workspaceId;
export const mayUnlockPage = (id: string) => pageAuthorization(id) && current()?.pages.get(id)?.canUnlock === true;
export const hasAuthorizationSession = () => !!current();
export const isLegacyAuthorization = () => accountAuthorization() === "legacy";

/** A persisted browser page can resume with suspended clocks and stale DOM. */
export function suspendAuthorization(force = false) {
  const owner = current();
  if (!owner || (!force && owner.account.kind === "legacy")) return;
  continuity++;
  if (owner.account.kind === "locked") return;
  owner.account = { kind: "locked" };
  changed(true);
}

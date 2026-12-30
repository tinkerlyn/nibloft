import { useSyncExternalStore } from "react";
import { joinedInput, placeOf, t, withRowPlaced, writtenCell, type CellInput, type DatabaseData, type DatabaseRow, type PageDetail } from "@nibloft/shared";
import { api, ApiError, apiWithSource, clearApiCooldowns, isOfflineError, isOnline } from "./api";
import { randomId } from "./browser";
import {
  authorizationGeneration,
  authorizationVersion,
  authorizedPageWorkspace,
  checkAuthorization,
  hasAuthorizationSession,
  mayUnlockPage,
  resourceGeneration,
  subscribeAuthorization,
  subscribeAuthorizationFence,
} from "./offline-authorization";
import { forgetPlugins } from "./kept-plugins";
import { draftAccessError, mayUseDraft, verifyDraftAccess } from "./draft-access";
import { endPolicySession, pluginPolicy, policyMessage, refreshClientPolicy, refreshWorkspacePluginDecision, waitForClientPolicy } from "./client-policy";
import { sessionChanging, sessionStamp, stableSession, subscribeToSessionChange } from "./session-change";
import {
  checkQueuedAccess,
  EMPTY_JOURNAL,
  isHeld,
  isJournalKey,
  LEGACY_QUEUE_KEY,
  migrateJournal,
  PAGE_PATH,
  queuedPageId,
  readJournal,
  ROW_PATH,
  saveJournal,
  type Journal,
  type QueuedChange,
  type QueuedRefusal,
} from "./offline-journal";

/**
 * Changes made while the server can't be reached: database cells and page settings (title, icon, width).
 * They are kept in this browser, shown at once, and sent in order when the connection comes back.
 * Each one overwrites the value on the server: the last change of a cell wins. Links are added and removed one by one, so
 * that those somebody else made meanwhile stay.
 * Page content doesn't go through here: it is a Yjs document, kept on the device and merged by the editor.
 */
const USER_KEY = "nibloft-offline-user";
const OFFLINE_PAUSED_KEY = "nibloft-offline-paused";
export const PENDING_SIGN_OUT_KEY = "nibloft-sign-out-pending";
const API_CACHE = "nibloft-api";
const SESSION_CACHE = "nibloft-session";
const PENDING_SIGN_OUT = "/.nibloft/sign-out-pending";

let activeOwner: string | null = null;
let ownerStamp: string | undefined;
let pausedInMemory = false;

function storedOwner() {
  try {
    return localStorage.getItem(USER_KEY);
  } catch {
    return activeOwner;
  }
}

export function isOfflineDataPaused() {
  if (pausedInMemory) return true;
  try {
    return localStorage.getItem(OFFLINE_PAUSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function hasExpiredOfflineSession() {
  return isOfflineDataPaused() && !!storedOwner();
}

/** Whether the last session here has not ended, as far as this browser knows: a guess, to load ahead what it needs. */
export const expectsSession = () => !!storedOwner() && !isOfflineDataPaused();

export function subscribeToOfflinePause(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === OFFLINE_PAUSED_KEY && event.newValue === "1") listener();
  };
  window.addEventListener(OFFLINE_PAUSED_KEY, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(OFFLINE_PAUSED_KEY, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Applies the existing session fence to separate, account-keyed surface journals. */
export function canUseOfflineOwner(userId: string) {
  return canUseQueue(userId);
}

export function subscribeToOfflineOwner(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === USER_KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

function canUseQueue(owner: string | null): owner is string {
  return !!owner && owner === activeOwner && storedOwner() === owner && !isOfflineDataPaused() && ownerStamp === sessionStamp();
}

function canUseOutbox(owner: string | null): owner is string {
  if (!canUseQueue(owner) || ownerStamp !== sessionStamp() || sessionChanging()) return false;
  try {
    return localStorage.getItem(PENDING_SIGN_OUT_KEY) !== "1";
  } catch {
    return true;
  }
}

let failures: string[] = [];
const noFailures: string[] = [];
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listen) => listen());

function write(owner: string, journal: Journal) {
  saveJournal(owner, journal);
  notify();
}

function holdPages(owner: string, pageIds: Iterable<string | undefined>) {
  const journal = readJournal(owner);
  const heldPages = new Set(journal.heldPages);
  for (const id of pageIds) if (id) heldPages.add(id);
  if (heldPages.size !== journal.heldPages.length) {
    write(owner, { ...journal, heldPages: [...heldPages] });
    return true;
  }
  return false;
}

function holdPending(owner: string) {
  holdPages(
    owner,
    readJournal(owner).changes.map(({ path }) => queuedPageId(path)),
  );
}

function activeJournal() {
  return canUseOutbox(activeOwner) ? readJournal(activeOwner) : EMPTY_JOURNAL;
}

function draftAvailable(path: string) {
  const pageId = queuedPageId(path);
  const database = ROW_PATH.exec(path)?.[1];
  return !pageId || mayUseDraft(pageId, true, database);
}

function visibleChanges() {
  const journal = activeJournal();
  return journal.changes.filter(({ path }) => !isHeld(journal, path) && draftAvailable(path));
}

export function isQueuedPageHeld(id: string) {
  return activeJournal().heldPages.includes(id);
}

export function hasQueuedPageEdits(id: string) {
  return activeJournal().changes.some(({ path }) => queuedPageId(path) === id);
}

export function canCacheSavedPage(id: string) {
  const journal = activeJournal();
  const path = `/pages/${id}`;
  return (
    !isOfflineDataPaused() &&
    (!activeOwner || canUseOutbox(activeOwner)) &&
    !isHeld(journal, path) &&
    draftAvailable(path) &&
    !journal.changes.some((change) => change.path === path)
  );
}

function queueState(journal: Journal, failures: string[]) {
  const visible = journal.changes.filter(({ path }) => !isHeld(journal, path) && draftAvailable(path));
  // The UI can resolve a refusal by its metadata object and never receives the edit itself.
  const refused = visible.flatMap(({ refusal }) => (refusal ? [refusal] : []));
  return { pending: visible.length, locked: journal.changes.length - visible.length, refused, failures };
}

let snapshot = { generation: -1, journal: EMPTY_JOURNAL, state: queueState(EMPTY_JOURNAL, noFailures) };
function getSnapshot() {
  checkAuthorization();
  const journal = activeJournal();
  const currentFailures = canUseOutbox(activeOwner) ? failures : noFailures;
  if (snapshot.journal !== journal || snapshot.state.failures !== currentFailures || snapshot.generation !== authorizationVersion()) {
    snapshot = { generation: authorizationVersion(), journal, state: queueState(journal, currentFailures) };
  }
  return snapshot.state;
}

function subscribeToQueue(listener: () => void) {
  listeners.add(listener);
  const stopSession = subscribeToSessionChange(listener);
  const stopAuthorization = subscribeAuthorization(listener);
  const onStorage = (event: StorageEvent) => {
    if (isJournalKey(event.key) || event.key === USER_KEY || event.key === OFFLINE_PAUSED_KEY || event.key === PENDING_SIGN_OUT_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    stopSession();
    stopAuthorization();
    window.removeEventListener("storage", onStorage);
  };
}

/** Counts and recovery actions for the active account's pending edits. */
export function useOfflineQueue() {
  return useSyncExternalStore(subscribeToQueue, getSnapshot);
}

export function dismissFailures() {
  failures = [];
  notify();
}

export function resolveQueuedRefusal(refusal: QueuedRefusal, retry: boolean) {
  const owner = activeOwner;
  if (!canUseOutbox(owner)) return;
  const journal = readJournal(owner);
  const change = journal.changes.find((item) => item.refusal === refusal);
  if (!change || !draftAvailable(change.path) || isHeld(journal, change.path) || (retry && (refusal.retryAt ?? 0) > Date.now())) return;
  const changes = retry
    ? journal.changes.map((item) => (item === change ? { ...item, id: randomId(), refusal: undefined } : item))
    : journal.changes.filter((item) => item !== change);
  write(owner, { ...journal, changes });
  void flush();
}

type Body = Parameters<typeof placeOf>[0];

/** The cells of a row without the place they were changed with. */
function withoutPlace({ after: _after, before: _before, ...body }: Record<string, unknown>) {
  return Object.keys((body.values as object | undefined) ?? {}).length ? body : null;
}

type Cells = Record<string, CellInput>;
const joined = (first: Cells, second: Cells): Cells => ({
  ...first,
  ...Object.fromEntries(Object.entries(second).map(([propId, input]) => [propId, joinedInput(first[propId], input)])),
});

function enqueue(owner: string, change: Omit<QueuedChange, "id">) {
  const journal = readJournal(owner);
  if (isHeld(journal, change.path)) throw accessDenied();
  const changes = [...journal.changes];
  const last = changes.at(-1);
  // Keep the entry stable while it may be in flight.
  if (last && !flushing && !last.refusal && !change.refusal && last.path === change.path && last.pluginId === change.pluginId) {
    const values = last.body.values && change.body.values ? { values: joined(last.body.values as Cells, change.body.values as Cells) } : {};
    // A row has one place: a later one takes that of the earlier one, whichever row either of them names.
    const { after, before, ...rest } = last.body;
    const earlier = placeOf(change.body) ? {} : placeOf({ after, before } as Body);
    changes[changes.length - 1] = { ...last, id: randomId(), body: { ...rest, ...earlier, ...change.body, ...values } };
  } else changes.push({ ...change, id: randomId() });
  write(owner, { ...journal, changes, sessionStamp: sessionStamp() });
}

const accessDenied = () => new ApiError(403, "forbidden", t("surfaceSync.noPermission"));
export const isQueuedAccessRefusal = (e: unknown) =>
  e instanceof ApiError && (e.status === 403 || e.status === 404) && e.code !== "offline_access_locked" && !policyMessage(e.code);

/** Freezes both settings and cells of a row when a live resource read or write reports lost access. */
export function observeQueuedPageAccess(id: string) {
  const owner = activeOwner;
  const stamp = sessionStamp();
  return () => {
    if (canUseOutbox(owner) && sessionStamp() === stamp && readJournal(owner).changes.some(({ path }) => queuedPageId(path) === id)) {
      holdPages(owner, [id]);
    }
  };
}

/** Store an edit interrupted by a fence, under the owner that made it. */
export function parkPageEdit(owner: string, path: string, body: Record<string, unknown>, pluginId?: string) {
  const journal = readJournal(owner);
  const pageId = queuedPageId(path);
  if (!pageId) return;
  const heldPages = journal.heldPages.includes(pageId) ? journal.heldPages : [...journal.heldPages, pageId];
  write(owner, { ...journal, heldPages, changes: [...journal.changes, { id: randomId(), path, method: "PATCH", body, pluginId }] });
}

/** Keeps an edit in this browser at once, as the page is closing, and sends it if the app goes on or is opened again. */
export function keepPageEdit(owner: string, path: string, body: Record<string, unknown>) {
  if (!canUseOutbox(owner) || isHeld(readJournal(owner), path) || !draftAvailable(path)) {
    parkPageEdit(owner, path, body);
    return;
  }
  enqueue(owner, { path, method: "PATCH", body });
  void flush();
}

async function checkQueuedPlugin(workspaceId: string | undefined, pluginId: string) {
  if (pluginPolicy()?.denied) throw new ApiError(403, "plugins_off", t("policy.pluginsOff"));
  const decision = workspaceId ? await refreshWorkspacePluginDecision(workspaceId, pluginId) : "unknown";
  if (decision === "denied" || pluginPolicy()?.denied) throw new ApiError(403, "plugins_off", t("policy.pluginsOff"));
  if (decision !== "allowed") throw new ApiError(0, "offline", t("offline.unavailable"));
}

/** Sends a change, or returns null when it was kept for later. */
export async function sendOrQueue<T>(path: string, body: Record<string, unknown>, pluginId?: string, showsAnswer = false): Promise<T | null> {
  const owner = activeOwner;
  const stamp = sessionStamp();
  if (!canUseOutbox(owner)) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
  const allowed = () => canUseOutbox(owner) && stamp === sessionStamp();
  const pageId = queuedPageId(path);
  const unlock = !!pageId && PAGE_PATH.test(path) && body.locked === false && Object.keys(body).length === 1 && mayUnlockPage(pageId);
  const row = ROW_PATH.exec(path);
  let workspaceId = pageId ? authorizedPageWorkspace(pageId) : undefined;
  workspaceId ??= row ? authorizedPageWorkspace(row[1]!) : undefined;
  if (!draftAvailable(path) && !unlock) {
    if (!row || !isOnline() || !hasAuthorizationSession()) throw draftAccessError();
    const verified = await verifyDraftAccess(owner, row[2]!, true, undefined, false);
    if (!allowed() || verified.kind !== "row" || verified.parentId !== row[1]) throw draftAccessError();
    workspaceId = verified.workspaceId;
  }
  if (!allowed()) throw draftAccessError();
  const journal = activeJournal();
  if (isHeld(journal, path) && !(unlock && isOnline())) throw accessDenied();
  // Keep the order of changes to the same page or row. Other destinations can continue saving.
  if (!isOnline() || (!unlock && journal.changes.some((item) => queuedPageId(item.path) === pageId))) {
    enqueue(owner, { path, method: "PATCH", body, pluginId });
    void flush();
    return null;
  }
  let parked = false;
  const park = () => {
    if (parked) return;
    parked = true;
    parkPageEdit(owner, path, body, pluginId);
  };
  // A lock stops the edits of that page alone: not the lock itself, nor the cells of a locked database.
  const onFence = (lockedId?: string) => {
    if (!lockedId || (lockedId === pageId && !("locked" in body))) park();
  };
  const stop = subscribeAuthorizationFence(onFence, pageId, row?.[1]);
  try {
    if (pluginId) {
      if (!workspaceId && pageId) workspaceId = (await verifyDraftAccess(owner, pageId, true, undefined, false)).workspaceId;
      await checkQueuedPlugin(workspaceId, pluginId);
    }
    if (parked || !allowed()) {
      park();
      return null;
    }
    const result = await api<T>(path, { method: "PATCH", body, showsAnswer });
    if (parked) return null;
    if (!allowed()) throw new ApiError(401, "unauthorized", t("error.unauthorized"));
    return result;
  } catch (e) {
    if (parked) return null;
    if (!allowed()) {
      park();
      return null;
    }
    if ((e instanceof ApiError && (e.status === 401 || e.code === "offline_access_locked")) || isQueuedAccessRefusal(e)) park();
    if (isQueuedAccessRefusal(e)) onFlushed();
    if (e instanceof ApiError && e.status === 401) await clearOfflineData({ keepEdits: true });
    const pluginRefusal = pluginId && e instanceof ApiError && e.code === "plugins_off" ? { code: e.code } : undefined;
    if (!isOfflineError(e) && !pluginRefusal) throw e;
    enqueue(owner, { path, method: "PATCH", body, pluginId, refusal: pluginRefusal });
    return null;
  } finally {
    stop();
  }
}

let flushing: Promise<void> | null = null;
let onFlushed: () => void = () => {};
let onPageSent: (pageId: string, body: Partial<PageDetail>) => void = () => {};

/**
 * `flushed` is called when saved changes or access loss require a refresh of the live views; `pageSent` once the server
 * took a page's settings, just before they leave the queue: without them, the page would show the old ones until that refresh.
 */
export function setFlushedHandler(flushed: typeof onFlushed, pageSent: typeof onPageSent = () => {}) {
  onFlushed = flushed;
  onPageSent = pageSent;
}

const canSend = ({ refusal }: QueuedChange) => !refusal || (refusal.retryAt !== undefined && refusal.retryAt <= Date.now());

/** Only interactive access checks and reconnects revisit held drafts. The usual sync timer skips them. */
export function flush(checkAccess = false): Promise<void> {
  if (flushing) return checkAccess ? flushing.then(() => flush(true)) : flushing;
  const owner = activeOwner;
  if (!navigator.onLine || !canUseOutbox(owner)) return Promise.resolve();
  const journal = readJournal(owner);
  if (!journal.changes.some((change) => checkAccess || (!isHeld(journal, change.path) && canSend(change)))) return Promise.resolve();
  const stamp = sessionStamp();
  const startedWithPolicy = hasAuthorizationSession();
  const sameSession = () => canUseOutbox(owner) && stamp === sessionStamp() && (!startedWithPolicy || hasAuthorizationSession());
  let generation = authorizationGeneration();
  const allowed = () => {
    checkAuthorization();
    return sameSession() && authorizationGeneration() === generation;
  };
  const expire = () => allowed() && clearOfflineData({ keepEdits: true });
  const run = async () => {
    if (!allowed()) return;
    try {
      const session = await apiWithSource<{ user: { id: string } }>("/auth/me");
      if (!allowed() || session.fromOffline) return;
      if (session.data.user.id !== owner) {
        await expire();
        return;
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) await expire();
      return;
    }
    if (hasAuthorizationSession()) await refreshClientPolicy();
    await waitForClientPolicy();
    // Policy refresh can lock one workspace. Check each destination under the new fence.
    generation = authorizationGeneration();
    const deferred = new Set<string>();
    let refresh = false;
    for (const change of readJournal(owner).changes) {
      if (!allowed()) break;
      const { path } = change;
      const pageId = queuedPageId(path);
      if (!pageId || deferred.has(pageId)) continue;
      let journal = readJournal(owner);
      if (!journal.changes.includes(change)) continue;
      const held = isHeld(journal, path);
      if (held && !checkAccess) continue;
      const enforcePolicy = hasAuthorizationSession();
      let verifiedWorkspace: string | undefined;
      if (held || enforcePolicy) {
        const pending = journal.changes.filter((item) => queuedPageId(item.path) === pageId);
        let livePage: PageDetail | undefined;
        if (enforcePolicy) {
          try {
            livePage = await verifyDraftAccess(owner, pageId, false, undefined, false);
            verifiedWorkspace = livePage.workspaceId;
          } catch {
            deferred.add(pageId);
            // A failed access read sent no edit. Other pages can still prove their current grants.
            generation = authorizationGeneration();
            continue;
          }
        }
        // Check every pending destination before exposing or replaying any edits for the resource.
        const access = await checkQueuedAccess(pageId, pending, livePage);
        checkAuthorization();
        if (!allowed()) break;
        if (access === "expired") {
          await expire();
          break;
        }
        if (access !== "editable" || readJournal(owner) !== journal) {
          if (livePage && access === "held") refresh = holdPages(owner, [pageId]) || refresh;
          deferred.add(pageId);
          continue;
        }
      }
      if (!held && !canSend(change)) {
        deferred.add(pageId);
        continue;
      }
      let refusal = change.refusal;
      let sent = false;
      if (canSend(change)) {
        try {
          if (change.pluginId) {
            const resource = () => resourceGeneration(pageId, ROW_PATH.exec(path)?.[1]);
            const verified = resource();
            await checkQueuedPlugin(verifiedWorkspace, change.pluginId);
            if (!allowed() || verified !== resource() || !readJournal(owner).changes.includes(change)) break;
          }
          try {
            await api(path, { method: change.method, body: change.body });
          } catch (e) {
            // The row beside it went away meanwhile. That is no reason to lose the cells: they are saved, and the row stays where it is.
            const cells = e instanceof ApiError && e.code === "unknown_place" && withoutPlace(change.body);
            if (!cells || !allowed()) throw e;
            await api(path, { method: change.method, body: cells });
          }
          refusal = undefined;
          sent = true;
        } catch (e) {
          if (!allowed()) break;
          if (e instanceof ApiError && e.status === 401) {
            await expire();
            break;
          }
          if (isOfflineError(e) && change.pluginId) {
            deferred.add(pageId);
            continue;
          }
          if (isOfflineError(e) || !(e instanceof ApiError) || e.status >= 500 || e.code === "offline_access_locked") break;
          // Locked since the check above: kept for the unlock, as when the check finds the lock.
          if (isQueuedAccessRefusal(e) || e.code === "locked") {
            refresh = holdPages(owner, [pageId]) || refresh;
            deferred.add(pageId);
            continue;
          }
          const code = policyMessage(e.code) ? e.code : e.status === 429 ? "too_many_requests" : undefined;
          if (code) refusal = { code, retryAt: e.retryAt };
          // A place that is gone stays gone: there is nothing to keep it for.
          else if (held && e.code !== "unknown_place") {
            // A live edit grant does not make an invalid or otherwise refused draft safe to drop.
            deferred.add(pageId);
            continue;
          } else {
            failures = [...failures, e.message];
            refusal = undefined;
          }
        }
      }
      if (!allowed()) break;
      journal = readJournal(owner);
      if (!journal.changes.includes(change)) continue;
      if (!held && isHeld(journal, path)) continue;
      if (refusal) deferred.add(pageId);
      if (sent && PAGE_PATH.test(path)) onPageSent(pageId, change.body);
      const changes = journal.changes.flatMap((item) =>
        item !== change ? [item] : refusal ? [refusal === change.refusal ? item : { ...item, id: randomId(), refusal }] : [],
      );
      const releaseHold = !!refusal || !changes.some((item) => queuedPageId(item.path) === pageId);
      const heldPages = held && releaseHold ? journal.heldPages.filter((id) => id !== pageId) : journal.heldPages;
      if (changes.length !== journal.changes.length || refusal !== change.refusal || heldPages !== journal.heldPages) {
        write(owner, { ...journal, changes, heldPages });
      }
      refresh ||= !refusal;
    }
    if (refresh && allowed()) onFlushed();
  };
  const signal = AbortSignal.timeout(30_000);
  const sync = async () => {
    if (navigator.locks) await navigator.locks.request("nibloft-offline-replay", { signal }, () => stableSession(run, signal));
    else await stableSession(run, signal);
  };
  flushing = sync()
    .catch(() => {})
    .finally(() => {
      flushing = null;
    });
  return flushing;
}

/** The timer sends available edits. Focus and reconnect also recheck held destinations. */
export function startOfflineSync() {
  const reconnect = () => void flush(true);
  window.addEventListener("online", reconnect);
  window.addEventListener("focus", reconnect);
  window.setInterval(() => {
    const journal = activeJournal();
    if (journal.changes.some((change) => !isHeld(journal, change.path) && canSend(change))) void flush();
    else if (!isOnline() && navigator.onLine) void api("/health").catch(() => {});
  }, 10_000);
  void flush();
}

/** What is queued for the cells of a row, by property. */
function queuedValues(changes: QueuedChange[], databaseId: string, rowId: string): Cells | null {
  let out: Cells | null = null;
  for (const c of changes) {
    const m = ROW_PATH.exec(c.path);
    if (m && m[1] === databaseId && m[2] === rowId) out = joined(out ?? {}, c.body.values as Cells);
  }
  return out;
}

/** A row with the changes still waiting for the server. */
export function withQueuedRow(databaseId: string, row: DatabaseRow, titleProp?: string): DatabaseRow {
  return overlayRow(visibleChanges(), databaseId, row, titleProp);
}

function overlayRow(changes: QueuedChange[], databaseId: string, row: DatabaseRow, titleProp?: string): DatabaseRow {
  const values = queuedValues(changes, databaseId, row.id);
  if (!values) return row;
  const title = titleProp && titleProp in values ? String(values[titleProp] ?? "") : row.title;
  const cells = Object.fromEntries(Object.entries(values).map(([propId, input]) => [propId, writtenCell(row.values[propId], input)]));
  return { ...row, title, values: { ...row.values, ...cells } };
}

/** A database with the cell changes still waiting for the server. */
export function withQueuedChanges(data: DatabaseData): DatabaseData {
  const journal = activeJournal();
  if (!journal.changes.length) return data;
  const held = new Set(journal.heldPages);
  const changes = journal.changes.filter(({ path }) => !isHeld(journal, path) && draftAvailable(path));
  const titleProp = data.properties.find((p) => p.type === "title")?.id;
  // Removing the held row also closes any open cell editor that copied an overlay into its own input state.
  let rows = data.rows.filter((row) => !held.has(row.id)).map((row) => overlayRow(changes, data.id, row, titleProp));
  for (const { path, body } of changes) {
    const [, databaseId, rowId] = ROW_PATH.exec(path) ?? [];
    const place = placeOf(body as Body);
    if (databaseId === data.id && rowId && place) rows = withRowPlaced(rows, rowId, place);
  }
  return { ...data, rows };
}

/** Page lists (sidebar) with the titles and icons changed offline. */
export function withQueuedPages<T extends { id: string; title: string; icon: string | null }>(pages: T[]): T[] {
  const changes = visibleChanges().filter((c) => PAGE_PATH.test(c.path));
  if (!changes.length) return pages;
  return pages.map((p) => {
    let out = p;
    for (const c of changes) {
      const m = PAGE_PATH.exec(c.path);
      if (m && m[1] === p.id) out = { ...out, ...("title" in c.body ? { title: c.body.title } : {}), ...("icon" in c.body ? { icon: c.body.icon } : {}) };
    }
    return out;
  });
}

/** A page with the settings changes still waiting for the server. */
export function withQueuedPage(page: PageDetail): PageDetail {
  let out = page;
  for (const c of visibleChanges()) {
    const m = PAGE_PATH.exec(c.path);
    if (m && m[1] === page.id) out = { ...out, ...(c.body as Partial<PageDetail>) };
  }
  return out;
}

/** Parks the account's pending edits before closing the current offline session. */
export async function clearOfflineData({ keepEdits = false, pendingSignOut = false } = {}) {
  const owner = storedOwner();
  if (owner) {
    bindLegacyPageOwner(owner);
    migrateJournal(owner);
    holdPending(owner);
  }
  activeOwner = null;
  failures = [];
  clearApiCooldowns();
  endPolicySession();
  try {
    localStorage.setItem(OFFLINE_PAUSED_KEY, "1");
  } catch {
    pausedInMemory = true;
  }
  if (!keepEdits || pendingSignOut) forgetPlugins();
  notify();
  window.dispatchEvent(new Event(OFFLINE_PAUSED_KEY));

  await Promise.allSettled([endWorkerSession(keepEdits && !pendingSignOut), keepEdits && !pendingSignOut ? undefined : clearApiData(pendingSignOut)]);
}

async function endWorkerSession(hold: boolean) {
  const sw = navigator.serviceWorker;
  const worker = sw?.controller ?? (await sw?.getRegistration())?.active;
  worker?.postMessage({ type: hold ? "nibloft:session-held" : "nibloft:session-ended" });
}

async function clearApiData(pendingSignOut: boolean) {
  if (typeof caches === "undefined") return;
  try {
    if (pendingSignOut) await (await caches.open(SESSION_CACHE)).put(PENDING_SIGN_OUT, new Response());
  } finally {
    await caches.delete(API_CACHE);
  }
}

export async function finishOfflineSignOut() {
  if (typeof caches !== "undefined") await caches.delete(SESSION_CACHE);
}

export const PAGE_DB_PREFIX = "nibloft-page-";
const LEGACY_PAGE_OWNER = "nibloft-page-legacy-owner";

function bindLegacyPageOwner(owner: string | null) {
  try {
    // Record a fresh browser too, so its first account cannot switch journal names on reload.
    if (localStorage.getItem(LEGACY_PAGE_OWNER) === null) localStorage.setItem(LEGACY_PAGE_OWNER, owner ?? "");
  } catch {
    // Use the account-specific database when the previous owner cannot be established.
  }
}

export function offlinePageDatabase(accountId: string, pageId: string) {
  try {
    if (localStorage.getItem(LEGACY_PAGE_OWNER) === accountId) return PAGE_DB_PREFIX + pageId;
  } catch {
    // Use the account-specific name.
  }
  return `${PAGE_DB_PREFIX}${encodeURIComponent(accountId)}:${pageId}`;
}

/** Selects an account's own journal without exposing any edits that still require an access check. */
export async function claimOfflineData(userId: string, isCurrentSession = () => true, fromOffline = false) {
  if (!isCurrentSession()) return null;
  const previous = storedOwner();
  const stamp = sessionStamp();
  if (fromOffline && (previous !== userId || isOfflineDataPaused() || (ownerStamp !== undefined && ownerStamp !== stamp))) return null;
  bindLegacyPageOwner(previous);
  if (previous) {
    migrateJournal(previous);
  }
  if (!previous) {
    try {
      localStorage.removeItem(LEGACY_QUEUE_KEY);
    } catch {
      // An unowned legacy queue cannot be migrated safely.
    }
  }
  if (previous && (previous !== userId || (ownerStamp !== undefined && ownerStamp !== stamp))) holdPending(previous);
  const priorStamp = readJournal(userId).sessionStamp;
  if (priorStamp !== undefined && priorStamp !== stamp) {
    holdPending(userId);
    const journal = readJournal(userId);
    saveJournal(userId, { ...journal, sessionStamp: stamp });
  }
  if (previous !== userId) {
    forgetPlugins(userId);
    activeOwner = null;
    notify();
  }
  if (!isCurrentSession()) return null;
  const activated = activeOwner !== userId || ownerStamp !== stamp;
  if (activated) failures = [];
  ownerStamp = stamp;
  activeOwner = userId;
  pausedInMemory = false;
  try {
    localStorage.setItem(USER_KEY, userId);
    localStorage.removeItem(OFFLINE_PAUSED_KEY);
  } catch {
    // Checked again next time.
  }
  notify();
  return activated ? "activated" : "unchanged";
}

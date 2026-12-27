import { journalTransaction, pendingPageKey, requestResult, signalOutbox } from "./journal-db";
import { emptyPage, outstanding, type Gesture, type PageState } from "./model";
import { hasForegroundLease } from "./page-presence";
import { randomId } from "../../lib/browser";
import { indexInkDraft, signalInkDraftChange } from "../../team-draft-recovery/ink-journal";

type Change = (state: PageState) => PageState;
export type Guard = () => Promise<void>;
export interface SurfaceStorage {
  readonly durable: boolean;
  transact(change: Change, guard?: Guard): Promise<PageState>;
  exclusive(work: (guard: Guard) => Promise<void>): Promise<boolean>;
}

export class CoordinationLost extends Error {}
const doNothing = async () => {};

const memoryLocks = new Set<string>();
const memoryPages = new Map<string, PageState>();

export function memoryStorage(key?: string, initial?: PageState): SurfaceStorage {
  let local = initial ?? emptyPage();
  const lockKey = key ?? randomId();
  if (key && initial) memoryPages.set(key, initial);
  return {
    durable: false,
    async transact(change) {
      const state = change(key ? (memoryPages.get(key) ?? local) : local);
      if (key) memoryPages.set(key, state);
      else local = state;
      return state;
    },
    async exclusive(work) {
      if (memoryLocks.has(lockKey)) return false;
      memoryLocks.add(lockKey);
      try {
        await work(doNothing);
        return true;
      } finally {
        memoryLocks.delete(lockKey);
      }
    },
  };
}

/** Whether changes to this page are in this tab's memory alone, because the device's storage failed (`browserStorage`). */
export const heldInMemory = (key: string) => [...(memoryPages.get(key)?.journal.values() ?? [])].some((entry) => entry.phase !== "acknowledged");

type Meta = Omit<PageState, "reads" | "journal"> & { version: string; revision?: number };
type Data = PageState["reads"] | PageState["journal"];
type Delta = { from?: string; version: string; read: string[]; gesture: string[] };
const LEASE_MS = 30_000;
const DELTA_WINDOW = 128;

export function browserStorage(key: string, background = false): SurfaceStorage {
  // After a fallback, this tab's journal lives only in memory: a store opened again in the tab must keep using it, not
  // the older copy in IndexedDB.
  let memory: SurfaceStorage | undefined = memoryPages.has(key) ? memoryStorage(key) : undefined;
  let committed = emptyPage();
  let version: string | undefined;
  let revision: number | undefined;
  const localLock = memoryStorage(key);
  const localKey = [key, "lease"];
  const lockOwner = randomId();
  const pendingKey = pendingPageKey(key);

  const lease = (mode: "take" | "renew" | "release") =>
    journalTransaction(async (store) => {
      const current = (await requestResult(store.get(localKey))) as { owner: string; until: number } | undefined;
      const now = Date.now();
      if (mode === "release") {
        if (current?.owner === lockOwner) store.delete(localKey);
        return true;
      }
      if (background && (await hasForegroundLease(store, key))) return false;
      if (mode === "renew" && (current?.owner !== lockOwner || current.until <= now)) return false;
      if (current && current.owner !== lockOwner && current.until > now) return false;
      store.put({ owner: lockOwner, until: now + LEASE_MS }, localKey);
      return true;
    });
  const renewGuard = async () => {
    if (!(await lease("renew"))) throw new CoordinationLost();
  };
  const range = (kind: string) => IDBKeyRange.bound([key, kind], [key, kind, []]);

  async function loadChanges(store: IDBObjectStore, meta: Meta) {
    const last = meta.revision;
    const first = revision === undefined ? undefined : revision + 1;
    if (first === undefined || last === undefined || last < first || last - first >= DELTA_WINDOW) return;
    const changes: Delta[] = await requestResult(store.getAll(IDBKeyRange.bound([key, "delta", first], [key, "delta", last])));
    let expected = version;
    for (const change of changes) {
      if (change.from !== expected) return;
      expected = change.version;
    }
    if (expected !== meta.version) return;
    const apply = async <T>(kind: "read" | "gesture", before: Map<string, T>) => {
      const ids = [...new Set(changes.flatMap((change) => change[kind]))];
      if (!ids.length) return before;
      const values = await Promise.all(ids.map((id) => requestResult<[string, T] | undefined>(store.get([key, kind, id]))));
      const after = new Map(before);
      for (const [index, id] of ids.entries()) {
        const value = values[index];
        if (value) after.set(id, value[1]);
        else after.delete(id);
      }
      return after;
    };
    const [reads, journal] = await Promise.all([apply("read", committed.reads), apply("gesture", committed.journal)]);
    return { ...meta, reads, journal };
  }

  return {
    get durable() {
      return !memory;
    },

    async transact(change, guard) {
      if (memory) {
        // A failed durable transaction cannot authorize a maintenance deletion in memory.
        if (guard) throw new CoordinationLost();
        return memory.transact(change);
      }
      let callbackFailed = false;
      let freshest = committed;
      try {
        const saved = await journalTransaction(async (store) => {
          if (guard === renewGuard) {
            const current = (await requestResult(store.get(localKey))) as { owner: string; until: number } | undefined;
            if (current?.owner !== lockOwner || current.until <= Date.now()) throw new CoordinationLost();
          }
          const meta = (await requestResult(store.get([key, "meta"]))) as Meta | undefined;
          // The database was deleted underneath (site data cleared): what this tab holds must be written again whole.
          const lost = !meta && version !== undefined;
          if (meta && meta.version !== version) {
            const incremental = await loadChanges(store, meta);
            if (incremental) freshest = incremental;
            else {
              const [reads, journal] = await Promise.all([requestResult(store.getAll(range("read"))), requestResult(store.getAll(range("gesture")))]);
              freshest = {
                ...meta,
                reads: new Map(reads),
                journal: new Map((journal as [string, Gesture][]).sort((a, b) => (a[1].position ?? 0) - (b[1].position ?? 0))),
              };
            }
          }
          let next;
          try {
            next = change(freshest);
          } catch (error) {
            callbackFailed = true;
            throw error;
          }
          if (next === freshest && !lost) return { state: next, version: meta?.version, revision: meta?.revision, pendingChanged: false, inkChanged: false };
          const base = lost ? emptyPage() : freshest;
          const save = (kind: string, before: Data, after: Data) => {
            const changed: string[] = [];
            if (before === after) return changed;
            for (const id of before.keys()) {
              if (after.has(id)) continue;
              store.delete([key, kind, id]);
              changed.push(id);
            }
            for (const [id, value] of after) {
              if (value === before.get(id)) continue;
              store.put([id, value], [key, kind, id]);
              changed.push(id);
            }
            return changed;
          };
          const { reads, journal, ...fields } = next;
          const nextVersion = randomId();
          const nextRevision = (meta?.revision ?? 0) + 1;
          const read = save("read", base.reads, reads);
          const gesture = save("gesture", base.journal, journal);
          let inkChanged = false;
          for (const id of gesture) {
            if (indexInkDraft(store, key, id, base.journal.get(id), journal.get(id))) inkChanged = true;
          }
          let pendingChanged = false;
          if (pendingKey && gesture.length) {
            const pending = [...journal.values()].some(outstanding);
            pendingChanged = pending !== [...base.journal.values()].some(outstanding);
            if (pending) store.put(true, pendingKey);
            else store.delete(pendingKey);
          }
          store.put({ from: meta?.version, version: nextVersion, read, gesture } satisfies Delta, [key, "delta", nextRevision]);
          if (nextRevision > DELTA_WINDOW) store.delete([key, "delta", nextRevision - DELTA_WINDOW]);
          store.put({ ...fields, version: nextVersion, revision: nextRevision } satisfies Meta, [key, "meta"]);
          return { state: next, version: nextVersion, revision: nextRevision, pendingChanged, inkChanged };
        });
        committed = saved.state;
        version = saved.version;
        revision = saved.revision;
        if (saved.pendingChanged) signalOutbox();
        if (saved.inkChanged) signalInkDraftChange();
        return committed;
      } catch (error) {
        if (callbackFailed || error instanceof CoordinationLost) throw error;
        memory = memoryStorage(key, freshest);
        // A guarded change is not applied in memory, but the next attempt must not fail on the same storage again.
        if (guard) throw error;
        return memory.transact(change);
      }
    },

    async exclusive(work) {
      if (navigator.locks) {
        return navigator.locks.request(`nibloft-surface:${key}`, { ifAvailable: true }, async (lock) => {
          if (!lock) return false;
          await work(doNothing);
          return true;
        });
      }
      let held;
      try {
        held = await lease("take");
      } catch {
        if (memory) return localLock.exclusive(work);
        return false;
      }
      if (!held) return false;
      try {
        await work(renewGuard);
        return true;
      } finally {
        await lease("release").catch(() => {});
      }
    },
  };
}

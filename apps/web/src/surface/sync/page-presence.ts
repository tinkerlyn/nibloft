import { journalTransaction, requestResult, signalOutbox } from "./journal-db";
import { randomId } from "../../lib/browser";

const HEARTBEAT = 10_000;
const openHere = new Map<string, number>();
const lockName = (key: string) => `nibloft-surface-open:${key}`;
const presenceKey = (key: string) => [key, "presence"];

export async function hasForegroundLease(store: IDBObjectStore, key: string) {
  const prefix = presenceKey(key);
  const leases = await requestResult<number[]>(store.getAll(IDBKeyRange.bound(prefix, [...prefix, []])));
  return leases.some((expires) => expires > Date.now());
}

export function keepSurfaceOpen(key: string) {
  openHere.set(key, (openHere.get(key) ?? 0) + 1);
  let stop: () => void;
  if (navigator.locks) {
    const controller = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    void navigator.locks.request(lockName(key), { mode: "shared", signal: controller.signal }, () => held).catch(() => {});
    stop = () => {
      controller.abort();
      release();
    };
  } else {
    const lease = [...presenceKey(key), randomId()];
    const renew = () => {
      void journalTransaction(async (store) => {
        store.put(Date.now() + 3 * HEARTBEAT, lease);
      }).catch(() => {});
    };
    renew();
    const timer = setInterval(renew, HEARTBEAT);
    document.addEventListener("visibilitychange", renew);
    stop = () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", renew);
      void journalTransaction(async (store) => {
        store.delete(lease);
      }).catch(() => {});
    };
  }
  return () => {
    stop();
    const remaining = (openHere.get(key) ?? 1) - 1;
    if (remaining) openHere.set(key, remaining);
    else openHere.delete(key);
    signalOutbox();
  };
}

export async function withClosedSurface<T>(key: string, work: () => Promise<T>) {
  if (openHere.has(key)) return;
  if (navigator.locks) return navigator.locks.request(lockName(key), { ifAvailable: true }, (lock) => (lock ? work() : undefined));
  // The background engine checks the foreground lease as part of acquiring and renewing the sender lease.
  return work();
}

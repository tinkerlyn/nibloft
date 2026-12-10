import { setTimeout as wait } from "node:timers/promises";
import { databaseBusy } from "../src/delivery/store.js";

/** Repeat an operation after a busy SQLite write lock or the HTTP response that represents it. */
export async function whenFree<T>(work: () => T | Promise<T>, retryResult: (result: T) => boolean = () => false, maxAttempts = 200): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await work();
      if (!retryResult(result) || attempt >= maxAttempts) return result;
    } catch (error) {
      if (!databaseBusy(error) || attempt >= maxAttempts) throw error;
    }
    await wait(25);
  }
}

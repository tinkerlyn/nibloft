import { randomBytes } from "node:crypto";
import { afterEach, vi } from "vitest";
import { lossWalk } from "./loss-walk";

/** What the server loses several times while the page is open, and then with the page closed (loss-walk.ts). */
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

lossWalk(cleanup, { closed: true, seeds: 20 });

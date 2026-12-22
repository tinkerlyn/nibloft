import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { words } from "./loss-judge";
import { lossWalk } from "./loss-walk";

/** What the server loses once, with the page open or closed (loss-walk.ts). */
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

lossWalk(cleanup, { closed: false, seeds: 40 });

it("counts a word that other typing went into, and no other fragment", () => {
  expect([...words("s001 s0 i01305|w0 02 s001")]).toEqual([
    ["s001", 2],
    ["i013", 1],
    ["s005", 1],
    ["w002", 1],
  ]);
  expect([...words("s00 i014|05")]).toEqual([["i014", 1]]);
});

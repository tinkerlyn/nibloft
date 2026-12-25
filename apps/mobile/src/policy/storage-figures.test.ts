import { expect, it } from "vitest";
import type { MemberStorage } from "../reuse/storage";
import { describeStorage, formatStorage } from "./storage-figures";

const mib = 1024 * 1024;
const t = (key: string, params?: Record<string, unknown>) => (params ? key + " " + JSON.stringify(params) : key);
const describeEnglish = (storage: Partial<MemberStorage>, adding?: number) =>
  describeStorage({ allocationBytes: 10 * mib, usedBytes: 2 * mib, reservedBytes: 0, availableBytes: 8 * mib, ...storage }, t, "en", adding);
const values = (storage: Partial<MemberStorage>) => describeEnglish(storage).figures.map(({ value }) => value);

it("writes sizes in the largest unit that fits, in the person's language", () => {
  expect([0, 1, 700, 48 * 1024, 1.5 * mib, 2.25 * 1024 * mib, 3 * 1024 * 1024 * mib].map((bytes) => formatStorage(bytes, "en"))).toEqual([
    "0 bytes",
    "1 byte",
    "700 bytes",
    "48 kB",
    "1.5 MB",
    "2.3 GB",
    "3 TB",
  ]);
  expect(formatStorage(1.5 * mib, "de")).toBe("1,5 MB");
});

it("tells no allocation, an allocation of nothing and no limit apart", () => {
  expect(values({ reservedBytes: mib })).toEqual(["2 MB", "10 MB", "1 MB", "8 MB"]);
  expect(values({ allocationBytes: null, availableBytes: null })).toEqual(["2 MB", "policy.storage.notAllocated", "0 bytes", "policy.storage.noLimit"]);
  expect(values({ allocationBytes: 0, usedBytes: 0, availableBytes: 0 })).toEqual(["0 bytes", "0 bytes", "0 bytes", "0 bytes"]);
});

it.each([
  ["within the allocation", {}, []],
  ["without an allocation", { allocationBytes: null }, ["policy.storage.sharedHelp"]],
  ["without an allocation in a full team", { allocationBytes: null, availableBytes: 0 }, ["policy.storage.sharedHelp", "policy.storage.fullHelp"]],
  ["with an allocation of nothing", { allocationBytes: 0, availableBytes: 0 }, ["policy.storage.zeroHelp"]],
  ["above a lowered allocation", { usedBytes: 11 * mib, availableBytes: 0 }, ["policy.storage.overHelp"]],
  ["with nothing left", { usedBytes: 10 * mib, availableBytes: 0 }, ["policy.storage.fullHelp"]],
])("explains storage %s and always calls the figures a guide", (_name, storage, help) => {
  expect(describeEnglish(storage).notes).toEqual([...help, "policy.storage.advice"]);
});

it("warns about a selection that seems too large only where there is a limit", () => {
  expect(describeEnglish({}, 9 * mib).warning).toBe('policy.storage.mayNotFit {"size":"9 MB"}');
  expect(describeEnglish({}, 8 * mib).warning).toBeUndefined();
  expect(describeEnglish({}).warning).toBeUndefined();
  expect(describeEnglish({ availableBytes: null }, 9 * mib).warning).toBeUndefined();
});

import { expect, it } from "vitest";
import { resolveAlias } from "./aliases";

it("sends /offline to the Offline downloads section of My account and leaves other paths alone", () => {
  expect(resolveAlias("/offline")).toBe("/account/offline");
  expect(resolveAlias("offline")).toBe("/account/offline");
  expect(resolveAlias("/offline/?x=1")).toBe("/account/offline?x=1");
  expect(resolveAlias("/account/offline")).toBe("/account/offline");
  expect(resolveAlias("/account")).toBe("/account");
  expect(resolveAlias("/offline-mode")).toBe("/offline-mode");
  expect(resolveAlias("/")).toBe("/");
});

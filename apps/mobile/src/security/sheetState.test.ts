import { expect, it } from "vitest";
import { dismissSheet, revealSheet, sheetPresentation, type SheetState } from "./sheetState";

it.each(["token", "agent credential", "setup key", "recovery codes"])("keeps a shown %s mounted and copyable offline", (value) => {
  const state: SheetState<string> = { kind: "shown", value };
  expect(sheetPresentation(state, true)).toEqual({ mounted: true, editable: true, swipe: false });
  expect(sheetPresentation(state, false)).toEqual({ mounted: true, editable: false, swipe: false });
  expect(dismissSheet(state, false)).toBe(state);
  expect(state.value).toBe(value);
});

it("clears the value on explicit close and does not restore it after reconnecting", () => {
  const state = dismissSheet({ kind: "shown", value: "temporary" }, true);
  expect(state).toEqual({ kind: "closed" });
  expect(sheetPresentation(state, true).mounted).toBe(false);
  expect(sheetPresentation(state, false).mounted).toBe(false);
});

it("disables the open draft offline and lets a person swipe it away", () => {
  expect(sheetPresentation({ kind: "form" }, false)).toEqual({ mounted: true, editable: false, swipe: true });
  expect(dismissSheet({ kind: "form" }, false)).toEqual({ kind: "closed" });
});

it("ignores a late response after the owning sheet was closed", () => {
  const closed = dismissSheet<string>({ kind: "form" }, true);
  expect(revealSheet(closed, "late")).toBe(closed);
  expect(revealSheet({ kind: "form" }, "received")).toEqual({ kind: "shown", value: "received" });
});

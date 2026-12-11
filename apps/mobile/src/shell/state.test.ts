import { expect, it } from "vitest";
import { layoutClass } from "../design/tokens";
import { canOpenTarget, columnModes, escapeShell, initialHistory, sidebarToggle, step, visit } from "./state";

it("collapses inspector, sidebar and detail in the specified order and restores window preferences", () => {
  expect(columnModes(layoutClass(1220), true, false, true, false)).toEqual({ sidebar: "docked", inspector: "docked" });
  expect(columnModes(layoutClass(1219), true, false, true, false)).toEqual({ sidebar: "hidden", inspector: "docked" });
  expect(columnModes(layoutClass(899), true, false, true, false)).toEqual({ sidebar: "hidden", inspector: "overlay" });
  expect(columnModes(layoutClass(600), true, true, false, false)).toEqual({ sidebar: "overlay", inspector: "closed" });
  expect(columnModes(layoutClass(599), true, true, true, false)).toEqual({ sidebar: "stack", inspector: "sheet" });
  expect(columnModes(layoutClass(1220), false, false, false, false)).toEqual({ sidebar: "hidden", inspector: "closed" });
  expect(columnModes(layoutClass(1220), true, false, true, true)).toEqual({ sidebar: "hidden", inspector: "closed" });
  expect(columnModes(layoutClass(1220), true, false, true, false)).toEqual({ sidebar: "docked", inspector: "docked" });
});

it("toggles the appropriate sidebar surface and preserves the inspector preference in medium", () => {
  expect(sidebarToggle("compact", true)).toEqual({ page: false });
  expect(sidebarToggle("compact", false)).toEqual({ page: true });
  expect(sidebarToggle("medium", true)).toEqual({ overlay: true });
  expect(sidebarToggle("medium", false)).toEqual({ overlay: false });
  expect(sidebarToggle("regular", true)).toEqual({ docked: true, inspector: false });
  expect(sidebarToggle("regular", false)).toEqual({ docked: false });
  expect(sidebarToggle("wide", true)).toEqual({ docked: true });
  expect(columnModes("medium", true, true, true, false)).toEqual({ sidebar: "overlay", inspector: "closed" });
  expect(columnModes("wide", true, true, true, false)).toEqual({ sidebar: "docked", inspector: "docked" });
});

it("dismisses rename, overlay, inspector and focus in Escape order", () => {
  expect(escapeShell({ rename: true, overlay: true, inspector: true, focus: true })).toBe("rename");
  expect(escapeShell({ rename: false, overlay: true, inspector: true, focus: true })).toBe("overlay");
  expect(escapeShell({ rename: false, overlay: false, inspector: true, focus: true })).toBe("inspector");
  expect(escapeShell({ rename: false, overlay: false, inspector: false, focus: true })).toBe("focus");
});

it("keeps independent histories, reclicks the current page and prunes the forward path", () => {
  const first = { type: "page", id: "first" } as const;
  const second = { type: "page", id: "second" } as const;
  const third = { type: "page", id: "third" } as const;
  const result = visit(visit(initialHistory, first), second);
  expect(visit(result, second)).toBe(result);
  expect(step(result, 1)).toBe(result);
  expect(visit(step(result, -1), third).entries).toEqual([initialHistory.entries[0], first, third]);
  expect(initialHistory.current).toBe(0);
  expect(initialHistory.entries).toHaveLength(1);
});

it("admits discovery destinations only to known members, keeping ordinary page routes open", () => {
  for (const id of ["library", "graph"]) {
    expect(canOpenTarget({ type: "destination", id }, false)).toBe(false);
    expect(canOpenTarget({ type: "destination", id }, true)).toBe(true);
    expect(canOpenTarget({ type: "page", id }, false)).toBe(true);
  }
  expect(canOpenTarget({ type: "destination", id: "home" }, false)).toBe(true);
});

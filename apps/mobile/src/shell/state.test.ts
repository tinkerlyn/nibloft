import { expect, it } from "vitest";
import { layoutClass } from "../design/tokens";
import { backDestination, canOpenTarget, columnModes, escapeShell, sidebarToggle } from "./state";

it("collapses inspector, sidebar and detail in the specified order and restores window preferences", () => {
  expect(columnModes(layoutClass(1220), true, false, true, false)).toEqual({ sidebar: "docked", inspector: "docked" });
  expect(columnModes(layoutClass(1219), true, false, true, false)).toEqual({ sidebar: "hidden", inspector: "docked" });
  expect(columnModes(layoutClass(899), true, false, true, false)).toEqual({ sidebar: "hidden", inspector: "overlay" });
  expect(columnModes(layoutClass(600), true, true, false, false)).toEqual({ sidebar: "overlay", inspector: "closed" });
  expect(columnModes(layoutClass(599), true, true, true, false)).toEqual({ sidebar: "stack", inspector: "sheet" });
  expect(columnModes(layoutClass(1220), false, false, false, false)).toEqual({ sidebar: "hidden", inspector: "closed" });
  expect(columnModes("wide", true, true, false, true)).toEqual({ sidebar: "overlay", inspector: "closed" });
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

it("backs through history and returns to the sidebar at the start of compact history", () => {
  expect(backDestination(1, "compact", true)).toBe("history");
  expect(backDestination(0, "compact", true)).toBe("sidebar");
  expect(backDestination(0, "compact", false)).toBeUndefined();
  expect(backDestination(0, "regular", true)).toBeUndefined();
});

it("admits discovery destinations only to known members, keeping ordinary page routes open", () => {
  for (const id of ["library", "graph"]) {
    expect(canOpenTarget({ type: "destination", id }, false)).toBe(false);
    expect(canOpenTarget({ type: "destination", id }, true)).toBe(true);
    expect(canOpenTarget({ type: "page", id }, false)).toBe(true);
  }
  expect(canOpenTarget({ type: "destination", id: "home" }, false)).toBe(true);
});

it("opens the sidebar overlay in one tap when closing the inspector reveals both panes at 1180 pt", () => {
  const size = layoutClass(1180);
  const change = sidebarToggle(size, true, { split: true, inspector: true, focus: false });
  expect(change).toEqual({ inspector: false, overlay: true });
});

it("toggles once across window sizes, focus, split panes and retained column preferences", () => {
  const flags = [false, true];
  const columns = flags.flatMap((docked) => flags.flatMap((overlay) => flags.map((page) => ({ docked, overlay, page }))));
  const modes = flags.flatMap((focus) => flags.flatMap((split) => flags.map((inspector) => ({ focus, split, inspector }))));
  for (const width of [375, 599, 600, 899, 900, 1180, 1219, 1220, 1366]) {
    const size = layoutClass(width);
    for (const mode of modes) {
      for (const column of columns) {
        const state = { ...column, inspector: mode.inspector };
        const visible = (s: typeof state) => {
          const immersive = mode.focus || (mode.split && !s.inspector);
          const { sidebar } = columnModes(size, s.docked, s.overlay, s.inspector, immersive);
          return sidebar === "stack" ? !s.page : sidebar !== "hidden";
        };
        const show = !visible(state);
        const next = { ...state, ...sidebarToggle(size, show, mode) };
        const context = JSON.stringify({ width, ...mode, ...column });
        expect(visible(next), context).toBe(show);
        const back = { ...next, ...sidebarToggle(size, !show, { ...mode, inspector: next.inspector }) };
        expect(visible(back), context).toBe(!show);
      }
    }
  }
});

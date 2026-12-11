import type { LayoutClass } from "../design/tokens";
import type { Target } from "../sidebar/model";
import type { PageFrame } from "../sync/types";

export const home: Target = { type: "destination", id: "home" };

export function databaseRowParent(target: Extract<Target, { type: "page" }>, frame?: Pick<PageFrame, "kind" | "parentId">) {
  return target.databaseId ?? (frame?.kind === "row" ? frame.parentId : undefined);
}
export function sameTarget(a: Target, b: Target) {
  return a.type === b.type && a.id === b.id;
}

export function backDestination(historyIndex: number, layout: LayoutClass, pageVisible: boolean) {
  if (historyIndex > 0) return "history";
  if (layout === "compact" && pageVisible) return "sidebar";
}
export type SidebarMode = "docked" | "overlay" | "hidden" | "stack";
export type InspectorMode = "docked" | "overlay" | "sheet" | "closed";
export function columnModes(size: LayoutClass, docked: boolean, overlay: boolean, inspector: boolean, focus: boolean) {
  const sidebar: SidebarMode =
    size === "compact"
      ? "stack"
      : focus
        ? "hidden"
        : size === "medium"
          ? overlay
            ? "overlay"
            : "hidden"
          : docked && (size === "wide" || !inspector)
            ? "docked"
            : "hidden";
  const details: InspectorMode =
    !inspector || focus || (size === "medium" && overlay) ? "closed" : size === "compact" ? "sheet" : size === "medium" ? "overlay" : "docked";
  return { sidebar, inspector: details };
}

export function sidebarToggle(layout: LayoutClass, visible: boolean): { page?: boolean; overlay?: boolean; docked?: boolean; inspector?: boolean } {
  if (layout === "compact") return { page: !visible };
  if (layout === "medium") return { overlay: visible };
  return { docked: visible, ...(layout === "regular" && visible && { inspector: false }) };
}

export function escapeShell(state: { rename: boolean; overlay: boolean; inspector: boolean; focus: boolean }) {
  if (state.rename) return "rename";
  if (state.overlay) return "overlay";
  if (state.inspector) return "inspector";
  if (state.focus) return "focus";
}

export function canOpenTarget(target: Target, allowDiscovery: boolean): boolean {
  return allowDiscovery || target.type !== "destination" || (target.id !== "library" && target.id !== "graph");
}

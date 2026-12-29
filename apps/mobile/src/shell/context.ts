import { createContext, useContext, type ComponentType } from "react";
import type { LayoutClass } from "../design/tokens";
import type { Target } from "../sidebar/model";

type Pane = "main" | "side";

export type InspectorTab = { id: string; title: string; Content: ComponentType<{ target: Target }> };
export type ShellToolbarGroup = {
  id: string;
  placement: "leading" | "trailing";
  items: readonly { id: string; title: string; symbol: string; run(): void; disabled?: boolean }[];
};

export type Shell = {
  layoutClass: LayoutClass;
  target: Target;
  open(target: Target, options?: { beside?: boolean }): void;
  /** Opens the item an address names by its key (/item/WEB-12), or says that there is none. */
  openItem?(href: string): void;
  canBack: boolean;
  canForward: boolean;
  back(): void;
  forward(): void;
  sidebar: { visible: boolean; show(): void; hide(): void };
  inspector: {
    visible: boolean;
    show(tab?: string): void;
    hide(): void;
    tab?: string;
    register(pageType: string, tabs: readonly InspectorTab[]): () => void;
  };
  registerToolbar(group: ShellToolbarGroup): () => void;
  focus: { enter(): void; exit(): void; active: boolean };
  panes: { openBeside(target: Target): void; close(): void; swap(): void; focusOther(): void; pin(): void };
  focusedPane: Pane;
  /** The pinned pane while two panes are shown (null: none). */
  pinnedPane: Pane | null;
};

export const ShellContext = createContext<Shell | null>(null);

export function useShell() {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("useShell must be used within AppShell.");
  return shell;
}

import { useEffect } from "react";
import type { CellValue } from "@nibloft/shared";

/**
 * How the "New item" window is opened: by its button, its shortcut, the command palette, or by other parts of the app with
 * something to start from. The window itself isn't part of what the app starts with (components/NewItemDialog.tsx).
 */

/** What the window is opened with. Nothing: as it was left. */
export interface NewItemRequest {
  databaseId?: string;
  title?: string;
  /** The description, as Markdown. */
  text?: string;
  /** Cells by property id, as if they had been chosen in the window. */
  values?: Record<string, CellValue>;
  /** The space it is asked from: where no database was used before, the one of its tracker is offered. */
  workspaceId?: string;
  /** Told of the first item made of what the window was asked with, to leave a link at the place it came from. */
  onCreated?: (item: { id: string }) => unknown;
}

const EVENT = "nibloft:new-item";

/** Opens the window from anywhere inside the app's frame. */
export const openNewItem = (request: NewItemRequest = {}) => void window.dispatchEvent(new CustomEvent<NewItemRequest>(EVENT, { detail: request }));

export const newItemShortcutLabel = () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘⇧↵" : "Ctrl Shift ↵");

/** Listens for `openNewItem` and for Ctrl+Shift+Enter (Cmd+Shift+Enter on a Mac). */
export function useNewItemRequests(open: (request: NewItemRequest) => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== "Enter" || !e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      open({});
    };
    const onRequest = (e: Event) => open((e as CustomEvent<NewItemRequest>).detail);
    window.addEventListener("keydown", onKey);
    window.addEventListener(EVENT, onRequest);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(EVENT, onRequest);
    };
  }, [open]);
}
